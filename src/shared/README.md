# Shared browser and server code

The browser app ([web/](../../web/README.md)) and the server (the rest of
`src/`) run in different places, so they share code only through this folder.
Everything here runs in both: pure functions, constants, wire types and
schemas that both sides read.

The rule, enforced by
[shared_boundary_check.ts](../../tests/checks/shared_boundary_check.ts) in
`bun tests/checks/static.ts`:

- `web/` imports from `src/` only through `src/shared/`.
- `src/shared/` imports nothing else from `src/`, nothing from `web/`, and no
  server-only module (Node and Bun built-ins, the Pi packages).
- `src/`, `tools/` and `scripts/` never import `web/`.

Type-only imports count. Tests may import both sides.

Add code here only when both sides use it. When a server module holds a piece
the browser needs, move just that piece here and import it from the server
module. Group files by what they are (markdown, artifacts, the sidebar script
contract), not into a catch-all folder.
