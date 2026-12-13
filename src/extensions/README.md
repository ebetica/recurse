# Extensions

Extensions add tools and request changes to Pi Durable. The Durable host imports
them from source ([src/agents/durable/host/runtime.ts](../agents/durable/host/runtime.ts));
they have no package installs of their own and use the root `node_modules/`.
Tests mirror this layout in `tests/extensions/`, and `tests/check.sh ts` runs them.

`core/` holds what every conversation needs; `extra/` holds the rest.

| Directory                                                 | What it does                                                                                                       |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [core/safety/](core/safety/README.md)                     | Reviews every side-effecting tool call with a reviewer model before it runs                                        |
| [core/shells/](core/shells/README.md)                     | The `bash` and `wait` tools: detached shells, background commands and monitors                                     |
| [core/context/](core/context/context.ts)                  | Context limits, compaction ([durable-compaction.ts](core/context/durable-compaction.ts)) and bounded search output |
| [core/environments/](core/environments/index.ts)          | With more than one environment: an environment argument on tools, chdir between environments and copy              |
| [core/environment/](core/environment/managed_tools.ts)    | Persistent cwd/env, operator file publication and Artifacts (env, chdir, publish, artifact)                        |
| [extra/fff/](extra/fff/fff.ts)                            | Fast file search (`grep`, `find`) in one shared child process                                                      |
| [extra/mcp/](extra/mcp/mcp.ts)                            | MCP servers configured in Settings; agents call them from code-mode scripts                                        |
| [extra/rtk/](extra/rtk/rtk.ts)                            | Rewrites an approved shell command through RTK to shorten its output                                               |
| [extra/model-clock/](extra/model-clock/model-clock.ts)    | Adds the current time to model-bound copies of messages                                                            |
| [extra/codex/](extra/codex/codex.ts)                      | Request clean-up and server compaction ([compaction.ts](extra/codex/compaction.ts)) for ChatGPT (Codex) models     |
| [extra/cache-warm/](extra/cache-warm/README.md)           | Keeps the latest main-model prompt cached only while conversations or their descendants work                       |
| [extra/usage-limits/](extra/usage-limits/usage-limits.ts) | Records the Claude and ChatGPT subscription usage limits that model responses report, for Settings                 |

The native [recurse_settings tool](core/settings/settings.ts) and
[artifact tool](core/environment/artifact.ts) send their descriptions and full
schemas on every model route. They remain callable from codemode with the same
arguments and safety review. MCP discovery and deferred tools are unchanged.
Agents read the bundled [recurse-settings skill](../../skills/recurse-settings/SKILL.md)
before using settings. The skill is available regardless of cwd; only its name,
description and location are injected. Skill reads and calls remain in the
transcript and captured provider requests. `add_remote` and `list_remotes` call
the same in-process connection operations as the Settings routes; the native
tool has no HTTP or credential access. Remote sign-in remains operator-only.

The settings tool changes the app's name with `set_name`/`reset_name` and its
PNG/SVG icon with `set_icon`/`reset_icon`, only when the operator asks. Icon
paths resolve against the tool cwd and are limited to 1 MiB. Reload applies
these instance settings.

The settings tool also offers `share_link` with local `conversations` ids. It
resolves children to their root trees, deduplicates roots, and returns a
`#trees=cid,cid` fragment to append to this instance's public URL. The link
includes whole trees and requires existing sign-in; it does not create public
access or change authentication.

## File search

Find and grep share one host-owned child process and bounded native pools.
Each conversation opens its cwd index lazily. Indexes have no filesystem watcher,
content-index build, or mmap warmup: file churn does no work between searches.
Fresh greps request a background refresh when the index is at least five
minutes old. Filename searches (find, Explorer, mentions) never refresh:
FFF 0.11.0 rereads every text file to classify it on each scan, even with
content indexing off, so their index refreshes only when a grep refreshes it
or 30 idle minutes release it. Searches and pagination use the available snapshot without
waiting for that refresh. Initial scans and refreshes share one native scan slot
across conversations, including scans that exceed the initial wait timeout.
Cwd changes replace the main index, 30 minutes without searches releases all
of a conversation's indexes, and conversation shutdown closes its connection.
The shared child retains at most eight idle conversations' index bundles,
evicting the least recently used; in-flight searches pin their bundles until
they finish. Evicted tools reopen lazily with the same cwd and flags. Each
bundle contains at most one cwd index and three external-root indexes. This
bounds idle cache count, not the size of an individual tree or active searches.
Git ignores and the native finder's standard exclusions constrain each scan.
External roots covering the filesystem root, home directory, or Recurse data
directory are refused before creating an auxiliary index, including symlink
aliases. Data subdirectories remain searchable; refusals name a narrower path.
Closing a finder does not interrupt an initial native traversal already in
progress, so these guards prevent broad scans rather than cancelling them.
Callers can override refresh and idle intervals through
[FffFlags](extra/fff/fff_tools.ts); defaults remain unchanged. All memory mapping
stays disabled, and grep skips files of 256 KiB or more. A native crash rejects
pending searches with “File search crashed; retry”; the next request starts a
new child and rebuilds indexes lazily. FFF sizes its native thread pools from
the CPUs a process may use, so on Linux the child limits itself to
[at most four CPUs](extra/fff/child_bounds.ts), fewer when the
[container quota](extra/fff/usable_cpus.ts) is tighter, before the library loads; it runs at
`nice 10` and, where `ionice` exists, the lowest best-effort I/O priority. It
logs `file_search_usage` (CPU time, RSS, threads, bytes read, indexed files,
scan time) at start and at most once a minute while it uses CPU. The child runs as a pi-env process on
the environment's daemon and speaks JSON lines on stdin and
stdout; host shutdown drains searches, closes its stdin and then stops it. The
daemon kills its process group if the server goes away.

The [native-tool adapter](extra/fff/pi_tool_adapter.ts) shortens search help;
pi-fff's parameter validators and search execution stay unchanged. Explorer
borrows the same conversation-owned connection and calls `find` with its
current cwd and a 50-result limit. The package patch includes structured paths
in find metadata, avoiding parsing formatted tool text. The HTTP boundary
admits the root and returns the filename page unchanged; the browser highlights
its matched characters. File-opening checks do not filter filename results.
No separate index, cache, timeout or idle policy is added for Explorer. A caller
without an existing conversation connection opens and closes a normal bundle.

## On-demand MCP tools

Each server in Settings > Agents > MCP servers accepts `"loadToolsOnDemand": true`. The default
is `false`, listing tool names in the codemode section once that server connects.
With `true`, the server's tool descriptions and schemas stay out of inline
codemode sections even after connection. Scripts look them up and call them as before. Both modes keep
`callers: ["tools"]`: MCP tools are never offered directly to the model. Saving
this option applies on the next turn, like other server settings.

Signed-in ChatGPT (Codex) models always use server compaction, saving an encrypted
server item instead of generating a readable summary.
The thread shows “Conversation compacted on the server.”; earlier messages remain
visible. Request capture exposes the encrypted item as a block. If the item is
unavailable after a model/account change or a rejection, the next request
replaces it with a notice naming the full transcript, so a switch costs no model
call. Forks
inherit items and history; the same matching and fallback rules apply. Promotion
remaps retained-history boundaries and sends the notice in the new session. A failed
server compaction uses the normal readable-summary path. Rejections fail the
current turn without retrying it. Other providers use readable summaries.

For GPT-6.2 and later on ChatGPT (Codex), the main request, cache-warming
replay, and safety reviewer send their system prompt as a developer message
in `input` instead of top-level `instructions`, which is billed uncached.
On main requests, leading encrypted compaction items stay ahead of that message
so the server does not drop it. Server compaction uses the same placement when
its selected history contains the initial system message. Earlier Codex models
and the OpenAI API-key route keep their existing wire format.

## Subscription usage limits

[usage-limits.ts](extra/usage-limits/usage-limits.ts) wraps the Durable host's
shared models. Claude responses report 5-hour and weekly usage in
`anthropic-ratelimit-unified-*` headers; ChatGPT responses report them in
`x-codex-primary-*`/`x-codex-secondary-*` headers (SSE) or `codex.rate_limits`
events (WebSocket). The latest values per login are kept in `usage-limits.json`
in Pi's agent directory and shown in Settings' Claude and OpenAI sections. No
request is ever made just to read usage, and a login change drops its values.

## Rules for changes

- Add model capabilities as an extension here, not as a parallel runner or a
  Pi patch; Bun patches in `scripts/patches/` are a last resort.
- Request transforms change only model-bound copies, never the stored
  transcript. Extensions keep their own state in Durable documents and entries
  (for example denied reviews and compaction memos).
- Safety review runs before any side effect; shell rewriting (RTK) runs only
  after the original command is approved, and failures keep the reviewed
  command. Git commits retain their original output because RTK summaries drop
  commit-hook checks and diagnostics.
- RTK readiness is read asynchronously once per process and awaited before
  rewriting commands; the launcher owns the status file.
- Keep native and slow work (search, SQL) off the server's event loop.
- Extra extensions receive host values through creation options rather than
  importing host modules. The [import check](../../tests/checks/extension_import_check.ts)
  covers only `extra/`, with exact file-and-import exceptions for the Codex
  compaction, file-search and MCP adapters.
- Oxlint prohibits reading `process.env` in extensions except in the host-owned
  file-search worker, whose standalone callers inherit the host environment.
  Conversation tools still use the environment supplied by their host.
