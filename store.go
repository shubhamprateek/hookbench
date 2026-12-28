package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
	"unicode/utf8"

	_ "github.com/mattn/go-sqlite3"
)

// eventStore is the persistence boundary; adapters must preserve the first
// accepted payload and atomically count each accepted delivery.
type eventStore interface {
	inbox(context.Context) ([]event, error)
	lookup(context.Context, string) (event, error)
	record(context.Context, string, []byte) (duplicate bool, err error)
	ready(context.Context) error
	export(context.Context) ([]byte, error)
}

var errEventNotFound = errors.New("event not found")

type sqliteEventStore struct{ db *sql.DB }

var _ eventStore = sqliteEventStore{}

type event struct {
	ID          string          `json:"id"`
	Received    string          `json:"received"`
	Payload     json.RawMessage `json:"payload"`
	PayloadText string          `json:"payload_text,omitempty"`
	Attempts    int             `json:"attempts"`
}

func openStore(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	for _, query := range []string{
		"PRAGMA busy_timeout = 5000",
		"PRAGMA journal_mode = WAL",
		"CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, id TEXT UNIQUE, received TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1)",
	} {
		if _, err := db.Exec(query); err != nil {
			db.Close()
			return nil, err
		}
	}
	return db, nil
}

func (s sqliteEventStore) inbox(ctx context.Context) ([]event, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT id, received, payload, attempts FROM events ORDER BY seq DESC LIMIT 50")
	return collectEvents(rows, err)
}

// Both adapters expose identical ordering, payload and scan behavior.
func collectEvents(rows *sql.Rows, err error) ([]event, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	events := make([]event, 0)
	for rows.Next() {
		var e event
		if err := scanEvent(rows, &e); err != nil {
			return nil, err
		}
		events = append(events, e)
	}
	return events, rows.Err()
}

func (s sqliteEventStore) record(ctx context.Context, id string, raw []byte) (bool, error) {
	var attempts int
	err := s.db.QueryRowContext(ctx, `INSERT INTO events (id, received, payload) VALUES (?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET attempts = attempts + 1 RETURNING attempts`,
		id, time.Now().UTC().Format(time.RFC3339), string(raw)).Scan(&attempts)
	return attempts > 1, err
}

// scanEvent preserves stored bytes and avoids SQL-specific types in the HTTP layer.
type eventScanner interface{ Scan(...any) error }

func scanEvent(row eventScanner, e *event) error {
	var payload string
	if err := row.Scan(&e.ID, &e.Received, &payload, &e.Attempts); err != nil {
		return err
	}
	e.Payload = json.RawMessage(payload)
	if utf8.ValidString(payload) {
		e.PayloadText = payload
	}
	return nil
}

func (s sqliteEventStore) lookup(ctx context.Context, id string) (event, error) {
	return lookupStoredEvent(s.db.QueryRowContext(ctx,
		"SELECT id, received, payload, attempts FROM events WHERE id = ?", id))
}

func lookupStoredEvent(row eventScanner) (event, error) {
	var e event
	err := scanEvent(row, &e)
	if errors.Is(err, sql.ErrNoRows) {
		return event{}, errEventNotFound
	}
	return e, err
}

// Verify that the database connection can read the event table, even when
// the inbox is empty. This does not prove write availability or durability.
func (s sqliteEventStore) ready(ctx context.Context) error {
	var n int
	err := s.db.QueryRowContext(ctx, "SELECT 1 FROM events LIMIT 1").Scan(&n)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	return err
}

// PostgreSQL is opt-in and never falls back silently to a local database.
func configureStore(ctx context.Context, path, postgresURL string) (eventStore, func() error, error) {
	if postgresURL != "" {
		startup, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		db, err := openPostgresStore(startup, postgresURL)
		if err != nil {
			return nil, nil, err
		}
		return postgresEventStore{db: db}, db.Close, nil
	}
	db, err := openStore(path)
	if err != nil {
		return nil, nil, fmt.Errorf("cannot open event database: %w", err)
	}
	return sqliteEventStore{db: db}, db.Close, nil
}
