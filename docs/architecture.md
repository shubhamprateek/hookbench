# ADR 001: isolate persistence and bound service lifetime

Status: implemented for SQLite and optional shared PostgreSQL storage.

## Current guarantees and limits

* HTTP transport and input policy live in `http.go`; event persistence in
  `store.go`; process configuration, listener and graceful stop in `main.go`.
  The transport uses an event-store interface rather than SQL calls.
* The current SQLite adapter uses one connection and an atomic UPSERT keyed by
  event ID. A repeat increments the accepted-delivery count without replacing
  timestamp or first payload bytes. A response can be lost after committing;
  retries are deliberately not deduplicated as requests. No automatic write
  retry is attempted.
* The API accepts no more than 16 simultaneous operations per instance,
  rejecting excess traffic with 503 rather than growing an unlimited queue.
  Each admitted request has an eight-second context bound for storage calls;
  the server has separate request/header/write/idle timeouts. SQLite busy
  waiting may not honor context cancellation immediately (five-second busy
  timeout). Do not infer a hard real-time SLA. Volumes require independent
  consistent backups and restore tests.
* `GET /healthz` tests process responsiveness. `GET /readyz` tests read access
  to the event table with a short deadline and reports 503 when saturated,
  unavailable, or draining. The probes say nothing about free disk space,
  future write success, or remote redundancy. They reveal no event data.
* SIGINT/SIGTERM marks the application draining and stops new network requests.
  Active requests can finish within the 20-second shutdown budget, after
  which the server closes remaining connections. On shutdown deadline
  failure, the process reports failure. Use a hosting termination grace
  period longer than this budget.
* Keep SQLite on its own durable volume. **Do not mount one SQLite database
  across multiple replicas or assume WAL is safe on a shared filesystem.**
  The SQLite edition is not distributed or highly available.

## Shared PostgreSQL adapter

The optional PostgreSQL adapter is implemented behind the same persistence
interface. Its startup transaction takes an advisory lock shared by all
instances, checks the schema version, and creates the first schema only if
needed. An unsupported version or missing table prevents startup. A short
startup context bounds waiting on the database; on failure no local store is
silently created. Local SQLite is still the default.

Each service process has a pool of at most eight database connections, a
three-second connection timeout, and the existing eight-second request
context. Connection lifetime and idle time are bounded. Remote connection
URLs require TLS hostname/certificate verification; the loopback test
exception is explicit. Driver errors are not returned to clients or printed
with credentials. Keep credentials in runtime secrets, outside source.
Use a dedicated database with a restricted owner, not a shared administrative
database.

The shared table uses case-sensitive IDs, BYTEA payloads, and an identity
sequence. An atomic UPSERT inside an explicit transaction preserves first receipt
and bytes while incrementing attempts. The transaction cannot auto-commit a
statement that completes after cancellation while waiting for a row lock.
Success is returned only after commit; a lost commit acknowledgement can
still be ambiguous. Receipt time comes from the primary. Identity order
is allocation order, not a global commit-time guarantee; duplicates never
alter the original sequence. A client can lose the acknowledgement after
commit; a manual retry may increment attempts. No application-level write
retry occurs.

Integration tests use a disposable PostgreSQL instance and separate connection
pools: concurrent schema initialization; concurrent duplicate delivery;
byte-exact payload including duplicate keys and large numbers; cancellation
while a row lock is held; continued service after rollback; case-sensitive
IDs; recent-list ordering; replacement replica reads and original downloads.
These tests establish shared-core correctness for the exercised cases.
A separate local smoke test ran two compiled instances against PostgreSQL
with certificate verification, stopped one replica, stopped the database
primary, observed 503 readiness with process liveness intact, and restarted
the same primary. The surviving instance recovered and returned the original
payload and count. This is recovery from a restart, not primary failover;
the tests do not establish database HA, cross-region guarantees, or a
performance SLA.

## Remaining operational work

* Migration from existing SQLite is not implemented. An offline/quiesced
  migration must preserve every ID, sequence, timestamp, attempts and original
  bytes, verifying source/target counts and digests with a backup and tested
  rollback. Do not point real volumes at an untested migration.
* Validate database-level failover with a separately provisioned primary and
  standby, TLS certificates, restricted roles, tested backups, and fault
  injection. Nothing here provisions or changes a live service.
* Set retention and database resource limits. Add aggregate latency, saturation
  and failure metrics without recording identifiers, payloads or credentials;
  size pools/admission using measured results, not assumptions.
