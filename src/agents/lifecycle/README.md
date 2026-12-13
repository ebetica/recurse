# Lifecycle admission and retry state

Owns shared lifecycle leases and the retry state for deferred tree operations.
The tree and supervisor use these primitives but decide which operations to run.

**Source files:** [index.ts](index.ts) exposes the lifecycle contracts;
[mutation_guard.ts](mutation_guard.ts) owns in-process admission and cross-process
leases. [retry/](retry/) owns backoff and reseeds deferred operations from
persisted intent; lease imports do not load the stores used by retry.
A pause belongs to this server generation, not to the stored deletion intent.
This lets a new request or startup retry after storage is restored.

## Rules for changes

- Keep lock ordering, token nesting and cancellation at their existing boundaries.
  The [agent tree model](../../../specs/tla/tree/README.md) covers reservation,
  deadlines and release ordering, and the creates, moves and deletions that
  run under the lease.
- Keep retries keyed to the deferred intent, and leave coordinator policy outside
  this module.
