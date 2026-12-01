# HTTP boundary

This folder is the server's only HTTP surface. Every route here parses a
request, authenticates it and calls an owner service; durable work runs in
those services, never in a request. Run `bun tools/code_map.ts src/web` for
the layout. Each route module's header states its own contract, and the
[backend tests](../../tests/backend/) prove it on real listeners.

## Why it is arranged this way

- **Composition without side effects.** [app.ts](app.ts) wires Config,
  instance services, routes and authentication but neither listens nor starts
  work, so tests and the server build the same app. [../server.ts](../server.ts)
  owns the listener, the middleware chain and startup/shutdown order. Until the
  runtime projection is ready, mutations, tree and view routes return 503 with
  retry guidance instead of waiting.
- **Authenticate before decoding.** [request_auth.ts](request_auth.ts) decides
  who is calling before any body is read, so refused callers cost almost
  nothing. Callers fall into four groups: operator sessions, loopback bundled
  tools, backend keys from connected instances, and service principals.
  [route_audience.ts](route_audience.ts) decides which group each route admits.
  Settings, provider sign-in, login, notifications, the sidebar tag and
  script routes, and the Explorer refuse every agent marker. Agents change
  their own state through bundled-tool routes or Settings tools instead.
  The bundled-tool marker is routing guidance, not isolation from same-user
  code.
- **One path per behaviour.** Sending a message has a single admission path
  ([deliver_message.ts](deliver_message.ts)) shared by the composer, remote
  sends and [API v1](api_v1/), so dedup, interruption and sender provenance
  cannot diverge. Relayed text is always agent input. Connected instances reuse
  the operator routes through [backend_proxy.ts](backend_proxy.ts) rather than
  a parallel API; see [../backends/README.md](../backends/README.md).
- **Opening a conversation is the critical path.** Focused reads never wait for
  Git, PR links, identity lookup or search backfill. Live updates stream over
  SSE ([conversation_events.ts](conversation_events.ts),
  [tree_events.ts](tree_events.ts)) with bounded buffering, admission caps and
  expiry, so slow or abandoned clients cannot hold server resources.
  [tree_delta.ts](tree_delta.ts) and [caching.ts](caching.ts) let polling
  clients revalidate with weak ETags instead of re-downloading.
- **Bounded work per request.** File access for the Explorer runs in one
  Worker ([explorer_io.ts](explorer_io.ts)) with paged listings, chunked
  previews and capped handles; message search reads bounded archive-index
  pages ([message_search.ts](message_search.ts)); relay queues are capped per
  label ([relay.ts](relay.ts)). No route scans history or walks a directory
  tree.
- **Failures are actionable.** Unavailable conversation models return 422 after
  authentication and never fall back to another provider; shutdown refusals
  return 503 with Retry-After. HTTP recognises both through shared contracts
  ([model validation](../agents/durable/model_selection/),
  [shutdown refusal](../agents/durable/stopping_error/)) without importing the
  Durable host.

## Contracts spanning several routes

- **Prompt reads** include safety reviewer data only for authenticated
  operators without an agent marker (including unmarked backend keys). A raw
  agent marker removes only that part; the backend proxy keeps the
  restriction without asserting caller identity.
- **Model choices.** Raw file-provider model selections on create, spawn and
  model change need operator authentication and refuse agent markers; agents
  reach those models only through a saved effort level. Spawn receipts keep
  server-owned model authorization that request bodies cannot grant.
- **Tree deltas.** A client opts in with `X-Recurse-Tree-Base: snapshot`, then
  sends the exact weak ETag it holds. It gets changed rows, deletions, order if
  changed, or an unchanged marker; a missing base or a larger patch returns the
  full array.
- **Tree streams.** Past the cap, clients get 429 with Retry-After and keep
  polling. Follower retries add jitter, and only the first end or failure per
  follower is logged, without credentials or response content.
- **Relay.** A status check precedes delivery only when readiness is unknown; a
  failed direct delivery rechecks once and retries with the same id. Sends to a
  known-offline link fail rather than queue, uncertain POST outcomes stay
  uncertain, and settled outcomes expire after five minutes.
- **Public resources.** The manifest and brand icons (including a custom icon
  and name) are public GET/HEAD; every other static file needs authentication.
  The manifest uses standalone display, not fullscreen. Default icon URLs carry
  a content hash; custom icons are `no-store`.
- HEAD drains the GET body but sends only headers.

## Startup and shutdown

Before listening, startup prepares storage and logging, cleans owned processes
and loads the runtime. Direct startup also probes loopback and the configured
address for an existing listener, so wildcard and 127.0.0.1 servers do not
shadow each other; this is a best-effort probe, not an atomic bind, and the
supervisor stops the old server before starting its replacement.

After listening, commit identity for the agents' Git clone resolves in the
background (including the legacy `recurse-agent` migration). With no configured identity or GitHub account it stays unset, and
`recurse.log` asks the operator to set `user.name`/`user.email` or a GitHub
token; Git refuses commits until then. HTTP drain and runtime shutdown run
together; maintenance is best-effort.

Responses carry the API version in `X-Recurse-API` and server time in
`Server-Timing`. `GET /api/version` also advertises the sleep check-in URL so
connected homes can store it before their first relay poll.

## Cookies on plain HTTP

Session cookies keep `HttpOnly` and `SameSite=lax` everywhere. [login.ts](login.ts)
drops `Secure` only for a direct browser on plain HTTP; any forwarding hint,
missing origin or the Tailscale Serve listener keeps it. Plain HTTP does not
encrypt passwords or sessions, so use HTTPS on untrusted networks. The
[authentication corpus](../../tests/backend/http_auth.test.ts) covers each case.

## Tailscale Serve login

`RECURSE_TAILSCALE_LOGIN` admits one configured login through the separate
`$CHAT_DATA_DIR/tailscale/serve.sock` listener. Start Serve with:

```sh
tailscale serve --bg unix:$CHAT_DATA_DIR/tailscale/serve.sock
```

The owner-only socket directory admits only the server UID and root
(`tailscaled`). Same-UID tools already have operator credentials and may claim
this login too. Keep the full pathname within the platform's Unix socket limit
(107 bytes on Linux). Only this listener trusts `Tailscale-User-Login`; TCP
authentication and open mode are unchanged. Do not use Tailscale Funnel: the
socket requires Serve's tailnet identity.
