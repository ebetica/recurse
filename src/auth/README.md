# Authentication

[Settings OAuth](oauth.ts) owns Recurse's provider sign-ins. [Codex CLI access](codex_cli.ts)
is read only so the CLI remains the sole owner of its rotating refresh token. A
saved OpenAI choice, including signing out in Settings, disables the CLI fallback.
Older releases copied the CLI sign-in into Settings; a startup step run once
([`removeCodexCliImport`](codex.ts)) deletes a copy only while its refresh
token still matches the CLI's, so the live CLI sign-in takes over again.
The reader checks that choice again after reading CLI auth. It uses the same
[credential schema](provider_store.ts) as the Settings writer, so an invalid
Settings file cannot opt into CLI access. Gemini's Settings key uses a separate
[credential slot](provider_store.ts) to keep its sign-in independent of custom
endpoints. Its [Pi transport](../agents/durable/models.ts) keeps the Settings key
out of MCP and the trusted safety reviewer catalog, and removes exact key echoes
from provider streams and errors before Pi can report or store them.

Each local agent's Recurse tools authenticate with a [per-agent token](agent_token/agent_token.ts)
instead of the instance-wide `server.json` token, so the server attributes their
requests by credential rather than by the `x-recurse-agent` header, which may
only repeat the token's agent. The durable host writes the token to
`conversations/<id>/.recurse/server.json` (0600) before the agent's first
process starts, and the tools find it from the data folder and their agent
id, as they find `server.json`. It is never put in the
environment or the prompt. That file is the only record: a token is valid
only while its file holds it and the agent exists, so reaping (which deletes
the file) revokes it. The token embeds its agent id, so checking one costs one
file read. Its fixed `rat_` prefix lets display redaction recognise it, and
tool results are masked by exact value before they are stored or sent to the
model. Streamed (partial) shell output is masked the same way before it is reported.

The token attributes calls; it does not isolate agents from each other. Token
files, like `server.json`, are readable by any process of the same Unix user,
so one agent's process could read another agent's token. Isolation between
agents comes from running them on separate machines. A tool run with
its agent id cleared from the environment falls back to the operator's `server.json` token,
as before, and its calls are then unattributed operator calls.

[Agent-tree API keys](api_keys.ts) let an external router (a chat bot, a
registry) read and message one top-level agent and its subagents through API
v1. They use their own prefix and file (`api-keys.json`, digests only), so an
older server or a damaged scope can never read one as an operator backend key,
and the [request auth](../web/request_auth.ts) allowlists their routes before
any handler runs. A key is never the operator: it carries no agent identity,
counts as agent-marked, and its messages use the service origin, which the
safety reviewer does not treat as the operator asking. Minting
([Settings routes](../web/api_keys.ts)) requires the agent's permission set to
limit messages to family or tree and allow no remote subagents, so agents the
key drives inherit that reach; the key goes inert while that set is wider. The key is bound to the agent's creation time:
deleting the agent makes the key inert, and a revived agent or another agent
given the same id is a new record that the key does not reach. Each key row
also stores `max_agents` (1–1000, default 50), the live subtree size at which
its creates stop. Operators manage keys in Settings → Remotes or with
[`./recurse api-key`](api_keys_cli.ts); both show the secret only in the
create reply. Operator command-line tools share one
[sign-in](operator_cli.ts) that keeps the session cookie in memory and reads
the password from a private file or the terminal.

[Share links](share_links.ts) let a visitor without the password into one
agent's subtree (any agent may be the root). The link is
`/shared/<id>#<secret>`: the secret sits in the URL fragment, so it reaches no
access log or `Referer`, and the file (`share-links.json`, 0600) holds only its
digest, stored with the same [private file](private_json.ts) as API keys.
Exchanging the secret sets a `recurse_guest` cookie signed with that file's own
key, so it can never verify as the operator's `chat_auth` cookie or
the reverse. A link is bound to its root's creation time and expires (7 days
by default), and the file is re-read on every request, so revoking or expiring
a link refuses its guests at once. Links that let visitors message need a
guest-safe permission set and safety review on, because visitors' reads of the
host are not safety reviewed. Operators manage links with
[`./recurse share-link`](share_links_cli.ts) or the
[Settings routes](../web/share_links.ts), and the Artifact pane's Copy link mints a
read-only link to the Artifact's agent.
