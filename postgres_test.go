package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestPostgresConfigRejectsUnsafeTransportAndAmbiguity(t *testing.T) {
	for _, raw := range []string{
		"not a URL",
		"postgres://test@db.example/demo",
		"postgres://test@db.example/demo?sslmode=disable",
		"postgres://test@db.example/demo?sslmode=require",
		"postgres://test@db.example/demo?sslmode=verify-full&sslmode=disable",
		"postgres://test@127.0.0.1/demo?sslmode=disable&host=db.example",
		"postgres://test@db.example,other.example/demo?sslmode=verify-full",
	} {
		if _, err := postgresConfig(raw); err == nil {
			t.Errorf("unsafe configuration accepted: %s", raw)
		}
	}
	for _, raw := range []string{
		"postgres://test@db.example/demo?sslmode=verify-full",
		"postgres://test@127.0.0.1/demo?sslmode=disable",
	} {
		if _, err := postgresConfig(raw); err != nil {
			t.Errorf("valid configuration rejected: %v", err)
		}
	}
}

func TestNoSQLiteFallbackForFailedPostgresConfiguration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "must-not-exist.sqlite3")
	if store, closeStore, err := configureStore(context.Background(), path, "bad-url"); err == nil {
		closeStore()
		t.Fatalf("unexpected store: %T", store)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected local database: %v", err)
	}
}

// This opt-in test accepts only a caller-created disposable loopback database.
// It never creates/drops a database, contacts a remote host, or uses production
// data. A unique database per run keeps all assertions independent.
func TestPostgresTwoReplicas(t *testing.T) {
	dsn := os.Getenv("HOOKBENCH_TEST_POSTGRES_URL")
	if dsn == "" {
		t.Skip("set HOOKBENCH_TEST_POSTGRES_URL to a fresh disposable local database")
	}
	u, err := url.Parse(dsn)
	if err != nil || net.ParseIP(u.Hostname()) == nil || !net.ParseIP(u.Hostname()).IsLoopback() ||
		!strings.HasPrefix(u.Path, "/hookbench_test_") || u.Query().Get("sslmode") != "disable" {
		t.Fatal("integration tests require a disposable loopback hookbench_test_ database")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	type result struct {
		store postgresEventStore
		err   error
	}
	starts := make(chan result, 2)
	for range 2 {
		go func() {
			db, err := openPostgresStore(ctx, dsn)
			starts <- result{postgresEventStore{db: db}, err}
		}()
	}
	first, second := <-starts, <-starts
	for _, r := range []result{first, second} {
		if r.store.db != nil {
			t.Cleanup(func() { _ = r.store.db.Close() })
		}
		if r.err != nil {
			t.Fatal(r.err)
		}
	}
	a, b := first.store, second.store

	// A pre-existing test schema is not a safe target for these assertions.
	events, err := a.inbox(ctx)
	if err != nil || len(events) != 0 {
		t.Fatal("integration database must be empty")
	}
	const localPassword = "synthetic-local-test-only"
	serverA := httptest.NewServer(newApplication(a, localPassword))
	defer serverA.Close()
	serverB := httptest.NewServer(newApplication(b, localPassword))
	defer serverB.Close()
	client := &http.Client{Timeout: 5 * time.Second}
	send := func(server, id, body string) (int, error) {
		req, err := http.NewRequestWithContext(ctx, "POST", server+"/api/events", strings.NewReader(body))
		if err != nil {
			return 0, err
		}
		req.SetBasicAuth("hookbench", localPassword)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Event-Id", id)
		resp, err := client.Do(req)
		if err != nil {
			return 0, err
		}
		defer resp.Body.Close()
		_, err = io.Copy(io.Discard, resp.Body)
		return resp.StatusCode, err
	}
	raw := "{\n  \"key\": 1, \"key\": 9007199254740993, \"text\": \"東京\"\n}\n"
	if status, err := send(serverA.URL, "shared", raw); status != 201 || err != nil {
		t.Fatalf("initial insert: status=%d err=%v", status, err)
	}
	initial, err := b.lookup(ctx, "shared")
	if err != nil || initial.Attempts != 1 || initial.PayloadText != raw {
		t.Fatalf("cross-replica first read failed: %v", err)
	}
	if _, err := time.Parse(time.RFC3339, initial.Received); err != nil {
		t.Fatalf("invalid timestamp: %v", err)
	}

	// Concurrent deliveries to two separate connection pools must all count,
	// including duplicates while the other instance is writing.
	const duplicates = 24
	var wg sync.WaitGroup
	failed := make(chan error, duplicates)
	for i := range duplicates {
		target := serverA.URL
		if i%2 == 0 {
			target = serverB.URL
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			status, err := send(target, "shared", `{"other":true}`)
			if err != nil || status != 200 {
				failed <- fmt.Errorf("duplicate status=%d: %v", status, err)
			}
		}()
	}
	wg.Wait()
	close(failed)
	for err := range failed {
		t.Error(err)
	}
	got, err := a.lookup(ctx, "shared")
	if err != nil || got.Attempts != duplicates+1 || got.Received != initial.Received || !bytes.Equal(got.Payload, []byte(raw)) {
		t.Fatalf("shared record lost or overwritten: attempts=%d err=%v", got.Attempts, err)
	}

	// A contended write canceled before obtaining the row lock must not be
	// counted. After rollback, the second instance recovers without a restart.
	tx, err := a.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "SELECT id FROM hookbench.events WHERE id = 'shared' FOR UPDATE"); err != nil {
		t.Fatal(err)
	}
	short, stop := context.WithTimeout(ctx, 150*time.Millisecond)
	_, err = b.record(short, "shared", []byte(`{"blocked":true}`))
	stop()
	if err == nil {
		t.Fatal("contended write unexpectedly succeeded")
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if got, err := a.lookup(ctx, "shared"); err != nil || got.Attempts != duplicates+1 {
		t.Fatalf("cancelled write affected count: attempts=%d err=%v", got.Attempts, err)
	}

	// Repeat successful writes after cancellation, including distinct ID case.
	if status, err := send(serverB.URL, "shared", `{"recovered":true}`); status != 200 || err != nil {
		t.Fatalf("recovery failed: status=%d err=%v", status, err)
	}
	if status, err := send(serverB.URL, "Shared", `{"case":true}`); status != 201 || err != nil {
		t.Fatalf("case sensitivity failed: status=%d err=%v", status, err)
	}
	for i := range 50 {
		if _, err := a.record(ctx, fmt.Sprintf("new-%02d", i), []byte(`{"demo":true}`)); err != nil {
			t.Fatal(err)
		}
	}
	events, err = b.inbox(ctx)
	if err != nil || len(events) != 50 || events[0].ID != "new-49" || events[49].ID != "new-00" {
		t.Fatalf("latest 50 distinct IDs inconsistent: count=%d err=%v", len(events), err)
	}
	// Replica replacement reads retained bytes outside the recent inbox.
	serverA.Close()
	if err := a.db.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := openPostgresStore(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	c := postgresEventStore{db: reopened}
	got, err = c.lookup(ctx, "shared")
	if err != nil || got.Attempts != duplicates+2 || !bytes.Equal(got.Payload, []byte(raw)) {
		t.Fatalf("replacement replica lost event: attempts=%d err=%v", got.Attempts, err)
	}
	if err := c.ready(ctx); err != nil {
		t.Fatal(err)
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", serverB.URL+"/api/events/original?id=shared", nil)
	req.SetBasicAuth("hookbench", localPassword)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil || resp.StatusCode != 200 || !bytes.Equal(body, []byte(raw)) {
		t.Fatalf("cross-replica download failed: status=%d err=%v", resp.StatusCode, err)
	}

	// The archive is queried from a separate replica and includes IDs older
	// than the inbox. BYTEA permits an intentionally invalid UTF-8 legacy row.
	legacy := []byte{0xff, 0x00, 0x7b}
	if _, err := c.record(ctx, "legacy-export", legacy); err != nil {
		t.Fatal(err)
	}
	exportReq, _ := http.NewRequestWithContext(ctx, "GET", serverB.URL+"/api/events/export", nil)
	exportReq.SetBasicAuth("hookbench", localPassword)
	exportResp, err := client.Do(exportReq)
	if err != nil {
		t.Fatal(err)
	}
	archive, err := io.ReadAll(exportResp.Body)
	exportResp.Body.Close()
	if err != nil || exportResp.StatusCode != 200 {
		t.Fatal("replica export failed", err)
	}
	d := checkArchive(t, archive)
	if d.Count != 53 || d.Events[0].ID != "shared" || d.Events[0].Attempts != strconv.Itoa(duplicates+2) ||
		d.Events[0].PayloadBase64 != base64.StdEncoding.EncodeToString([]byte(raw)) ||
		d.Events[52].ID != "legacy-export" || d.Events[52].PayloadBase64 != base64.StdEncoding.EncodeToString(legacy) {
		t.Fatal("replica archive omitted or changed exact bytes")
	}
	for _, id := range []string{"snapshot-a", "snapshot-b"} {
		if _, err := c.record(ctx, id, []byte("{}")); err != nil {
			t.Fatal(err)
		}
	}
	started := make(chan struct{})
	updates := make(chan error, 1)
	go func() {
		close(started)
		for range 20 {
			// Both changes commit together; a consistent export never sees
			// one side updated without the other.
			if _, err := c.db.ExecContext(ctx, "UPDATE hookbench.events SET attempts=attempts+1 WHERE id IN ('snapshot-a','snapshot-b')"); err != nil {
				updates <- err
				return
			}
		}
		updates <- nil
	}()
	<-started
	for range 10 {
		data, err := b.export(ctx)
		if err != nil {
			t.Fatal(err)
		}
		archive := checkArchive(t, data)
		x, y := archive.Events[len(archive.Events)-2], archive.Events[len(archive.Events)-1]
		if x.ID != "snapshot-a" || y.ID != "snapshot-b" || x.Attempts != y.Attempts {
			t.Fatal("archive mixed transaction versions")
		}
	}
	if err := <-updates; err != nil {
		t.Fatal(err)
	}
	if _, err := c.db.ExecContext(ctx, "INSERT INTO hookbench.events(id,received,payload) VALUES($1,$2,$3)", "oversize-export", "now", make([]byte, maxBody+1)); err != nil {
		t.Fatal(err)
	}
	if data, err := b.export(ctx); !errors.Is(err, errExportLimit) || data != nil {
		t.Fatal("replica returned oversized partial archive")
	}
}
