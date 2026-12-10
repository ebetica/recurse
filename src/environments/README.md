# Environments: `./recurse serve` and its tunnel

An **environment** is a computer that runs agents' file tools and commands for one
or more Recurse servers. This folder holds both ends of the connection:

- [`serve/`](serve/cli.ts) is the `./recurse serve` process that runs on the
  environment;
- [`client.ts`](client.ts) is the server's end, which dials it;
- [`configured.ts`](configured.ts) is the server's list of environments.

Environment variables are unrelated; the `env_vars` tool sets those.

## Adding and placing environments

The server keeps its environments in `machines.json`, which never leaves the
server ([configured.ts](configured.ts) owns it; its add and remove say what each
step checks). Operators manage the list through the
[operator-only routes](../web/environments.ts); agents use the safety-reviewed
`recurse_settings` tool. A script on the server uses
[`./recurse environment`](manage_cli.ts), which
signs in with the operator password ([shared sign-in](../auth/operator_cli.ts)) and calls those routes. A scripted run has
three steps: start `./recurse serve` on the other computer with a token the
script chose, add it here (waiting while it is not listening yet), then place
agents on it with `subagent.ts create`; reap them before removing it.

Each agent has a current environment on its record (absent: the local one). A
child starts where its creator works unless its creator names an environment.
With more than one environment, tools can name one and the copy tool moves files
between them ([core/environments](../extensions/core/environments/tools.ts));
with one, tools and prompt are unchanged. Calls in another environment always
get safety review. A command started on a remote environment keeps running there
after chdir; its output streams back into its log on the server, so a server
restart loses the rest of it. A chdir to another environment is refused while
any other tool call of the agent is running, and calls made during such a chdir
are refused, so every call runs in the environment it was reviewed for
([permitted_tools](../agents/durable/host/permitted_tools.ts)).

## Why the server dials

The server dials the environment, as it dials remotes, so a server behind NAT
can still use environments. An environment needs only a reachable port, and
exposes just a hello route with its versions and the tunnel WebSocket
([serve/environment.ts](serve/environment.ts)). The client refuses an
environment with another API major, an older revision or another pi-env
protocol with "update <label>" ([protocol.ts](protocol.ts)).

## Credentials and trust

A new server pairs with the **environment token** (`rmt_…`), used like a
password; `serve` keeps only its digest ([credentials.ts](serve/credentials.ts)
and serve's help). At that first tunnel the server also sends its id and a
random **server secret**; from then on only that secret opens tunnels for that
id. The server sends the token only until its first tunnel opens and never
stores it. Replacing the token doesn't disturb servers already added;
forgetting a server revokes it. Wrong credentials are held and rate-limited
without ever delaying a paired server's correct secret.

The secret keeps one server off another's commands and folders. It is
bookkeeping, not a security boundary: every server in an environment shares its
OS user, so their agents can read each other's folders (including per-agent
tokens and the certificate key) and signal each other's processes. Servers that
don't trust each other need separate `serve` processes run as separate OS
users.

By default `serve` makes a self-signed certificate and prints its address with
the fingerprint to pin. [`ws_client.ts`](ws_client.ts) checks the pin before it
writes any byte, so the token never reaches a wrong peer; a real certificate,
or plain HTTP behind the user's own TLS proxy, also works.

A refused token, secret or certificate while pairing fails the add. Once
paired, the client keeps redialing after a refusal and shows the reason, with
how to fix a refused secret ([client.ts](client.ts)).

## Frames and resume

One WebSocket per (server, environment) carries numbered binary frames
([`protocol.ts`](protocol.ts) has the format and limits). Each down channel
joins one agent's pi-env connection to that agent's daemon in the environment;
up channels carry the agents' own HTTP calls back to the server.

Each end keeps every frame until the other acknowledges it. After a redial the
client presents its session id and the last frame it received, and each end
resends what the other missed, so a short drop delays requests and command
output but loses nothing. If the environment has no state for that session (the
server or `serve` restarted), the welcome says so: the client fails what was in
flight as lost and the next request attaches again. An end whose unacknowledged
frames pass the resend limit while the tunnel is down drops that server's
channels the same way; commands keep running.

## Daemons belong to `serve`

pi-env's daemon kills every command it started when its stdin ends or it hears
nothing for 30 s. So each daemon's stdin is a pipe from `serve`, never the
network, and `serve` pings it ([`serve/daemon.ts`](serve/daemon.ts)). There is
one daemon per (server, agent), started in the agent's folder.

A new channel for the agent re-attaches to the same daemon, with request ids
that `serve` assigns, so a restarted server's ids never collide with old ones.
Commands an earlier attachment still runs are killed then: no client can reach
or cancel them any more, and the server already reported them lost. Closing a
connection cancels its pending requests, then detaches. A server restart only
detaches, so commands outlive it until the agent's next attachment; stopping a
connection, or forgetting the server, stops the daemon and its commands. The
server can list each command `serve` recorded with its exit code.

**The 24-hour stop.** An environment can't tell a dead server from a
disconnected one. A minute sweep stops a server's daemons once its tunnel has
been gone for 24 h, and stops the daemons of servers `serve forget` retired.

## Agents' calls back to the server

When a channel opens with a per-agent token, `serve` writes
`.recurse/server.json` (0600) in the agent's folder with a loopback port and
that token, in the shape of the server's own discovery file. The loopback
listener finds the server by the token and forwards the call up that server's
tunnel, naming the calling agent itself. `serve` treats the token as opaque.
While the tunnel is down it answers 503 at once ([session.ts](serve/session.ts)
has the limits).

The server gives each agent's token when its connection opens
([registry.ts](../agents/durable/host/registry.ts)) and answers a forwarded call
as a loopback call authenticated only by that token ([app.ts](../web/app.ts));
the operator's token is refused and no agent header from the environment is
trusted. The token never enters the environment or prompt, and tool output
masks it. Recurse tools find the file only in the agent's folder, named by an
environment variable the server sets from the welcome, so a file planted in a
repository can't redirect them. Agents in one environment share its OS user,
so any of them can read another's token file.

## Hooks and MCP servers

An agent's hooks (its own and global ones) and its MCP stdio servers run on its
current environment. The welcome names the environment's Bun and install
folder; the server sends a hook file's text there, and both add the
environment's own PATH and HOME. A hook file's relative imports don't resolve
there.

## The default environment

The start command's default-environment option ([local.ts](../local.ts))
makes a configured environment home: top-level agents start there, and commands
there get home's data folder as their data folder. An unknown label stops the server from
starting. On every remote environment an agent's scratch is in its own folder
there, so reap removes it. Durable storage, the tree,
config and sign-ins, the search index and logs stay on the server's private
disk, and hook files stay on the server: they run on the agent's environment as
text, and files in home's `hooks/` are never loaded.

Memories, transcript copies, upload bytes and Artifacts live on home. The server reaches them, and an agent's files on any other environment,
through that environment's connection, never its own disk. While it is not
connected these features say so or answer 503 instead of using the server's
copy:

- the memory index in prompts and the transcript and cleared-history copies
  ([home.ts](../agents/durable/host/home.ts));
- the Explorer for an agent in another environment
  ([explorer_remote.ts](../web/explorer_remote.ts));
- upload bytes ([attachments](../agents/runtime/attachments/README.md));
- the Changes pane, run on the agent's environment
  ([workdir_git_remote.ts](../workdir_git_remote.ts));
- Artifact repositories
  ([Artifacts](../artifacts/README.md#on-a-remote-default-environment)).

## Worktrees

Worktrees are made on the agent's own environment, in this server's data
folder there (`servers/<id>/data/worktrees`), which commands there are given
as their worktree root ([registry.ts](../agents/durable/host/registry.ts));
an agent's own overrides can't redirect it. Off home the data folder is still a
placeholder, so memories there fail rather than look empty. A child with a
worktree is accepted only when the child is placed on the environment that sent the
request, named by the tunnel that carried it, never by the request
([permission_checks.ts](../web/permission_checks.ts)); only a child on the
server holds a worktree on the server's disk. Worktrees aren't shared between
environments. After each reap and when an environment connects, the server
sends every connected environment its membership, and the worktree tool there
retires checkouts no live agent holds through that folder's trash
([session.ts](serve/session.ts)); the reply changes nothing on the server. An
environment running an older install keeps refusing worktrees.

## Cleanup

- **Reap** asks each environment to stop the agent's commands, drop its token
  and retire its folder into `servers/<server>/.trash`, which the minute sweep
  drains in bounded batches. The server revokes the token itself.
- **Each tunnel open** the server sends its live agent ids (once its agent list
  is complete), and the environment reaps that server's other agent folders, so
  an environment that missed a reap catches up. Until then (or until the 24 h
  stop), a deleted agent's commands on an unreachable environment keep running;
  nothing can stop them sooner.
- **After a server restart**, a shell record naming an environment is stopped
  there (TERM, then KILL) by the environment when the agent next opens, never by
  a local signal, and only if that group is one of this server's own running
  commands. While the environment is not connected the record is kept for the
  next open. Remote calls' launch ids are never swept locally.

## Data folder

By default `~/.recurse-environment` (serve's help;
[store.ts](serve/store.ts)):

| Path                               | What                                                      |
| ---------------------------------- | --------------------------------------------------------- |
| `token.scrypt`                     | the token's scrypt digest                                 |
| `tls/cert.pem`, `tls/key.pem`      | the self-signed certificate (0600)                        |
| `servers/<id>/secret.sha256`       | the server secret's digest                                |
| `servers/<id>/contact.json`        | the last connect or disconnect                            |
| `servers/<id>/commands.json`       | that server's commands and exit codes                     |
| `servers/<id>/agents/<agent>/`     | the agent's folder; its daemon's working directory        |
| `servers/<id>/agents/<agent>/tmp/` | the agent's scratch                                       |
| `servers/<id>/data/`               | the server's data folder: worktrees, and memories on home |
| `.trash/`                          | retired folders, drained by the minute sweep              |

`serve status` lists servers with their last contact and size; `serve forget`
retires a server's folder through the trash.
