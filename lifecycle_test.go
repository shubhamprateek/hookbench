package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func direct(app *application, method, path string, auth bool) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	req := httptest.NewRequest(method, path, nil)
	if auth {
		req.SetBasicAuth("hookbench", "demo-password")
	}
	app.ServeHTTP(w, req)
	return w
}

func TestProbesDoNotExposeStoreData(t *testing.T) {
	db, err := openStore(filepath.Join(t.TempDir(), "probe.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	app := newApplication(sqliteEventStore{db: db}, "demo-password")
	for _, path := range []string{"/healthz", "/readyz"} {
		w := direct(app, "GET", path, false)
		if w.Code != 200 || w.Body.String() != `{"status":"ok"}` || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s: %d %q", path, w.Code, w.Body.String())
		}
		if w := direct(app, "POST", path, false); w.Code != 405 || w.Header().Get("Allow") != "GET, HEAD" {
			t.Fatalf("probe accepted mutation: %s: %d", path, w.Code)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if got := direct(app, "GET", "/readyz", false); got.Code != 503 || got.Body.String() != `{"error":"Not ready"}` {
		t.Fatalf("readiness did not detect closed database: %d %q", got.Code, got.Body)
	}
	if got := direct(app, "GET", "/healthz", false); got.Code != 200 {
		t.Fatalf("database failure must not trigger liveness failure: %d", got.Code)
	}
	if got := direct(app, "GET", "/api/events", false); got.Code != 401 {
		t.Fatal("probes did not preserve data authentication")
	}
}

// blockedStore allows admission, cancellation, and graceful draining to be
// exercised deterministically without sleeps or production persistence.
type blockedStore struct {
	started chan struct{}
	release chan struct{}
}

func (s blockedStore) inbox(ctx context.Context) ([]event, error) {
	s.started <- struct{}{}
	select {
	case <-s.release:
		return []event{}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
func (s blockedStore) lookup(context.Context, string) (event, error) {
	return event{}, errEventNotFound
}
func (s blockedStore) record(context.Context, string, []byte) (bool, error) {
	return false, errors.New("unexpected record")
}
func (s blockedStore) ready(ctx context.Context) error { return ctx.Err() }
func (s blockedStore) export(context.Context) ([]byte, error) {
	return nil, errors.New("unexpected export")
}

func await(t *testing.T, signal <-chan struct{}) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for request")
	}
}

func TestAdmissionAndCancellation(t *testing.T) {
	store := blockedStore{make(chan struct{}, maxConcurrentAPI+1), make(chan struct{})}
	app := newApplication(store, "demo-password")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	defer close(store.release)
	results := make(chan int, maxConcurrentAPI)
	for i := 0; i < maxConcurrentAPI; i++ {
		go func() {
			req := httptest.NewRequest("GET", "/api/events", nil).WithContext(ctx)
			req.SetBasicAuth("hookbench", "demo-password")
			w := httptest.NewRecorder()
			app.ServeHTTP(w, req)
			results <- w.Code
		}()
		await(t, store.started)
	}
	if w := direct(app, "GET", "/api/events", true); w.Code != 503 || w.Body.String() != `{"error":"Service is busy"}` {
		t.Fatalf("overload: %d %q", w.Code, w.Body)
	}
	if w := direct(app, "GET", "/readyz", false); w.Code != 503 {
		t.Fatal("overloaded store reported ready")
	}
	cancel()
	for i := 0; i < maxConcurrentAPI; i++ {
		select {
		case code := <-results:
			if code != 503 {
				t.Fatalf("canceled request status %d", code)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("admission slot not released after cancellation")
		}
	}
	if len(app.apiSlots) != 0 {
		t.Fatal("admission slots leaked")
	}
	if w := direct(app, "GET", "/readyz", false); w.Code != 200 {
		t.Fatal("readiness did not recover")
	}
}

func TestConcurrentDuplicateDeliveries(t *testing.T) {
	db, err := openStore(filepath.Join(t.TempDir(), "duplicate.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	store := sqliteEventStore{db: db}
	ctx := context.Background()
	first := []byte(" {\n \"first\": true, \"n\": 9007199254740993\n}\n")
	if duplicate, err := store.record(ctx, "concurrent-demo", first); err != nil || duplicate {
		t.Fatalf("first record: %t %v", duplicate, err)
	}
	const repeats = 24
	var wg sync.WaitGroup
	errs := make(chan error, repeats)
	for i := 0; i < repeats; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			duplicate, err := store.record(ctx, "concurrent-demo", []byte(`{"cannot":"replace"}`))
			if err != nil || !duplicate {
				errs <- fmt.Errorf("duplicate: %t %v", duplicate, err)
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Error(err)
	}
	got, err := store.lookup(ctx, "concurrent-demo")
	if err != nil || got.Attempts != repeats+1 || !bytes.Equal(got.Payload, first) || got.PayloadText != string(first) {
		t.Fatalf("concurrent upserts did not preserve first payload or count all repeats: %+v %v", got, err)
	}
}

func TestShutdownDrainsInFlightRequest(t *testing.T) {
	store := blockedStore{make(chan struct{}, 1), make(chan struct{})}
	app := newApplication(store, "demo-password")
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	server := &http.Server{Handler: app}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	done := make(chan error, 1)
	go func() { done <- serve(ctx, listener, server, app, 3*time.Second) }()
	client := &http.Client{Timeout: 4 * time.Second}
	result := make(chan error, 1)
	go func() {
		req, err := http.NewRequest("GET", "http://"+listener.Addr().String()+"/api/events", nil)
		if err != nil {
			result <- err
			return
		}
		req.SetBasicAuth("hookbench", "demo-password")
		resp, err := client.Do(req)
		if err != nil {
			result <- err
			return
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err == nil && (resp.StatusCode != 200 || string(body) != `{"events":[]}`) {
			err = fmt.Errorf("response interrupted: %d %q", resp.StatusCode, body)
		}
		result <- err
	}()
	await(t, store.started)
	stop()
	deadline := time.Now().Add(time.Second)
	for !app.draining.Load() && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if !app.draining.Load() {
		t.Fatal("server did not enter drain state")
	}
	if got := direct(app, "GET", "/readyz", false); got.Code != 503 {
		t.Fatal("draining application reported ready")
	}
	if got := direct(app, "GET", "/api/events", true); got.Code != 503 {
		t.Fatal("draining application accepted new API request")
	}
	select {
	case err := <-done:
		t.Fatalf("server exited before in-flight operation completed: %v", err)
	default:
	}
	close(store.release)
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("in-flight request did not complete")
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("graceful shutdown did not return")
	}
}
