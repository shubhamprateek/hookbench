package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

//go:embed web/index.html web/app.js web/archive.js web/style.css
var web embed.FS

const maxBody = 16 << 10

var eventID = regexp.MustCompile("^[a-zA-Z0-9._:-]{1,128}$")
var assets = map[string]struct{ file, mime string }{
	"/":           {"index.html", "text/html; charset=utf-8"},
	"/app.js":     {"app.js", "text/javascript; charset=utf-8"},
	"/archive.js": {"archive.js", "text/javascript; charset=utf-8"},
	"/style.css":  {"style.css", "text/css; charset=utf-8"},
}

func response(w http.ResponseWriter, status int, data any) {
	body, err := json.Marshal(data)
	if err != nil {
		status, body = 500, []byte(`{"error":"Could not encode response"}`)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func fail(w http.ResponseWriter, status int, message string) {
	response(w, status, map[string]string{"error": message})
}

const (
	maxConcurrentAPI = 16
	storeTimeout     = 8 * time.Second
	readinessTimeout = time.Second
)

// application owns transport policy. Persistence implementation and server
// lifetime are independent concerns.
type application struct {
	store      eventStore
	expected   [sha256.Size]byte
	apiSlots   chan struct{}
	probeSlot  chan struct{}
	exportSlot chan struct{}
	draining   atomic.Bool
}

func newApplication(store eventStore, password string) *application {
	return &application{
		store: store, expected: sha256.Sum256([]byte("hookbench:" + password)),
		apiSlots:   make(chan struct{}, maxConcurrentAPI),
		probeSlot:  make(chan struct{}, 1),
		exportSlot: make(chan struct{}, 1),
	}
}

func (a *application) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
	if r.URL.Path == "/healthz" || r.URL.Path == "/readyz" {
		a.probe(w, r)
		return
	}
	user, pass, ok := r.BasicAuth()
	actual := sha256.Sum256([]byte(user + ":" + pass))
	if !ok || subtle.ConstantTimeCompare(actual[:], a.expected[:]) != 1 {
		h.Set("WWW-Authenticate", `Basic realm="HookBench", charset="UTF-8"`)
		fail(w, 401, "Authentication required")
		return
	}
	if r.Method == http.MethodGet {
		if asset, ok := assets[r.URL.Path]; ok {
			body, err := web.ReadFile("web/" + asset.file)
			if err != nil {
				fail(w, 500, "Asset unavailable")
				return
			}
			h.Set("Content-Type", asset.mime)
			_, _ = w.Write(body)
			return
		}
	}
	if r.URL.Path != "/api/events" && r.URL.Path != "/api/events/lookup" && r.URL.Path != "/api/events/original" && r.URL.Path != "/api/events/export" {
		fail(w, 404, "Not found")
		return
	}
	// Bound authenticated API operations so neither storage adapter
	// can accumulate an unlimited wait queue.
	if a.draining.Load() {
		fail(w, 503, "Service is shutting down")
		return
	}
	select {
	case a.apiSlots <- struct{}{}:
		defer func() { <-a.apiSlots }()
	default:
		fail(w, 503, "Service is busy")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeTimeout)
	defer cancel()
	r = r.WithContext(ctx)
	switch r.URL.Path {
	case "/api/events/lookup":
		lookupEvent(w, r, a.store)
	case "/api/events/original":
		downloadOriginal(w, r, a.store)
	case "/api/events/export":
		a.downloadExport(w, r)
	default:
		a.serveEvents(w, r)
	}
}

func (a *application) serveEvents(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		events, err := a.store.inbox(r.Context())
		if err != nil {
			failStorage(w, err, "Inbox unavailable")
			return
		}
		response(w, 200, map[string]any{"events": events})
	case http.MethodPost:
		a.ingest(w, r)
	default:
		w.Header().Set("Allow", "GET, POST")
		fail(w, 405, "Method not allowed")
	}
}

func (a *application) ingest(w http.ResponseWriter, r *http.Request) {
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		fail(w, 415, "Use application/json")
		return
	}
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	var oversized *http.MaxBytesError
	if r.ContentLength > maxBody || errors.As(err, &oversized) {
		fail(w, 413, "Provide at most 16384 bytes of JSON")
		return
	}
	var object map[string]json.RawMessage
	if err != nil || json.Unmarshal(b, &object) != nil || object == nil {
		fail(w, 400, "Expected a valid JSON object")
		return
	}
	id := r.Header.Get("X-Event-Id")
	if id == "" {
		var random [16]byte
		if _, err := rand.Read(random[:]); err != nil {
			fail(w, 500, "Could not generate event ID")
			return
		}
		id = hex.EncodeToString(random[:])
	}
	if !eventID.MatchString(id) {
		fail(w, 400, "Invalid X-Event-Id")
		return
	}
	duplicate, err := a.store.record(r.Context(), id, b)
	if err != nil {
		failStorage(w, err, "Could not store event")
		return
	}
	status := 201
	if duplicate {
		status = 200
	}
	response(w, status, map[string]any{"id": id, "duplicate": duplicate})
}

// Both read-only endpoints operate on exactly one authenticated event ID.
func eventLookupID(w http.ResponseWriter, r *http.Request) (string, bool) {
	h := w.Header()
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	if r.Method != http.MethodGet {
		h.Set("Allow", "GET")
		fail(w, 405, "Method not allowed")
		return "", false
	}
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
		fail(w, 403, "Cross-origin lookup not allowed")
		return "", false
	}
	query, err := url.ParseQuery(r.URL.RawQuery)
	ids := query["id"]
	if err != nil || len(query) != 1 || len(ids) != 1 || !eventID.MatchString(ids[0]) {
		fail(w, 400, "Provide one valid event ID")
		return "", false
	}
	return ids[0], true
}

// Lookup retrieves any retained ID, independent of the latest 50 distinct IDs.
func lookupEvent(w http.ResponseWriter, r *http.Request, store eventStore) {
	id, ok := eventLookupID(w, r)
	if !ok {
		return
	}
	e, err := store.lookup(r.Context(), id)
	if errors.Is(err, errEventNotFound) {
		fail(w, 404, "Event not found")
		return
	}
	if err != nil {
		failStorage(w, err, "Event unavailable")
		return
	}
	if !utf8.Valid(e.Payload) || !json.Valid(e.Payload) {
		fail(w, 422, "Original JSON unavailable")
		return
	}
	response(w, 200, map[string]event{"event": e})
}

// Download reads the immutable first delivery, without parsing or re-encoding it.
func downloadOriginal(w http.ResponseWriter, r *http.Request, store eventStore) {
	id, ok := eventLookupID(w, r)
	if !ok {
		return
	}
	h := w.Header()
	e, err := store.lookup(r.Context(), id)
	if errors.Is(err, errEventNotFound) {
		fail(w, 404, "Event not found")
		return
	}
	if err != nil {
		failStorage(w, err, "Payload unavailable")
		return
	}
	if !utf8.Valid(e.Payload) || !json.Valid(e.Payload) {
		fail(w, 422, "Original JSON unavailable")
		return
	}
	h.Set("Content-Type", "application/json")
	// A fixed filename avoids filesystem/header ambiguities in user-supplied IDs.
	h.Set("Content-Disposition", `attachment; filename="hookbench-event.json"`)
	_, _ = w.Write(e.Payload)
}

// Probes expose no event, account, database path or error details.
func (a *application) probe(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		fail(w, 405, "Method not allowed")
		return
	}
	if r.URL.Path == "/readyz" {
		if a.draining.Load() || len(a.apiSlots) == cap(a.apiSlots) {
			fail(w, 503, "Not ready")
			return
		}
		select {
		case a.probeSlot <- struct{}{}:
			defer func() { <-a.probeSlot }()
		default:
			fail(w, 503, "Not ready")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), readinessTimeout)
		defer cancel()
		if a.store.ready(ctx) != nil || a.draining.Load() || len(a.apiSlots) == cap(a.apiSlots) {
			fail(w, 503, "Not ready")
			return
		}
	}
	response(w, 200, map[string]string{"status": "ok"})
}

func failStorage(w http.ResponseWriter, err error, message string) {
	status := http.StatusInternalServerError
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		status = http.StatusServiceUnavailable
	}
	// An interrupted write may already have committed. Never retry it
	// automatically or tell a sender that no delivery was recorded.
	fail(w, status, message)
}
