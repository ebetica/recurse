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
  A local agent's tools present that agent's own token
  ([agent_token.ts](../auth/agent_token/agent_token.ts)), so the server knows which agent
  is calling without trusting the `x-recurse-agent` header, which may only
  repeat it. The operator's `server.json` token stays for the operator's own
  CLI and never speaks for an agent.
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
- **Worktree spawns.** [Permission checks](permission_checks.ts) pin the checked
  environment before queuing. A later directory change by the parent or sibling
  creator cannot move a checkout to a different machine.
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
drops `Secure` only for a direct browser on plain HTTP; any forwarding hint or a
missing origin keeps it. Plain HTTP does not encrypt passwords or sessions, so
use HTTPS on untrusted networks. The
[authentication corpus](../../tests/backend/http_auth.test.ts) covers each case.

## Reverse proxies

Forwarding headers (client address, scheme and host) count only on connections
from a trusted proxy: 127.0.0.1 by default, or the address ranges listed in
RECURSE_TRUSTED_PROXIES, such as `127.0.0.1/32,10.0.0.0/8,fd00::/8`. An IPv4
address seen in IPv6-mapped form counts as that IPv4 address. Startup refuses
an invalid entry or a /0 entry, which trusts every address. Any other peer's
forwarding headers are ignored and the connecting address is the client, which
local tokens depend on. Cross-site checks compare the browser origin with a
trusted proxy's forwarded host when it sends one, so a proxy that rewrites the
host must forward it. [trusted_proxies.ts](../trusted_proxies.ts) parses and
matches the list.

## Sign-in through a proxy

A sign-in proxy such as oauth2-proxy can tell Recurse who the user is in a
header. Set RECURSE_PROXY_USER_HEADER to that header,
RECURSE_OPERATOR_LOGINS to the comma list of identities that are the
operator (emails compare case-insensitively), and RECURSE_TRUSTED_PROXIES to
the proxy's address. Optionally set RECURSE_PROXY_SECRET_FILE: the header
then counts only when the proxy also sends `Recurse-Proxy-Secret` with that
file's contents. Startup refuses an empty operator list, a header without
RECURSE_TRUSTED_PROXIES, and credential or forwarding header names.

```sh
RECURSE_TRUSTED_PROXIES=127.0.0.1/32
RECURSE_PROXY_USER_HEADER=X-Auth-Request-Email
RECURSE_OPERATOR_LOGINS=alice@example.com
```

```nginx
location / {
  auth_request /oauth2/auth;
  auth_request_set $email $upstream_http_x_auth_request_email;
  proxy_set_header X-Auth-Request-Email $email;  # overwrites any client copy
  proxy_set_header Host $host;
  proxy_pass http://127.0.0.1:8000;
}
```

The proxy must overwrite or strip client copies of the header. The header from
any other address, with a wrong secret or repeated, gets 401. An identity not
on the list gets 403 unless the request also has a password sign-in, which
stays available as a fallback. With a proxy set, having no password does not
admit everyone. Recurse sets no cookie for proxy identities, so signing out
of the proxy ends access.

Trusting `127.0.0.1` lets any process on the machine, agents included, claim
any identity. On shared hosts and Kubernetes use the verified-token mode
below, or at least the shared secret.

### Verified-token mode (recommended on shared hosts and Kubernetes)

Proxies that sign a JWT for each request can be checked instead of trusted.
Set RECURSE_PROXY_JWT_HEADER to the header carrying the token,
RECURSE_PROXY_JWKS_URL to the identity provider's public keys (https; plain
http only for loopback hosts), RECURSE_PROXY_JWT_ISSUER and
RECURSE_PROXY_JWT_AUDIENCE, plus RECURSE_OPERATOR_LOGINS. Optional:
RECURSE_PROXY_JWT_CLAIM (the claim naming the user, email by default) and
RECURSE_PROXY_JWT_ALGORITHMS (RS256 and ES256 by default). The signature is the
trust, so RECURSE_TRUSTED_PROXIES is not needed and no local process can
forge an identity. Only one of the two header modes may be set.

- **Cloudflare Access:** header `Cf-Access-Jwt-Assertion`, keys
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, issuer
  `https://<team>.cloudflareaccess.com`, audience the application's AUD tag.
- **Google IAP:** header `X-Goog-IAP-JWT-Assertion`, keys
  `https://www.gstatic.com/iap/verify/public_key-jwk`, issuer
  `https://cloud.google.com/iap`, audience
  `/projects/N/global/backendServices/ID`, algorithms `ES256`.
- **Envoy Gateway / Okta:** header `X-ID-Token`, keys
  `https://<okta>/oauth2/<as>/v1/keys`, issuer `https://<okta>/oauth2/<as>`,
  audience a client id used only by this Recurse instance.

Tokens must be unexpired (60 s clock skew allowed) and carry the configured
issuer and audience. Keys come only from the configured URL, never from the
token. The keys load in the background at startup and refresh as the
provider's cache lifetime says (5 minutes to 24 hours). A token signed by an
unknown key triggers at most one refetch every 30 seconds. Until keys load,
or when they could not be refreshed for 24 hours, tokens get 503 while
password sign-in keeps working.
[proxy_identity.ts](proxy_identity.ts) checks the identity,
[proxy_jwt.ts](../auth/proxy_jwt.ts) verifies tokens and
[proxy_sign_in.ts](../proxy_sign_in.ts) parses the settings.

## Share-link guests

A [share link](../auth/share_links.ts) gives a visitor a `recurse_guest`
cookie, a fifth kind of caller next to the four above. A guest is never the
operator and counts as agent-marked, so every operator-only route refuses it.
[request_auth.ts](request_auth.ts) reads the guest cookie last, only where the
request would otherwise be refused: machine credentials and the operator (a
valid session, a proxy operator, or open mode) always win, and
`Authorization`, `x-loopback-token` or `x-recurse-agent` next to a guest
cookie is refused. [guest_routes.ts](guest_routes.ts) lists what a guest may
call: reads of the link's subtree. Every other route, including routes added
later, answers 403 `guest_refused` before its handler runs, and an agent
outside the subtree, named in the path or the agent query, answers the same
404 as a missing one. Handlers never decide a guest's reach themselves; the
few that refuse agent-marked callers (Explorer, local images) let guests
through only because the table already checked the agent. The tree is
filtered to the subtree, with its root shown as top level, and never answered
as a delta, because the delta history is shared by every reader. Guest
streams recheck the link before each frame, end within a minute or at the
link's expiry, have their own cap, follow no remotes and never mark an agent
viewed. Both guest pages and streams withhold provider error details because
the provider can echo private request content. An invalid, revoked or expired guest
cookie gets 401 `guest_link_invalid` and is cleared; the shell then shows
"This link has expired or was revoked." instead of the password form. A
signed-in proxy identity that is not the operator becomes the
guest's name; otherwise the name is "anonymous" plus an animal.

`GET /shared/<id>` ([share_links.ts](share_links.ts)) returns the same page for
every id. Its script removes the secret from the address bar and POSTs it as
JSON to `/shared/<id>/session`, which refuses cross-site and header-less
requests, is throttled per
client like password sign-in, and answers an unknown id and a wrong secret
alike. The operator gets no guest cookie there, only the address to open. That
address is always under the link's root agent; a link whose query names an
Artifact (`?artifact=…&page=…&section=…`, as the Artifact pane's Copy link
makes) opens that Artifact-only view, and any other query is ignored. In
open mode everyone is the operator, so a link is only a deep link.
