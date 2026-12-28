# HookBench

A small, self-hosted webhook inbox with a phone-friendly web UI. Send a test event, inspect its stored JSON, then send the same ID again to see the delivery count rise without overwriting the original payload.

## Run locally

Requires Go 1.23+ and a C compiler (for the embedded SQLite driver).

```sh
export HOOKBENCH_PASSWORD="$(openssl rand -hex 24)"
printf 'Password: %s\n' "$HOOKBENCH_PASSWORD"
go run .
```

Open http://127.0.0.1:8080 and sign in as `hookbench` with the generated password. Use **Send event** twice to test duplicate handling or **New ID** to create a distinct event. The file `hookbench.sqlite3` survives restarts. The Go server uses the same SQLite schema as the original version; keep the existing database file or volume to preserve events. Back up the database before switching versions.

## Send from another app during development

```sh
curl -u "hookbench:$HOOKBENCH_PASSWORD" \
  -H 'Content-Type: application/json' -H 'X-Event-Id: order-123' \
  -d '{"type":"order.created","order_id":"123"}' http://127.0.0.1:8080/api/events
```

New IDs return 201, duplicates return 200, and requests without an ID get a new ID. The first accepted payload for an ID stays unchanged. The web inbox shows the latest 50 distinct IDs. Filter by ID or repeated deliveries. Open event details stay expanded through filtering and inbox refresh (until the event leaves the recent list). The displayed time is the first receipt, not the time of a retry.

## Container / deployment

```sh
docker build -t hookbench .
docker volume create hookbench-data
docker run --rm -p 127.0.0.1:8080:8080 --env HOOKBENCH_PASSWORD \
  --mount source=hookbench-data,target=/data hookbench
```

The container listens on `PORT` (default 8080). To use remotely, put it behind an HTTPS reverse proxy or private network. Keep the database on a persistent disk, inject a strong password as a secret, and apply ingress rate limiting if publicly reachable. Basic authentication is required for the UI and every API request. This version is single-user, does not verify provider signatures, and does not make outbound requests. Use synthetic/test payloads only, rotate data manually, and do not use it as a production webhook gateway.

## Tests

```sh
go test -race ./...
node --test test/*.test.cjs
```

The inbox search matches event IDs and a top-level string `type` in the original payload. It combines with **Duplicate deliveries only** and checks the latest 50 distinct events, not the entire history.

Send feedback identifies the submitted event ID even if you edit the next event while a request is pending.

An incomplete or malformed refresh response leaves the last successfully loaded
inbox in place. Refresh again to recover when the server is available.

Open an event and choose **Use ID in editor** to prepare a duplicate-delivery
experiment. This copies only the existing ID into the form, leaves the current
JSON draft untouched, and sends nothing until you choose **Send event**.

The inbox displays the stored JSON text when the API supplies it, preserving
numeric literals (including integers larger than JavaScript can represent
exactly), whitespace and duplicate keys from the first delivery. The API still
returns the structured `payload` for existing clients, plus optional
`payload_text` for valid UTF-8 stored JSON. Older responses, or stored text
that is not valid UTF-8, use a clearly labeled parsed view instead.

If a send response is lost or does not confirm the submitted ID and its
new/duplicate status, the editor reports an unconfirmed delivery instead of
claiming success. Refresh the inbox before deciding whether to retry with
the same ID. A retry can increase the delivery count even when the first
attempt's response was lost; the original payload remains unchanged.

After a confirmed send, **View confirmed event** opens the exact ID in the
last loaded inbox. It clears filters only when they hide that event and you
choose the action. If the ID is no longer among the latest 50 distinct IDs (or
the refresh failed), it reports that it is not in the loaded inbox; you can
refresh manually. Viewing never sends a request or changes the editor.

The inbox summary reports total accepted deliveries and repeats (all
deliveries after each ID's first receipt) for the loaded recent IDs and, when
filters are active, the matching subset. These are not lifetime inbox counts.
Only the latest 50 distinct IDs at most are loaded; filtering requests no new
data, and a failed refresh clearly labels the previous snapshot. Summing valid
per-ID counts uses exact integer arithmetic even if the sum exceeds the
JavaScript safe integer range.

Choose **Download original JSON** in an event's expanded details to save its
first delivery as received, including exact whitespace, duplicate keys and
numeric literals. This authenticated read-only download never sends another
event or changes its delivery count. It is offered only when original UTF-8
JSON is available. The same endpoint, `GET /api/events/original?id=order-123`,
accepts a known event ID even outside the latest 50. Keep downloaded test
payloads private; this is not a database backup.

Use **Find a retained event** to look up a known exact, case-sensitive ID
across the whole retained database, even outside the latest 50 distinct IDs.
The authenticated GET endpoint `/api/events/lookup?id=order-123` returns
the original JSON text, first receipt timestamp and current delivery count.
Lookup never submits another event, changes the inbox filters or edits the
test draft. Unknown IDs return 404; invalid query arguments return 400.
Original text that is invalid UTF-8 or invalid JSON returns 422 instead
of presenting a misleading result. The result reflects the time of lookup;
repeat the lookup to see newer delivery counts.

## Lifecycle and architecture

The server now limits concurrent authenticated API operations to 16 and applies
an eight-second storage-call context deadline. Saturation returns 503; an
interrupted write is still ambiguous, so no automatic retry occurs.

Configure process liveness as `GET /healthz` and storage readiness as
`GET /readyz`. These unauthenticated probes return a generic success or failure
without exposing event data. Readiness checks the event table (not future disk
write success) and reports unavailable while draining, saturated, or unable
to read the store. All UI and event endpoints still require Basic Auth.

SIGTERM/SIGINT starts graceful shutdown with up to 20 seconds for active
requests; allow a longer termination grace period at the host. This edition
still uses one local SQLite database and is **single-instance**. See
[ADR 001](docs/architecture.md) for the tested boundaries and an explicitly
unimplemented multi-replica design and migration test plan.
