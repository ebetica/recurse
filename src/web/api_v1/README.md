# HTTP API v1

API v1 is under development until the operator declares it stable. Its schema
and revision are published at `GET /api/v1/schema` and `GET /api/v1/version`.
The current schema snapshot makes changes visible in review; during development
it may be updated in the same PR as the contract change. Clients must ignore
unknown fields and treat unknown status values as `unknown`.

Discover the local server from `$CHAT_DATA_DIR/server.json`: `port` is the TCP
port and `token` is sent in the `x-loopback-token` header. Extra discovery
fields may be added. A web session or backend key can also call these routes.
Connected backends are available through `/api/backends/<label>/v1/...`; the
proxy requires cached remote API revision 3 or later for backend-key access.
Successful responses are JSON with
`cache-control: no-store`. Errors raised by v1 routes carry `detail` and `code`;
clients must also handle server-level errors, including non-JSON 5xx responses.

`GET /api/v1/agents` lists cached agents; `?root=<id>` restricts the result to
that agent and its descendants. `GET /api/v1/agents/<id>` includes live shells.
Since revision 5, both reads include `context: { tokens, window } | null`.
Tokens measure the last committed prompt usage, using the UI's occupancy
projection; the window is null when the usage model differs from the selected
model or its capacity is unknown. Since revision 7, optional `context.session`
matches the conversation's `/view` history identity; usage from another session
must not be reused after Clear. Usage is cached only from commits followed
by an open conversation, including while idle. Cold, reopened-but-unsampled,
and newly compacted conversations return null. Status never opens a store or
reads history, and reading the UI inspector does not warm this cache.
`GET /api/v1/agents/<id>/idle` reports whether the subtree has no running or
stopping agent, queued messages, or background shells. Monitor shells do not
make a subtree busy. Status is the agent's own state, not a descendant overlay.
`workdir` is the configured initial work directory, not the directory most
recently selected with chdir. Optional `tags`, `operator_message_at` and
`replied_at` fields support sidebar sections; absent fields mean an older remote. Since revision 9, optional `running_hooks` lists the hook files running for the agent now. Revision 10 adds `GET /api/v1/machine/hello` and the `GET /api/v1/machine/tunnel` WebSocket, which `./recurse serve` serves, not the server ([environments](../../environments/README.md)). Since revision 11, agent rows name the agent's [permission set](../../permissions/sets.ts), copied at creation, and whether its creator narrowed it. Revision 12 adds operator-only `GET`/`POST /api/v1/machines` and `DELETE /api/v1/machines/<label>` for the server's own environment list, and an optional environment label on agents that work on another environment. Revision 13 renames environments to [environments](../../environments/README.md) in these routes and the agent field; older peers' names are still read. Since revision 14, a failed `POST /api/v1/environments` (still 422) says in its code whether the environment was unreachable (retry later) or refused the token or secret, or neither ([configured.ts](../../environments/configured.ts)). Idle reads return 503 with retry guidance while
the tree is rebuilding, rather than declaring an incomplete tree idle.

`GET /api/v1/agents/<id>/messages` reads a bounded transcript page with
`limit` (1–50), `before` or `after` entry cursors, and `full=true` for
untruncated text and arguments. `before` excludes its cursor, while `after`
includes it. Use `prev` with `before` for older entries and `next` with `after`
for newer entries; one entry may contain multiple messages. `truncated` also
marks summarized tool arguments and output. Timestamps are epoch seconds or null.
`POST /api/v1/agents/<id>/messages` admits text through the same delivery path
as the web app, with optional `interrupt` and `client_message_id`. The optional
A local sender is identified by its per-agent token
([agent_token](../../auth/agent_token/agent_token.ts)); `x-recurse-agent` may only
repeat that agent. An unresolved sender
is rejected, not treated as the operator. A backend key's authenticated agent
marker instead identifies a relayed sender as `id@key-name` without a title. Backend keys cannot
claim a local sender with `x-recurse-agent`. The response acknowledges admission,
not completion. Retrying an admitted `client_message_id` does not repeat an
explicit interrupt; `interrupted` is false when that attempt stops no run.

Since revision 6, `POST /api/v1/agents/<id>/compact` requests compaction through
[the operator lifecycle](../compact.ts), retaining stored history. It returns
`{ id, action: "compact", queued }`; running conversations keep working while
the summary is prepared and applied at a boundary, as in the web app.

`POST /api/v1/agents/tags` changes tags on 1–500 agent ids with `set` (tag name
to expiry seconds or null) and `clear` (tag names). It returns `missing` ids.
Only operators and unmarked operator backend keys may call it; agent-marked
requests are refused. Pin, snooze and archive use the same validation and storage
as local sidebar actions.

Since revision 8, operator backend keys can read the working-folder
[Explorer routes](../README.md#working-folder-explorer). Agent-marked requests
remain refused. Homes require revision 8 before forwarding those reads.

Since revision 15, an [agent-tree API key](../../auth/api_keys.ts)
(`Authorization: Bearer recurse-api_…`) can call the version, schema and agent
routes above, and nothing else. It reaches only the top-level agent it was
minted for and that agent's subtree, checked on stored parent links on every
request; agents outside look missing (404 `agent not found`, or listed as missing for
tag changes). Its messages arrive as service input from `key.<name>`, are refused
(403) while the agent's safety review is off, and it cannot set operator tags.
A key whose agent was deleted, revived or moved under another agent gets 403.
The version route names the key's root for key callers. Error codes now
distinguish sign-in, permission, conflict and rate-limit failures; keys may
send 120 POSTs a minute.

Since revision 17, `POST /api/v1/agents` creates an agent through the same
admission as agents' `/spawn`, then waits about 20 seconds for the outcome:
201 with the agent's row, 422 with the reason, or 202 `{id, queued}`. An
optional 12-hex id makes retries return the same result. Operators and the
loopback token may call it; agent tokens and backend keys may not, because
agents create with `/spawn`, which attributes the creator. For a key, the parent
is required and in scope, and is checked again when the create runs, so a
parent moved out in between rejects it. The key's root agent is the creator:
the child's set is the root's set met with the request, effort is capped by
its `maxEffort`, and the environment must be one that set allows. Keys cannot
pick a model, working folder, tags, take-over or safety review, and the first
prompt arrives as service input from `key.<name>`. A key creates at most 20
agents a minute while its live subtree is under its `max_agents` (default 50);
both limits answer 429 with `retry-after`, and refused attempts count toward the
rate. Creates are admitted one at a time, so parallel requests cannot pass
either check together. A create whose key is revoked before it runs is
rejected. An existing id outside the key's agents gives a bare 409; a retry
after the agent was deleted gives 404, and a retry reports no narrowing.

## Source files

- [schema/](../../shared/api_v1_schema/) defines the shared JSON
  schemas, API version constants and TypeScript types without application imports.
- [Shared agent metadata](../../shared/agent_metadata/README.md) builds Agents for v1
  reads and sidebar snapshots through its public entry.
- `routes.ts` serves cached tree state and live shells using that builder.

## Rules for changes

Keep the served schema, revision and contract snapshot consistent. Test real
HTTP responses against the schema. Do not scan historical records to serve the
live agent tree.
