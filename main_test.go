package main

import (
	"bytes"
	"encoding/json"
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
	s := httptest.NewServer(handler(db, "demo-password"))
	return s.URL, func() { s.Close(); db.Close() }
}

func TestFrontendAndAuthentication(t *testing.T) {
	url, stop := start(t, filepath.Join(t.TempDir(), "events.sqlite3"))
	defer stop()
	for _, path := range []string{"/", "/app.js", "/style.css", "/api/events"} {
		if status, _ := hit(t, url, "GET", path, "", "", false); status != 401 {
			t.Errorf("%s unauthenticated: %d", path, status)
		}
		if status, _ := hit(t, url, "GET", path, "", "", true); status != 200 {
			t.Errorf("%s authenticated: %d", path, status)
		}
	}
	if status, body := hit(t, url, "GET", "/", "", "", true); status != 200 || !bytes.Contains(body, []byte("Send a test event")) {
		t.Fatalf("frontend: %d %s", status, body)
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
