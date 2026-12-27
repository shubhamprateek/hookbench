package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"time"
	"unicode/utf8"

	_ "github.com/mattn/go-sqlite3"
)

//go:embed web/index.html web/app.js web/style.css
var web embed.FS

const maxBody = 16 << 10

var eventID = regexp.MustCompile("^[a-zA-Z0-9._:-]{1,128}$")
var assets = map[string]struct{ file, mime string }{
	"/":          {"index.html", "text/html; charset=utf-8"},
	"/app.js":    {"app.js", "text/javascript; charset=utf-8"},
	"/style.css": {"style.css", "text/css; charset=utf-8"},
}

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

func inbox(ctx context.Context, db *sql.DB) ([]event, error) {
	rows, err := db.QueryContext(ctx, "SELECT id, received, payload, attempts FROM events ORDER BY seq DESC LIMIT 50")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	events := make([]event, 0)
	for rows.Next() {
		var e event
		var payload string
		if err := rows.Scan(&e.ID, &e.Received, &payload, &e.Attempts); err != nil {
			return nil, err
		}
		e.Payload = json.RawMessage(payload)
		// Keep the original JSON text separate from the structured legacy field.
		// JSON string encoding is lossless for valid UTF-8 storage.
		if utf8.ValidString(payload) {
			e.PayloadText = payload
		}
		events = append(events, e)
	}
	return events, rows.Err()
}

func storeEvent(ctx context.Context, db *sql.DB, id string, raw []byte) (bool, error) {
	var attempts int
	err := db.QueryRowContext(ctx, `INSERT INTO events (id, received, payload) VALUES (?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET attempts = attempts + 1 RETURNING attempts`,
		id, time.Now().UTC().Format(time.RFC3339), string(raw)).Scan(&attempts)
	return attempts > 1, err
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

func handler(db *sql.DB, password string) http.Handler {
	expected := sha256.Sum256([]byte("hookbench:" + password))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Cache-Control", "no-store")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
		user, pass, ok := r.BasicAuth()
		actual := sha256.Sum256([]byte(user + ":" + pass))
		if !ok || subtle.ConstantTimeCompare(actual[:], expected[:]) != 1 {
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
		if r.URL.Path == "/api/events/lookup" {
			lookupEvent(w, r, db)
			return
		}
		if r.URL.Path == "/api/events/original" {
			downloadOriginal(w, r, db)
			return
		}
		if r.URL.Path != "/api/events" {
			fail(w, 404, "Not found")
			return
		}
		switch r.Method {
		case http.MethodGet:
			events, err := inbox(r.Context(), db)
			if err != nil {
				fail(w, 500, "Inbox unavailable")
				return
			}
			response(w, 200, map[string]any{"events": events})
		case http.MethodPost:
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
			duplicate, err := storeEvent(r.Context(), db, id, b)
			if err != nil {
				fail(w, 500, "Could not store event")
				return
			}
			status := 201
			if duplicate {
				status = 200
			}
			response(w, status, map[string]any{"id": id, "duplicate": duplicate})
		default:
			h.Set("Allow", "GET, POST")
			fail(w, 405, "Method not allowed")
		}
	})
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
func lookupEvent(w http.ResponseWriter, r *http.Request, db *sql.DB) {
	id, ok := eventLookupID(w, r)
	if !ok {
		return
	}
	var e event
	var raw string
	err := db.QueryRowContext(r.Context(),
		"SELECT id, received, payload, attempts FROM events WHERE id = ?", id).
		Scan(&e.ID, &e.Received, &raw, &e.Attempts)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 404, "Event not found")
		return
	}
	if err != nil {
		fail(w, 500, "Event unavailable")
		return
	}
	if !utf8.ValidString(raw) || !json.Valid([]byte(raw)) {
		fail(w, 422, "Original JSON unavailable")
		return
	}
	e.Payload = json.RawMessage(raw)
	e.PayloadText = raw
	response(w, 200, map[string]event{"event": e})
}

// Download reads the immutable first delivery, without parsing or re-encoding it.
func downloadOriginal(w http.ResponseWriter, r *http.Request, db *sql.DB) {
	id, ok := eventLookupID(w, r)
	if !ok {
		return
	}
	h := w.Header()
	var raw string
	err := db.QueryRowContext(r.Context(), "SELECT payload FROM events WHERE id = ?", id).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 404, "Event not found")
		return
	}
	if err != nil {
		fail(w, 500, "Payload unavailable")
		return
	}
	if !utf8.ValidString(raw) || !json.Valid([]byte(raw)) {
		fail(w, 422, "Original JSON unavailable")
		return
	}
	h.Set("Content-Type", "application/json")
	// A fixed filename avoids filesystem/header ambiguities in user-supplied IDs.
	h.Set("Content-Disposition", `attachment; filename="hookbench-event.json"`)
	_, _ = io.WriteString(w, raw)
}

func env(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func main() {
	bind := flag.String("bind", "127.0.0.1", "Address to listen on")
	port := flag.String("port", env("PORT", "8080"), "Port to listen on")
	path := flag.String("db", env("HOOKBENCH_DB", "hookbench.sqlite3"), "SQLite file")
	flag.Parse()
	password := os.Getenv("HOOKBENCH_PASSWORD")
	if password == "" {
		log.Fatal("set HOOKBENCH_PASSWORD before starting")
	}
	db, err := openStore(*path)
	if err != nil {
		log.Fatal("cannot open event database: ", err)
	}
	defer db.Close()
	addr := net.JoinHostPort(*bind, *port)
	server := &http.Server{Addr: addr, Handler: handler(db, password), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 << 10}
	log.Print("HookBench listening on ", addr)
	if err := server.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}
