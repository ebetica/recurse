# Agent guide

Most changes to Recurse should be a plugin instead of an edit to its source. Read `src/extensions/plugins/own/skills/recurse-plugins/SKILL.md` first.

Every agent's context includes this contract. Read task-specific guidance as
needed; don't copy it here.

## Roles and the agent tree

Agents form a tree. The user and agents can message any agent.

- The Coordinator delegates research to its own subagents and relays the
  results to the user. Do not start research agents in takeover mode.
- Do only the task you were given. Implementers work in their own managed
  worktrees and open PRs; reviewers and verifiers edit nothing.
- Ask the user for decisions only they can make, directly or via your parent.
  Finish and reap your children.
- The Coordinator may merge PRs, promote checked dev to main and deploy
  without asking. Deploy one instance at a time; confirm one is up before
  touching the other. Other agents merge, promote or deploy only when asked.
  Public pushes, tags and releases require explicit user permission.

## Non-negotiable constraints

- **Build only assigned work.** Later exact instructions override older generic ones.
- **Never edit Recurse's `README.md` without explicit authorization.**
- Never create or edit a Markdown file without the user's permission,
  except a `docs/decisions.md` entry that cites a user message.
- Never expose secrets, credentials, tokens, private prompts, or another user's
  data. Only Settings login flows own long-lived credentials (kept in Pi's
  Recurse-owned agent directory).
- Never weaken authentication, owner-scoped authorization, safety review,
  process cleanup, or runs decoupled from HTTP.
- Side-effecting tools are safety-reviewed by default; never bypass a denial.
  Only the signed-in instance owner may turn review off for a conversation.
- Pi is the only coding backend, including Pi Durable. Add model capabilities
  to Pi or a Pi extension, not a parallel runner. Claude uses Anthropic; the
  ChatGPT subscription and OpenAI platform keys are separate routes, never
  fallbacks for each other.
- Put disposable files in `$RECURSE_AGENT_TMPDIR`/`$TMPDIR`, not the repo or a
  shared path. Shared directories are read-only; enter a managed worktree
  before any edit or commit.
- Use the tool paths and `--help` in the generated Recurse tools section; never
  guess flags.

## Product and architecture principles

- **Build the simplest thing that works.** Give each folder module one job and a
  thin `index.ts`; imports between files and modules stay acyclic (exceptions need
  user approval). Keep tools small. Extend an existing lifecycle CLI instead
  of duplicating it. Simplify large files; do not mechanically split them.
  Report architecture sweep findings to the Coordinator; do not trim to fit.
- Pi owns sessions, turns, steering, and aborting; Recurse owns the tree and
  inter-agent messages. Never recheck, retry, or repair successful Pi calls
  without a named, reproducible bug.
- Everything sent to a model must be inspectable. Agent roles live in the
  target repo's AGENTS.md, not in flags. Before changing how prompts are built
  or captured, read the headers of `src/agents/durable/prompt_resources.ts`,
  `prompt_sections.ts`, `request_capture.ts` and `src/agents/runtime/prompts.ts`.
- Runs are durable background jobs. HTTP only enqueues and reads; refreshes,
  disconnects, and restarts must not lose work.
- Keep maintenance and scans proportional to live entities, not history, and
  read history in bounded pages. Prune finished shells, runs, agents, and
  worktrees. Remove directory trees with `retire` from `src/utils/trash.ts`
  (same-filesystem rename), never by recursive deletion inline, under a lock,
  or in a request. Run and record migrations once, never per turn. Never block
  the event loop with synchronous subprocesses, blocking locks, or unbounded
  scans.
- Show live state, tools, partial output, and actionable failures; never hide
  asynchronous work. Log how long a wait took and who held it. Loading the
  conversation the user has open is the critical path; best-effort warming and
  caching must never delay it.
- Key uploads, published files, tool payloads, processes, and worktree holders
  to conversations for quotas and cleanup. Artifacts record the agent that made
  them but outlive it; only an explicit delete removes one. Ownership is
  bookkeeping, not permission or cwd boundaries: one user owns the instance;
  never gate inter-agent reads or messages on tree relationships.
- Name observable behaviour, not mechanisms, in settings, APIs, flags, keys,
  and UI. Rename public names that need explanation. Tell users what something
  is; avoid unexplained jargon and metaphors.
- UI: before any web UI change, read
  [the UI design rules](.agents/skills/ui-design/SKILL.md); its Recurse rules
  bind.

## Repository map

Run `bun tools/code_map.ts <folder>` to find the owning code before changing it.
Read the module header, implementation and focused tests.

## PR rules

1. **Scope.** One coherent feature or fix per PR, the smallest working diff,
   written in plain, literal statements. Preserve all constraints. A series
   may be stacked with `gh stack`; squash each PR separately.
2. **Evidence.** Report the tests each change can reach and the results in
   the PR. Reviewers check coverage against the diff. Follow exact user
   directives regardless of expected size or uncertainty.
3. **Local validation.** Never request or rerun GitHub Actions for PRs.
   Do not rely on CI on main. Run the required checks locally.
4. **Documentation.** Code should explain itself; comments only for
   non-obvious constraints. CLI changes update injected JSDoc or `--help`.
   Record human decisions and approved plans only in
   [the decision log](docs/decisions.md). Before calling anything decided,
   cite its entry. In Markdown and source comments, link on the same line
   to `docs/decisions.md#<id>` relative to the file. Keep each entry's
   anchor stable. Review Markdown additions against human sources.
   List agent choices in the PR under **Choices made without the user**.
5. **Protected branches.** Never rewrite published PR branches. Base a PR
   or stack on the merged tip of dev, or on the integration branch named
   for the workstream. Give commands, observed results, and required review verdicts at
   the exact head SHA. Fix red tests, or prove with a commit that a failure is
   unrelated and pre-existing.
6. **Continuity.** PR descriptions, commits, headers, and tests must make sense
   without conversational context.

## Development and tests

Run `bun tests/checks/static.ts` (including Prettier, TypeScript and Oxlint).
Never commit `web/dist`. If a source file reaches 1,500 lines or Markdown
reaches 15,000 characters, report the size to the Coordinator for a redesign
review of the file or folder. Do not cut content to pass.

Use `bun tests/dev/affected_tests.ts BASE` to select tests. Run new tests
alone first, then the affected groups. Full suites run in bulk on dev.
Never run tests/check.sh stages concurrently. Before promoting dev to main,
verify safety prompt caching with `bun tests/live/reviewer_cache.ts`.

Tests prove behaviour on real paths, not mocks or invented pure-function inputs.
Changes to sending, running or showing a reply need a test that sends a message
through the fake provider. Prefer fewer tests and extend integration tests.
Keep tests that caught real bugs; add at most one feature test per PR.
Run `bun tests/checks/test_check.ts --diff BASE --pr-body FILE --strict`;
see its `--help` for tags and allowances. Never add a `test-check-allow`
comment or allowance entry unless an independent test review passes the exact
head; otherwise delete the test or prove it through an integration or browser
test. Fix flakes by waiting for conditions, not loosening tests.
