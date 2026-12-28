package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"unicode/utf8"
)

const (
	maxExportRows  = 500
	maxExportBytes = 8 << 20
	maxExportID    = 128
	maxExportTime  = 64
)

var (
	errExportLimit   = errors.New("event archive exceeds limits")
	errExportInvalid = errors.New("event archive contains unsupported metadata")
)

// An archive is a portable logical snapshot, not a native database backup or
// restore format. Decimal strings preserve exact signed 64-bit values in JS.
type archivedEvent struct {
	Sequence      string `json:"sequence"`
	ID            string `json:"id"`
	Received      string `json:"received"`
	Attempts      string `json:"attempts"`
	PayloadBase64 string `json:"payload_base64"`
	PayloadSHA256 string `json:"payload_sha256"`
}

// Both adapters execute ONE SELECT, giving one statement snapshot. LIMIT
// maxExportRows+1 detects incomplete results instead of claiming completion.
// CASE bounds each returned byte sequence even for manually edited legacy
// databases; a too-large value must never cause an unbounded application allocation.
// The bundled SQLite driver supports octet_length(column), which can
// determine TEXT/BLOB byte size from record metadata before casting it.
func (s sqliteEventStore) export(ctx context.Context) ([]byte, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT seq, attempts,
		  CASE WHEN octet_length(id) <= ? THEN CAST(id AS BLOB) END,
		  CASE WHEN octet_length(received) <= ? THEN CAST(received AS BLOB) END,
		  octet_length(payload),
		  CASE WHEN octet_length(payload) <= ? THEN CAST(payload AS BLOB) END
		FROM events ORDER BY seq ASC LIMIT ?`,
		maxExportID, maxExportTime, maxBody, maxExportRows+1)
	return collectExport(ctx, rows, err)
}

func (s postgresEventStore) export(ctx context.Context) ([]byte, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT seq, attempts,
		  CASE WHEN octet_length(id) <= $1 THEN convert_to(id, 'UTF8') END,
		  CASE WHEN octet_length(received) <= $2 THEN convert_to(received, 'UTF8') END,
		  octet_length(payload),
		  CASE WHEN octet_length(payload) <= $3 THEN payload END
		FROM hookbench.events ORDER BY seq ASC LIMIT $4`,
		maxExportID, maxExportTime, maxBody, maxExportRows+1)
	return collectExport(ctx, rows, err)
}

// Materialize a strictly bounded archive before writing any attachment headers.
// This releases the database cursor before downloading, and rejects incomplete
// scans, size/row overflows and invalid metadata without returning partial data.
func collectExport(ctx context.Context, rows *sql.Rows, err error) ([]byte, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	body := make([]byte, 0, maxExportBytes)
	body = append(body, `{"format":"hookbench-events","version":1,"events":[`...)
	count := 0
	for rows.Next() {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if count == maxExportRows {
			return nil, errExportLimit
		}
		var seq, attempts, size int64
		var id, received, payload []byte
		if err := rows.Scan(&seq, &attempts, &id, &received, &size, &payload); err != nil {
			return nil, err
		}
		if size < 0 || size > maxBody {
			return nil, errExportLimit
		}
		if size != int64(len(payload)) || attempts <= 0 ||
			len(id) == 0 || len(id) > maxExportID || !utf8.Valid(id) ||
			len(received) == 0 || len(received) > maxExportTime || !utf8.Valid(received) {
			return nil, errExportInvalid
		}
		digest := sha256.Sum256(payload)
		item := archivedEvent{
			Sequence: strconv.FormatInt(seq, 10),
			ID:       string(id), Received: string(received),
			Attempts:      strconv.FormatInt(attempts, 10),
			PayloadBase64: base64.StdEncoding.EncodeToString(payload),
			PayloadSHA256: hex.EncodeToString(digest[:]),
		}
		encoded, err := json.Marshal(item)
		if err != nil {
			return nil, err
		}
		// The size cap includes the comma and exact closing metadata.
		suffixBytes := len(fmt.Sprintf(`],"event_count":%d}`+"\n", count+1))
		comma := 0
		if count > 0 {
			comma = 1
		}
		if len(body)+comma+len(encoded)+suffixBytes > maxExportBytes {
			return nil, errExportLimit
		}
		if comma != 0 {
			body = append(body, ',')
		}
		body = append(body, encoded...)
		count++
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	body = fmt.Appendf(body, `],"event_count":%d}`+"\n", count)
	return body, nil
}

func (a *application) downloadExport(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	if r.Method != http.MethodGet {
		h.Set("Allow", "GET")
		fail(w, 405, "Method not allowed")
		return
	}
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
		fail(w, 403, "Cross-origin export not allowed")
		return
	}
	if r.URL.RawQuery != "" || r.URL.ForceQuery {
		fail(w, 400, "Export does not accept filters")
		return
	}
	// Keep the larger allocation and download to one at a time per process,
	// independently of the general API admission bound.
	select {
	case a.exportSlot <- struct{}{}:
		defer func() { <-a.exportSlot }()
	default:
		fail(w, 503, "An export is already in progress")
		return
	}
	body, err := a.store.export(r.Context())
	switch {
	case errors.Is(err, errExportLimit):
		fail(w, 409, "Snapshot exceeds export limits; no archive created")
		return
	case errors.Is(err, errExportInvalid):
		fail(w, 422, "Snapshot has unsupported metadata; no archive created")
		return
	case err != nil:
		failStorage(w, err, "Archive unavailable")
		return
	}
	h.Set("Content-Type", "application/json")
	h.Set("Content-Disposition", `attachment; filename="hookbench-events.json"`)
	h.Set("Content-Length", strconv.Itoa(len(body)))
	_, _ = w.Write(body)
}
