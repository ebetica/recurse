// `./recurse api-key add|list|revoke`: manage agent-tree API keys
// (api_keys.ts) from a script, signed in as the operator (operator_cli.ts).
// Only `add` prints the secret, once, in its JSON line.
import {
  Failure,
  main,
  parseArgs,
  request,
  serverUrl,
  signIn,
  SIGN_IN_FLAGS,
  SIGN_IN_USAGE,
} from "./operator_cli";

const USAGE = `usage: recurse api-key add NAME --agent ID [--max-agents N]
       recurse api-key list
       recurse api-key revoke ID

Create, list or revoke API keys. Anyone with a key can read and message its
agent and that agent's subagents and create subagents under it. Prints one
JSON line and exits 0, or prints the server's message and exits 1. Only add
prints the key; store it then, it is never shown again.

  --agent ID         the top-level agent the key reaches; its permission set
                     must limit messages to family or tree and allow no
                     remote subagents
  --max-agents N     live agents the key's subtree may hold (1-1000,
                     default 50)
${SIGN_IN_USAGE}

NAME is 1-32 letters, digits, '.', '_' or '-'.`;

const PATH = "/api/settings/api-keys";

async function run(argv: readonly string[]): Promise<unknown> {
  const { flags, words } = parseArgs(argv, [
    "--agent",
    "--max-agents",
    ...SIGN_IN_FLAGS,
  ]);
  const [command, arg] = words;
  const shapes: Record<string, number> = { add: 2, list: 1, revoke: 2 };
  if (flags.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (!command || shapes[command] !== words.length) throw new Failure(USAGE);
  if (command === "add" && !flags["--agent"])
    throw new Failure("add needs --agent ID");
  const maxAgents = flags["--max-agents"];
  if (maxAgents !== undefined && !/^\d+$/.test(maxAgents))
    throw new Failure("--max-agents needs a whole number");
  const server = await serverUrl(flags);
  const cookie = await signIn(server, flags, PATH);
  const result =
    command === "list"
      ? await request(server, cookie, "GET", PATH)
      : command === "revoke"
        ? await request(
            server,
            cookie,
            "DELETE",
            `${PATH}/${encodeURIComponent(arg!)}`,
          )
        : await request(server, cookie, "POST", PATH, {
            name: arg,
            agent: flags["--agent"],
            ...(maxAgents === undefined
              ? {}
              : { max_agents: Number(maxAgents) }),
          });
  if (!result.ok)
    throw new Failure(String(result.data.detail ?? "request failed"));
  return result.data;
}

if (import.meta.main) await main(() => run(process.argv.slice(2)));
