package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

type archiveDocument struct {
	Format  string          `json:"format"`
	Version int             `json:"version"`
	Count   int             `json:"event_count"`
	Events  []archivedEvent `json:"events"`
}

func checkArchive(t *testing.T, data []byte) archiveDocument {
	t.Helper()
	var d archiveDocument
	if len(data) > maxExportBytes || json.Unmarshal(data, &d) != nil ||
		d.Format != "hookbench-events" || d.Version != 1 ||
		d.Events == nil || d.Count != len(d.Events) || d.Count > maxExportRows {
		t.Fatal("invalid or incomplete archive")
	}
	for i, e := range d.Events {
		raw, err := base64.StdEncoding.DecodeString(e.PayloadBase64)
		digest := sha256.Sum256(raw)
		if err != nil || hex.EncodeToString(digest[:]) != e.PayloadSHA256 {
			t.Fatalf("event %d payload digest invalid", i)
		}
		if i > 0 {
			previous, err := strconv.ParseInt(d.Events[i-1].Sequence, 10, 64)
			if err != nil {
				t.Fatal(err)
			}
			current, err := strconv.ParseInt(e.Sequence, 10, 64)
			if err != nil || current <= previous {
				t.Fatal("sequence order invalid")
			}
		}
	}
	return d
}

func openExportFixture(t *testing.T) (*sql.DB, sqliteEventStore) {
	t.Helper()
	db, err := openStore(filepath.Join(t.TempDir(), "export.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db, sqliteEventStore{db: db}
}

func TestPortableArchiveAllRetainedExactBytesAndAuthentication(t *testing.T) {
	db, store := openExportFixture(t)
	ctx := context.Background()
	app := newApplication(store, "synthetic-only")
	server := httptest.NewServer(app)
	defer server.Close()

	// An empty archive is a valid complete snapshot, not a missing value.
	empty, err := store.export(ctx)
	if err != nil || checkArchive(t, empty).Count != 0 {
		t.Fatal("empty export invalid", err)
	}

	original := []byte(" {\r\n \"key\":1, \"key\":9007199254740993, \"letter\":\"東京\"\n}\n")
	if duplicate, err := store.record(ctx, "first", original); err != nil || duplicate {
		t.Fatal(err)
	}
	if duplicate, err := store.record(ctx, "first", []byte(`{"replacement":true}`)); err != nil || !duplicate {
		t.Fatal(err)
	}
	legacy := []byte{'{', '"', 'x', '"', ':', '"', 0xff, '"', '}'}
	if _, err := db.Exec("INSERT INTO events (id, received, payload, attempts) VALUES (?, ?, ?, ?)",
		"legacy", "2026-01-01T00:00:00Z", string(legacy), int64(9007199254740993)); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 50; i++ {
		if _, err := store.record(ctx, fmt.Sprintf("new-%02d", i), []byte(`{"test":true}`)); err != nil {
			t.Fatal(err)
		}
	}
	inbox, err := store.inbox(ctx)
	if err != nil || len(inbox) != 50 || inbox[49].ID != "new-00" {
		t.Fatal("fixture did not evict old IDs")
	}

	for _, tc := range []struct {
		method, path, site string
		auth               bool
		status             int
	}{
		{"GET", "/api/events/export", "", false, 401},
		{"POST", "/api/events/export", "", true, 405},
		{"HEAD", "/api/events/export", "", true, 405},
		{"GET", "/api/events/export?id=first", "", true, 400},
		{"GET", "/api/events/export?", "", true, 400},
		{"GET", "/api/events/export", "same-site", true, 403},
		{"GET", "/api/events/export", "cross-site", true, 403},
		{"GET", "/api/events/export", "same-origin", true, 200},
		{"GET", "/api/events/export", "", true, 200},
	} {
		req, err := http.NewRequest(tc.method, server.URL+tc.path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if tc.auth {
			req.SetBasicAuth("hookbench", "synthetic-only")
		}
		if tc.site != "" {
			req.Header.Set("Sec-Fetch-Site", tc.site)
		}
		resp, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil || resp.StatusCode != tc.status || resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("%+v returned %d, %v", tc, resp.StatusCode, err)
		}
		if tc.status != 200 {
			if resp.Header.Get("Content-Disposition") != "" || bytes.Contains(data, []byte("payload_base64")) {
				t.Fatal("failed export leaked attachment/content")
			}
			continue
		}
		if resp.Header.Get("Content-Disposition") != `attachment; filename="hookbench-events.json"` ||
			resp.Header.Get("Content-Type") != "application/json" ||
			resp.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" ||
			resp.ContentLength != int64(len(data)) {
			t.Fatal("missing archive download metadata")
		}
		d := checkArchive(t, data)
		if d.Count != 52 || d.Events[0].ID != "first" || d.Events[0].Attempts != "2" ||
			d.Events[0].PayloadBase64 != base64.StdEncoding.EncodeToString(original) ||
			d.Events[1].ID != "legacy" || d.Events[1].Attempts != "9007199254740993" ||
			d.Events[1].PayloadBase64 != base64.StdEncoding.EncodeToString(legacy) {
			t.Fatal("archive changed or omitted retained bytes/counts")
		}
	}
	// Export never writes or increments event counts.
	e, err := store.lookup(ctx, "first")
	if err != nil || e.Attempts != 2 || !bytes.Equal(e.Payload, original) {
		t.Fatal("export mutated event")
	}
}

func TestPortableArchiveRejectsAllOrNothingAtBounds(t *testing.T) {
	ctx := context.Background()
	t.Run("row limit", func(t *testing.T) {
		_, store := openExportFixture(t)
		for i := 0; i < maxExportRows; i++ {
			if _, err := store.record(ctx, fmt.Sprintf("demo-%03d", i), []byte("{}")); err != nil {
				t.Fatal(err)
			}
		}
		data, err := store.export(ctx)
		if err != nil || checkArchive(t, data).Count != maxExportRows {
			t.Fatal("at row limit", err)
		}
		if _, err := store.record(ctx, "one-too-many", []byte("{}")); err != nil {
			t.Fatal(err)
		}
		if data, err := store.export(ctx); !errors.Is(err, errExportLimit) || data != nil {
			t.Fatal("partial or incorrect row limit")
		}
		app := newApplication(store, "demo-password")
		rr := direct(app, "GET", "/api/events/export", true)
		if rr.Code != 409 || rr.Header().Get("Content-Disposition") != "" || strings.Contains(rr.Body.String(), "payload_base64") {
			t.Fatal("partial archive returned")
		}
	})
	t.Run("encoded bytes", func(t *testing.T) {
		_, store := openExportFixture(t)
		raw := []byte(`{"x":"` + strings.Repeat("x", maxBody-8) + `"}`)
		if len(raw) != maxBody || !json.Valid(raw) {
			t.Fatal("invalid fixture")
		}
		for i := 0; i < 400; i++ {
			if _, err := store.record(ctx, fmt.Sprintf("large-%03d", i), raw); err != nil {
				t.Fatal(err)
			}
		}
		if data, err := store.export(ctx); !errors.Is(err, errExportLimit) || data != nil {
			t.Fatal("encoded limit not enforced")
		}
	})
	t.Run("oversized legacy payload", func(t *testing.T) {
		db, store := openExportFixture(t)
		if _, err := db.Exec("INSERT INTO events(id,received,payload) VALUES(?,?,zeroblob(?))", "large", "time", maxBody+1); err != nil {
			t.Fatal(err)
		}
		if data, err := store.export(ctx); !errors.Is(err, errExportLimit) || data != nil {
			t.Fatal("oversized legacy exported")
		}
	})
	t.Run("oversized metadata", func(t *testing.T) {
		db, store := openExportFixture(t)
		if _, err := db.Exec("INSERT INTO events(id,received,payload) VALUES(?,?,?)", strings.Repeat("x", maxExportID+1), "time", "{}"); err != nil {
			t.Fatal(err)
		}
		if data, err := store.export(ctx); !errors.Is(err, errExportInvalid) || data != nil {
			t.Fatal("unsupported metadata exported")
		}
	})
	t.Run("canceled and unavailable", func(t *testing.T) {
		db, store := openExportFixture(t)
		canceled, stop := context.WithCancel(ctx)
		stop()
		if data, err := store.export(canceled); err == nil || data != nil {
			t.Fatal("canceled query returned archive")
		}
		db.Close()
		if data, err := store.export(ctx); err == nil || data != nil {
			t.Fatal("failed database returned archive")
		}
	})
}

type heldExportStore struct {
	blockedStore
	entered, releaseExport chan struct{}
}

func (s heldExportStore) export(ctx context.Context) ([]byte, error) {
	close(s.entered)
	select {
	case <-s.releaseExport:
		return []byte(`{"format":"hookbench-events","version":1,"events":[],"event_count":0}`), nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func TestArchiveAdmissionSlotReleases(t *testing.T) {
	store := heldExportStore{entered: make(chan struct{}), releaseExport: make(chan struct{})}
	app := newApplication(store, "demo-password")
	first := make(chan *httptest.ResponseRecorder, 1)
	go func() { first <- direct(app, "GET", "/api/events/export", true) }()
	await(t, store.entered)
	rr := direct(app, "GET", "/api/events/export", true)
	if rr.Code != 503 || rr.Header().Get("Content-Disposition") != "" {
		t.Fatal("concurrent archive admitted")
	}
	close(store.releaseExport)
	select {
	case reply := <-first:
		if reply.Code != 200 {
			t.Fatal("first export failed")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("archive slot leaked")
	}
	if len(app.exportSlot) != 0 || len(app.apiSlots) != 0 {
		t.Fatal("export admission not released")
	}
}
