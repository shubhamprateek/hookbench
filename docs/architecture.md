# ADR 001: isolate persistence and bound service lifetime

Status: implemented for the single-instance SQLite edition.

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
  The implemented edition is not distributed or highly available.

## Proposed design for a separately approved future multi-replica edition

1. Keep the same interface; implement a PostgreSQL adapter with a bounded
   connection pool, explicit connection/query deadlines, and a schema managed
   by transactional versioned migrations. Store the original payload in a
   BYTEA column, not JSONB (which canonicalizes bytes and loses duplicate keys);
   preserve the current event ID case sensitivity and first receipt timestamp.
2. Use a unique index on event ID and an atomic upsert in one transaction.
   Preserve both original bytes and increment semantics; allocate stable
   insertion sequence for latest-50 order. Do not use a read-then-write
   application-side lock or replica-local cache as the source of truth.
3. Connect stateless service replicas to one shared primary using secrets from
   the runtime environment, with TLS and restricted database roles. Run the
   same behavioral contract tests for each adapter, plus concurrent writes
   from separate instances, connection pool exhaustion, deadline/cancellation,
   primary failover, rollback, and restart persistence tests using an isolated
   disposable database. Delay a success acknowledgement until commit succeeds.
   Verify the exact error semantics when a client loses the response.
4. Treat storage migration as an offline or quiesced, separately authorized
   operation: create a consistent source backup, test restore, transfer
   IDs/sequence/attempts/timestamp/payload as bytes without reinterpretation,
   verify counts and digests, and test rollback before switching traffic.
   Never point existing release branches or live volumes at an untested
   migration. A replica count alone is not fault tolerance.
5. Add synthetic load tests and bounded retention/backups; use aggregate
   latency, saturation, failure counters and readiness checks, never log event
   payloads, credentials or identifiers. Use measured capacity and error rates
   to choose pool, admission and retention settings rather than assuming an
   unbounded workload.

The proposed PostgreSQL adapter, HA database, distributed test harness,
failover and migration have **not** been implemented or tested in this PR.
