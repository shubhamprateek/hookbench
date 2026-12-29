package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func hit(t *testing.T, target, method, path, data, id string, auth bool) (int, []byte) {
	t.Helper()
	req, err := http.NewRequest(method, target+path, bytes.NewBufferString(data))
	if err != nil {
		t.Fatal(err)
	}
	if auth {
		req.SetBasicAuth("hookbench", "demo-password")
	}
	if method == "POST" {
		req.Header.Set("Content-Type", "application/json")
	}
	if id != "" {
		req.Header.Set("X-Event-Id", id)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, b
}

func start(t *testing.T, path string) (string, func()) {
	t.Helper()
	db, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(newApplication(sqliteEventStore{db: db}, "demo-password"))
	return s.URL, func() { s.Close(); db.Close() }
}

func TestFrontendAndAuthentication(t *testing.T) {
	url, stop := start(t, filepath.Join(t.TempDir(), "events.sqlite3"))
	defer stop()
	for _, path := range []string{"/", "/app.js", "/archive.js", "/style.css", "/api/events"} {
		if status, _ := hit(t, url, "GET", path, "", "", false); status != 401 {
			t.Errorf("%s unauthenticated: %d", path, status)
		}
		if status, _ := hit(t, url, "GET", path, "", "", true); status != 200 {
			t.Errorf("%s authenticated: %d", path, status)
		}
	}
	status, body := hit(t, url, "GET", "/", "", "", true)
	if status != 200 {
		t.Fatalf("frontend: %d", status)
	}
	for _, marker := range []string{"Send a test event", "/archive.js", "Verify locally"} {
		if !bytes.Contains(body, []byte(marker)) {
			t.Fatalf("frontend missing %q", marker)
		}
	}
	if status, _ := hit(t, url, "POST", "/api/events", "{}", "", false); status != 401 {
		t.Fatalf("unauthenticated insert: %d", status)
	}
}

func TestDuplicateAndReopenExistingDatabase(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.sqlite3")
	func() {
		url, stop := start(t, path)
		defer stop()
		if status, body := hit(t, url, "GET", "/api/events", "", "", true); status != 200 || string(body) != `{"events":[]}` {
			t.Fatalf("empty inbox: %d %s", status, body)
		}
		if status, body := hit(t, url, "POST", "/api/events", `{"first":true}`, "demo-1", true); status != 201 || !bytes.Contains(body, []byte(`"duplicate":false`)) {
			t.Fatalf("insert: %d %s", status, body)
		}
		if status, body := hit(t, url, "POST", "/api/events", `{"changed":true}`, "demo-1", true); status != 200 || !bytes.Contains(body, []byte(`"duplicate":true`)) {
			t.Fatalf("duplicate: %d %s", status, body)
		}
	}()
	url, stop := start(t, path)
	defer stop()
	status, body := hit(t, url, "GET", "/api/events", "", "", true)
	var inbox struct {
		Events []event `json:"events"`
	}
	if status != 200 || json.Unmarshal(body, &inbox) != nil || len(inbox.Events) != 1 {
		t.Fatalf("stored events: %d %s", status, body)
	}
	e := inbox.Events[0]
	if e.ID != "demo-1" || e.Attempts != 2 || string(e.Payload) != `{"first":true}` {
		t.Fatalf("unexpected stored event: %+v", e)
	}
}

func TestInputValidation(t *testing.T) {
	url, stop := start(t, filepath.Join(t.TempDir(), "events.sqlite3"))
	defer stop()
	for _, c := range []struct {
		body, id string
		code     int
	}{
		{`{"a":NaN}`, "demo", 400}, {`[1]`, "demo", 400}, {"nope", "demo", 400}, {"", "demo", 400},
		{"null", "demo", 400}, {"{}", "bad ID", 400}, {strings.Repeat("X", maxBody+1), "demo", 413},
		{`{"x":1}`, "", 201},
	} {
		if status, _ := hit(t, url, "POST", "/api/events", c.body, c.id, true); status != c.code {
			t.Errorf("expected %d, got %d for ID %q", c.code, status, c.id)
		}
	}
}

func TestOriginalPayloadTextPreservesNumbersWhitespaceAndFirstDelivery(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.sqlite3")
	original := " {\n  \"type\": \"order.created\", \"int\": 9007199254740993, \"decimal\": 1.2300, \"a\": 1, \"a\": 2\n}\n"
	url, stop := start(t, path)
	if status, body := hit(t, url, "POST", "/api/events", original, "precision-demo", true); status != 201 {
		stop()
		t.Fatalf("first event: %d %s", status, body)
	}
	if status, body := hit(t, url, "POST", "/api/events", `{"replacement":true}`, "precision-demo", true); status != 200 {
		stop()
		t.Fatalf("duplicate: %d %s", status, body)
	}
	stop()

	url, stop = start(t, path)
	defer stop()
	status, body := hit(t, url, "GET", "/api/events", "", "", true)
	var reply struct {
		Events []struct {
			ID          string          `json:"id"`
			Attempts    int             `json:"attempts"`
			Payload     json.RawMessage `json:"payload"`
			PayloadText string          `json:"payload_text"`
		} `json:"events"`
	}
	if status != 200 || json.Unmarshal(body, &reply) != nil || len(reply.Events) != 1 {
		t.Fatalf("inbox: %d %s", status, body)
	}
	e := reply.Events[0]
	if e.ID != "precision-demo" || e.Attempts != 2 || e.PayloadText != original {
		t.Fatalf("original payload text not preserved: %+v", e)
	}
	if !bytes.Contains(e.Payload, []byte("9007199254740993")) {
		t.Fatalf("existing structured payload changed: %s", e.Payload)
	}
}

func TestDownloadOriginalEvent(t *testing.T) {
	url, stop := start(t, filepath.Join(t.TempDir(), "events.sqlite3"))
	defer stop()
	original := " \r\n{ \"a\":1, \"a\":2, \"large\":9007199254740993, \"text\":\"日本語\" }\n"
	id := "demo:1"
	if status, _ := hit(t, url, "POST", "/api/events", original, id, true); status != 201 {
		t.Fatal(status)
	}
	if status, _ := hit(t, url, "POST", "/api/events", `{"replacement":true}`, id, true); status != 200 {
		t.Fatal(status)
	}
	path := "/api/events/original?id=demo%3A1"
	for _, c := range []struct {
		method, path, site string
		auth               bool
		code               int
	}{
		{"GET", path, "", false, 401},
		{"GET", path, "cross-site", true, 403},
		{"GET", path, "same-site", true, 403},
		{"GET", path, "same-origin", true, 200},
		{"GET", path, "", true, 200},
		{"GET", "/api/events/original?id=missing", "", true, 404},
		{"GET", "/api/events/original", "", true, 400},
		{"GET", "/api/events/original?id=demo%3A1&id=missing", "", true, 400},
		{"GET", "/api/events/original?id=bad%2Fid", "", true, 400},
		{"GET", "/api/events/original?id=demo%3A1&extra=yes", "", true, 400},
		{"POST", path, "", true, 405},
	} {
		req, err := http.NewRequest(c.method, url+c.path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if c.auth {
			req.SetBasicAuth("hookbench", "demo-password")
		}
		if c.site != "" {
			req.Header.Set("Sec-Fetch-Site", c.site)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != c.code {
			t.Fatalf("%+v: got %d %s", c, resp.StatusCode, body)
		}
		if resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatal("missing cache protection")
		}
		if c.code == 200 {
			if string(body) != original {
				t.Fatalf("changed raw payload %q", body)
			}
			if resp.Header.Get("Content-Disposition") != `attachment; filename="hookbench-event.json"` ||
				resp.Header.Get("Content-Type") != "application/json" ||
				resp.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" {
				t.Fatal(resp.Header)
			}
		} else if bytes.Contains(body, []byte("9007199254740993")) {
			t.Fatal("leaked original payload")
		}
	}
	_, body := hit(t, url, "GET", "/api/events", "", "", true)
	var state struct{ Events []event }
	if json.Unmarshal(body, &state) != nil || len(state.Events) != 1 || state.Events[0].Attempts != 2 {
		t.Fatalf("download changed inbox: %s", body)
	}
}

func TestDownloadRetainedEventOutsideInboxAndRejectInvalidUTF8(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.sqlite3")
	db, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	// Seed a legacy event whose bytes are not valid UTF-8.
	invalid := "{\"text\":\"" + string([]byte{0xff}) + "\"}"
	_, err = db.Exec("INSERT INTO events(id, received, payload) VALUES (?, ?, ?)", "invalid-text", "2026-01-01T00:00:00Z", invalid)
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	url, stop := start(t, path)
	defer stop()
	original := "{\"test\":true}\n"
	if code, _ := hit(t, url, "POST", "/api/events", original, "old", true); code != 201 {
		t.Fatal(code)
	}
	for i := 0; i < 50; i++ {
		if code, _ := hit(t, url, "POST", "/api/events", `{}`, fmt.Sprintf("new-%d", i), true); code != 201 {
			t.Fatal(code)
		}
	}
	code, body := hit(t, url, "GET", "/api/events", "", "", true)
	if code != 200 || bytes.Contains(body, []byte(`"id":"old"`)) {
		t.Fatalf("old event should be outside the inbox: %d", code)
	}
	code, body = hit(t, url, "GET", "/api/events/original?id=old", "", "", true)
	if code != 200 || string(body) != original {
		t.Fatalf("old event unavailable: %d %q", code, body)
	}
	code, body = hit(t, url, "GET", "/api/events/original?id=invalid-text", "", "", true)
	if code != 422 || bytes.Contains(body, []byte{0xff}) {
		t.Fatalf("malformed original: %d %q", code, body)
	}
}

func TestExactLookupAcrossRetainedHistory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lookup.sqlite3")
	db, err := openStore(path)
	if err != nil {
		t.Fatal(err)
	}
	invalid := "{\"text\":\"" + string([]byte{0xff}) + "\"}"
	if _, err := db.Exec("INSERT INTO events(id, received, payload) VALUES (?, ?, ?)",
		"legacy", "2026-01-01T00:00:00Z", invalid); err != nil {
		t.Fatal(err)
	}
	db.Close()
	target, stop := start(t, path)
	defer stop()
	original := " \n{\"a\":1,\"a\":2,\"n\":9007199254740993}\n"
	id := "Older:1"
	if status, _ := hit(t, target, "POST", "/api/events", original, id, true); status != 201 {
		t.Fatal(status)
	}
	if status, _ := hit(t, target, "POST", "/api/events", "{}", id, true); status != 200 {
		t.Fatal(status)
	}
	for i := 0; i < 50; i++ {
		if status, _ := hit(t, target, "POST", "/api/events", "{}", fmt.Sprintf("new-%d", i), true); status != 201 {
			t.Fatal(status)
		}
	}
	status, body := hit(t, target, "GET", "/api/events", "", "", true)
	if status != 200 || bytes.Contains(body, []byte(id)) {
		t.Fatalf("expected event outside recent history: %d %s", status, body)
	}
	for _, check := range []struct {
		method, query, site string
		auth                bool
		want                int
	}{
		{"GET", "?id=Older%3A1", "", false, 401},
		{"GET", "?id=Older%3A1", "cross-site", true, 403},
		{"GET", "?id=Older%3A1", "same-site", true, 403},
		{"GET", "?id=Older%3A1", "same-origin", true, 200},
		{"GET", "?id=Older%3A1", "", true, 200},
		{"GET", "?id=older%3A1", "", true, 404},
		{"GET", "?id=missing", "", true, 404},
		{"GET", "?id=legacy", "", true, 422},
		{"GET", "", "", true, 400},
		{"GET", "?id=Older%3A1&id=missing", "", true, 400},
		{"GET", "?id=Older%3A1&extra=true", "", true, 400},
		{"GET", "?id=bad%2Fid", "", true, 400},
		{"POST", "?id=Older%3A1", "", true, 405},
	} {
		req, err := http.NewRequest(check.method, target+"/api/events/lookup"+check.query, nil)
		if err != nil {
			t.Fatal(err)
		}
		if check.auth {
			req.SetBasicAuth("hookbench", "demo-password")
		}
		if check.site != "" {
			req.Header.Set("Sec-Fetch-Site", check.site)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != check.want || resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("%+v: got %d %s", check, resp.StatusCode, body)
		}
		if check.want == 200 {
			var result struct {
				Event event
			}
			if err := json.Unmarshal(body, &result); err != nil {
				t.Fatal(err)
			}
			if result.Event.ID != id || result.Event.PayloadText != original ||
				result.Event.Attempts != 2 || result.Event.Received == "" ||
				resp.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" {
				t.Fatalf("invalid exact lookup: %+v", result.Event)
			}
		} else if bytes.Contains(body, []byte("9007199254740993")) {
			t.Fatal("lookup leaked original payload")
		}
	}
	status, body = hit(t, target, "GET", "/api/events/original?id=Older%3A1", "", "", true)
	if status != 200 || string(body) != original {
		t.Fatal("lookup changed original payload")
	}
}
