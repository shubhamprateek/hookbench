# HookBench

A small, self-hosted webhook inbox with a phone-friendly web UI. Send a test event, inspect its stored JSON, then send the same ID again to see the delivery count rise without overwriting the original payload.

## Run locally

Requires Go 1.25+ and a C compiler (for the embedded SQLite driver).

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

## Optional shared PostgreSQL storage

SQLite remains the default for single-instance local use. To run multiple
HookBench processes against the same dedicated PostgreSQL database, provision
that database independently and inject its connection URL at runtime as
`HOOKBENCH_POSTGRES_URL`. No connection URL is stored in the repository.
Use `sslmode=verify-full` with the database's trusted CA; plaintext is
accepted only for an explicit loopback IP during local testing. Optional
`sslrootcert`, `sslcert`, and `sslkey` values may reference mounted files.
Use a restricted database owner capable of creating the dedicated
`hookbench` schema and its tables on first startup. Use the same
`HOOKBENCH_PASSWORD` runtime secret across replicas and an HTTPS reverse proxy.

Each process opens its own bounded pool (eight connections), initializes the
versioned schema transactionally under an advisory lock, and then uses the
same shared event table. The unique event ID and atomic transactional UPSERT preserve the
first payload as original bytes and count accepted deliveries. No local
SQLite fallback occurs if the database is unavailable. The existing SQLite
file is neither read nor migrated in PostgreSQL mode; switching storage
starts with the configured database's contents, not a copy of existing data.

The latest inbox is ordered by identity allocation (not commit time under
concurrent writes); retries do not move an event. Do not treat the separate
application replicas as database high availability. A shared database is
still a single dependency; use independently configured backups and
database failover. The application does not automatically retry writes after
ambiguous outcomes.

## Tests

```sh
go test -race ./...
node --test test/*.test.cjs
```

The opt-in integration suite requires a **fresh, empty, disposable local**
PostgreSQL database named `hookbench_test_...`. Set
`HOOKBENCH_TEST_POSTGRES_URL` using its loopback URL with `sslmode=disable`,
then run `go test -race -run TestPostgresTwoReplicas -count=1`. The test
creates its schema and writes synthetic events; never point it at real data.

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

## Private portable event archive

The inbox's **Download event archive (JSON)** link calls authenticated
`GET /api/events/export`. One read-only SQL statement reads all retained
events in ascending insertion-sequence order, independent of the latest-50
display or any filters. The version-1 JSON document contains an event count,
each exact event ID and receipt timestamp, decimal-string sequence and attempt
counts, and the original payload bytes in Base64 with a SHA-256 digest. This
preserves even legacy payloads that cannot be represented as UTF-8 JSON.
It does not serialize credentials, configuration, or database internals.

The endpoint is all-or-nothing: at most 500 distinct IDs and 8 MiB of archive
data, with a 16 KiB per-payload bound and bounded metadata sizes; oversized
snapshots return 409 and unsupported metadata returns 422. Invalid requests,
storage failures or cancellation never intentionally return a partial archive.
Normal HTTP download interruptions can still truncate a file; verify it parses
fully, the event count matches, and every decoded payload matches its digest.
A single export at a time is admitted per process (503 if busy), subject to
the existing API admission, context and write timeouts. The SQL cursor is
closed before bytes are sent to the client.

Archives can contain sensitive test payloads. Keep them private and do not
upload them to public sites. This is a bounded logical export, not a full
SQLite/PostgreSQL backup or recovery guarantee. There is no restore/import,
automatic upload, transfer, migration or data deletion. For larger stores use
independently configured database-native backup and tested recovery procedures.

### Check a downloaded archive on your device

In the **Private event archive** section, choose a downloaded JSON file and
select **Verify locally**. HTTPS (or localhost) is required for the browser's
Web Crypto SHA-256 implementation. The file is never uploaded or stored by
HookBench; the browser reads at most 8 MiB and checks the version, event count,
metadata bounds, duplicate fields and IDs, increasing sequence, canonical
Base64, and each original payload's SHA-256. Legacy non-JSON payload bytes
remain valid. Decimal counts are checked and summed exactly, including counts
larger than JavaScript's safe integer range. The result shows counts only.

This is a consistency and accidental-corruption check, not a signature.
Anyone who changes payloads and recomputes the digest can create a passing
archive. It does not compare against the live database, authenticate the
exporter, protect metadata cryptographically, or demonstrate recovery.

### Compare two archives locally

Select the reference archive as the baseline and a second file as the
comparison, then choose **Compare locally**. Both files must independently
pass the same verification checks (each at most 8 MiB); no comparison is
reported if either is invalid. The baseline is fully validated before the
second file is read, so a corrupt or cancelled baseline never starts a
candidate read. The comparison matches exact event IDs and
reports added/missing IDs, unchanged and changed shared IDs, and separate
counts of shared IDs whose attempts increased/decreased, original payload
bytes, stored receipt timestamp, or insertion sequence changed. Categories
for shared IDs can overlap. Total delivery attempts are exact decimal counts
in each file. Nothing is uploaded and no IDs, filenames, or payloads are
included in the results. This compares two logical snapshots only, not their
authenticity, live storage, or successful recovery.

Use **Cancel verification** or **Cancel comparison** to stop a local check.
Cancellation is cooperative: the currently pending file read or SHA-256
operation must settle first, and synchronous JSON parsing is not interrupted.
No further file or digest is started and no cancelled result is displayed.
File pickers and both start buttons remain disabled until the operation
finishes; then another check can safely start. The baseline and comparison
still have independent limits; this is not a streaming archive parser.
