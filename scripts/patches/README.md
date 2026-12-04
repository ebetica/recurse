# Dependency patches

Prefer a Pi extension to a patch so the behaviour stays in code Recurse owns.

The `pi-durable` patch sets `pi.inbox` to version 2 with an identity
migration, so Pi can open stores that Recurse's earlier input-hook patch wrote
at that version.

It also exports `executeToolInTask`, which runs a tool inside another task
with a nested attempt, so a background codemode script keeps the journal and
the reviewed nested calls a tool call has after the call itself returns (see
[scripts.ts](../../src/extensions/core/shells/scripts.ts)). The outer tool runs
without tool hooks, so only that module calls it, and only with the codemode
tool; every call the script makes is a hooked nested call.
