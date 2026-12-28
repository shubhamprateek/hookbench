package main

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
)

// The optional shared store uses a single primary as the source of truth.
// No replica-local locks, cache, or retries participate in delivery counting.
type postgresEventStore struct{ db *sql.DB }

var _ eventStore = postgresEventStore{}

const (
	postgresPoolSize      = 8
	postgresSchemaVersion = 1
	// Serialize startup migrations across independent HookBench processes.
	postgresMigrationLock int64 = 0x484f4f4b42454e43
)

func postgresConfig(dsn string) (*pgx.ConnConfig, error) {
	// Restrict configuration to a single explicit URL: no service-file
	// indirection, multi-host fallback, or plaintext remote connections.
	u, err := url.Parse(dsn)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") ||
		u.User == nil || u.User.Username() == "" || u.Hostname() == "" ||
		strings.Contains(u.Hostname(), ",") || len(u.Path) <= 1 || u.Fragment != "" {
		return nil, errors.New("invalid PostgreSQL connection URL")
	}
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return nil, errors.New("invalid PostgreSQL connection options")
	}
	for key, values := range q {
		switch key {
		case "sslmode", "sslrootcert", "sslcert", "sslkey":
		default:
			return nil, errors.New("unsupported PostgreSQL connection option")
		}
		if len(values) != 1 {
			return nil, errors.New("ambiguous PostgreSQL connection option")
		}
	}
	mode := q.Get("sslmode")
	ip := net.ParseIP(u.Hostname())
	// Plaintext is confined to explicit IP loopback for disposable tests.
	if mode != "verify-full" && !(mode == "disable" && ip != nil && ip.IsLoopback()) {
		return nil, errors.New("PostgreSQL requires sslmode=verify-full (loopback tests may use disable)")
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil || cfg.Host != u.Hostname() || len(cfg.Fallbacks) != 0 {
		return nil, errors.New("invalid PostgreSQL driver configuration")
	}
	if mode == "verify-full" && (cfg.TLSConfig == nil || cfg.TLSConfig.InsecureSkipVerify) {
		return nil, errors.New("PostgreSQL TLS verification is required")
	}
	cfg.ConnectTimeout = 3 * time.Second
	return cfg, nil
}

func openPostgresStore(ctx context.Context, dsn string) (*sql.DB, error) {
	cfg, err := postgresConfig(dsn)
	if err != nil {
		return nil, err
	}
	db := stdlib.OpenDB(*cfg)
	db.SetMaxOpenConns(postgresPoolSize)
	db.SetMaxIdleConns(postgresPoolSize)
	db.SetConnMaxIdleTime(2 * time.Minute)
	db.SetConnMaxLifetime(30 * time.Minute)
	if err := migratePostgres(ctx, db); err != nil {
		_ = db.Close()
		// Driver errors can include server, user, or database details.
		return nil, errors.New("PostgreSQL database unavailable or schema initialization failed")
	}
	return db, nil
}

func migratePostgres(ctx context.Context, db *sql.DB) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock($1)", postgresMigrationLock); err != nil {
		return err
	}
	for _, q := range []string{
		"CREATE SCHEMA IF NOT EXISTS hookbench",
		"CREATE TABLE IF NOT EXISTS hookbench.schema_version (singleton BOOLEAN PRIMARY KEY CHECK (singleton), version INTEGER NOT NULL)",
	} {
		if _, err := tx.ExecContext(ctx, q); err != nil {
			return err
		}
	}
	var version int
	err = tx.QueryRowContext(ctx, "SELECT version FROM hookbench.schema_version WHERE singleton = TRUE").Scan(&version)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		// BYTEA is essential: JSONB would discard whitespace, duplicate keys,
		// and original representations of large numbers.
		if _, err = tx.ExecContext(ctx, `CREATE TABLE hookbench.events (
			seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
			id TEXT COLLATE "C" UNIQUE NOT NULL,
			received TEXT NOT NULL,
			payload BYTEA NOT NULL,
			attempts BIGINT NOT NULL DEFAULT 1 CHECK (attempts > 0)
		)`); err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, "INSERT INTO hookbench.schema_version (singleton, version) VALUES (TRUE, $1)", postgresSchemaVersion); err != nil {
			return err
		}
	case err != nil:
		return err
	case version != postgresSchemaVersion:
		return errors.New("unsupported PostgreSQL schema version")
	}
	// Fail startup if the expected table is missing, even on an empty inbox.
	rows, err := tx.QueryContext(ctx, "SELECT seq, id, received, payload, attempts FROM hookbench.events LIMIT 0")
	if err != nil {
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	return tx.Commit()
}

func (s postgresEventStore) record(ctx context.Context, id string, raw []byte) (bool, error) {
	// Keep the mutation inside an explicit transaction. If a connection or
	// request is canceled while waiting for the row lock, a late statement
	// completion must not commit on its own. Commit failure can still be
	// ambiguous, so never retry it automatically.
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	var attempts int
	err = tx.QueryRowContext(ctx, `INSERT INTO hookbench.events (id, received, payload)
		VALUES ($1, to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), $2)
		ON CONFLICT(id) DO UPDATE SET attempts = hookbench.events.attempts + 1
		RETURNING attempts`, id, raw).Scan(&attempts)
	if err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return attempts > 1, nil
}

func (s postgresEventStore) inbox(ctx context.Context) ([]event, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT id, received, payload, attempts FROM hookbench.events ORDER BY seq DESC LIMIT 50")
	return collectEvents(rows, err)
}

func (s postgresEventStore) lookup(ctx context.Context, id string) (event, error) {
	return lookupStoredEvent(s.db.QueryRowContext(ctx, "SELECT id, received, payload, attempts FROM hookbench.events WHERE id = $1", id))
}

func (s postgresEventStore) ready(ctx context.Context) error {
	var n int
	err := s.db.QueryRowContext(ctx, "SELECT 1 FROM hookbench.events LIMIT 1").Scan(&n)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	return err
}
