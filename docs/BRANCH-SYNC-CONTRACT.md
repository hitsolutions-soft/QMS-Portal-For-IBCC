# Branch Synchronization Contract — To Be Finalized From Existing QMS Code

This contract is intentionally a design gate, not a guessed database schema. The existing branch QMS uses local PostgreSQL and already contains ticket workflows, queue maintenance operations and sync work in the Lahore branch. Before implementing cloud ticket tables, inspect and map the canonical schema and event transitions from the production branch code/migrations.

## Required delivery semantics

- Branch database writes the business change and its outbox event in the same local transaction.
- Outbox events receive an immutable event UUID, branch installation ID, branch ID, aggregate type/id, event type, schema version, occurred-at timestamp and payload.
- Cloud ingestion authenticates the installation independently of the payload.
- Cloud confirms accepted event IDs; branch marks only those IDs delivered.
- Retries are expected; cloud ingestion must be idempotent.
- Out-of-order events must be detected and resolved using aggregate sequence/version, not arrival time alone.
- Deletion is represented as an auditable tombstone/event; historical records should not silently disappear.
- Offline branches continue operating locally and drain their outbox when connectivity returns.

## Events to map from the branch implementation

- Ticket created and ticket identity/sequence assigned.
- Called, serving, completed, skipped, held, resumed, transferred, pending and cleared-pending transitions.
- Ticket sequence reset and reset reason/actor.
- Counter created, changed, deleted, active, inactive and connectivity heartbeat.
- Department/counter assignment changes.
- Display/playlist heartbeat and state where the branch QMS has such telemetry.
- Feedback submission with language, rating/answer schema and privacy-minimized metadata.
- QR public tracking status projection, using a separate opaque tracking token rather than exposing internal database IDs.

## Mapping checklist

For each branch table/function/trigger, record:

- Source table and primary key.
- Authoritative write path (route, IPC handler, trigger or function).
- State machine and allowed transitions.
- Actor identity and permission check.
- Transaction boundary.
- Existing outbox/sync mechanism, if any.
- PII classification and minimization decision.
- Cloud projection and retention requirement.

Do not implement direct table replication until this mapping is approved. Replicate business events or a carefully defined reporting projection, not arbitrary local database internals.
