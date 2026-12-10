# The browser's API to its server

The browser and a server can run different releases: a tab stays open across a
deploy, and the home browser calls connected remotes running their own release.
So every route the browser calls is listed once here, with its query, request
body and reply, and the list is a versioned contract that must not break.

## Files

- [routes.ts](routes.ts): the list, keyed by method and path. Types only, so
  nothing here reaches the browser bundle.
- [call.ts](call.ts): types derived from a route key, and the function that
  turns a key and its arguments into a request.
- [contract.json](contract.json): the list as JSON shapes, saved for review.
- [revisions/](revisions/): the contract as it was at each recorded breaking
  change. Old files never change.

## How each side uses it

The server registers each listed route through the router's typed method
([router.ts](../../web/router/router.ts)), so its handler must return the
listed reply, and reads request fields by their listed names
([body.ts](../../web/request/body.ts)). Request checks stay hand-written;
nothing is checked at run time. The browser calls listed routes through the
typed helper in [web/api.ts](../../../web/api.ts), also offered by each
connected remote ([backend.ts](../../../web/backends/backend.ts)), and reads
the listed reply. A renamed field, path or parameter on either side fails
`bun run typecheck` or `bun run typecheck:backend`.

## Checks

- [browser_api.test.ts](../../../tests/backend/browser_api.test.ts) fails when
  the list and the saved contract differ, when either breaks compatibility
  (below), or when the routes the server registers through the list and the
  list differ.
- [browser_api_paths_check.ts](../../../tests/checks/browser_api_paths_check.ts)
  counts other `/api/` path strings in `web/`. A file's count can only go down.

## Changing the contract

An **additive** change keeps every older browser and server working: a new
route, a new optional request field, a new reply field, a reply field that is
now always sent, or a request field that accepts more values. Edit
`routes.ts`, then save the contract with
[browser_api_contract.ts](../../../tests/checks/browser_api_contract.ts).

A **breaking** change is anything else: a removed or renamed route or field, a
field whose type changes, a new required request field, or a reply field that
may now be absent, including an optional one the server stops sending. The
tool refuses to save it as additive and names each break. Make the change in
two steps instead:

1. Add the new route or field next to the old one, move the browser to it,
   and keep serving the old one. That is additive. Ship it.
2. Once every browser and remote in use runs the release from step 1, remove
   the old shape and save it as a new revision with the same tool. The PR
   names the release from step 1 that every caller needs. The test can't tell
   how long ago step 1 shipped, so the new file in revisions/ is what review
   checks.

`/api/v1` and its revisions are a separate, public contract and don't change
here.
