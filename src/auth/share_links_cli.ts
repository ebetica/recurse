// `./recurse share-link create|list|revoke`: manage share links
// (share_links.ts) from a script, signed in as the operator (operator_cli.ts).
// Only `create` prints the link with its secret, once, in its JSON line.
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

const USAGE = `usage: recurse share-link create LABEL --agent ID [--expires 1d|7d|30d|never] [--can-message]
       recurse share-link list
       recurse share-link revoke ID

Create, list or revoke share links. Anyone with a link can read every message
in its agent's subtree without the operator password. Prints one JSON line and
exits 0, or prints the server's message and exits 1. Only create prints the
link; store it then, it is never shown again.

  --agent ID         the agent whose subtree the link opens (any agent)
  --expires WHEN     1d, 7d, 30d or never (default 7d)
  --can-message      let visitors message the agents (needs a guest-safe
                     permission set and safety review on)
${SIGN_IN_USAGE}

LABEL is 1-64 characters.`;

const PATH = "/api/settings/share-links";
const DAYS: Record<string, number | null> = {
  "1d": 1,
  "7d": 7,
  "30d": 30,
  never: null,
};

async function run(argv: readonly string[]): Promise<unknown> {
  const canMessage = argv.includes("--can-message");
  const { flags, words } = parseArgs(
    argv.filter((arg) => arg !== "--can-message"),
    ["--agent", "--expires", ...SIGN_IN_FLAGS],
  );
  const [command, arg] = words;
  const shapes: Record<string, number> = { create: 2, list: 1, revoke: 2 };
  if (flags.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (!command || shapes[command] !== words.length) throw new Failure(USAGE);
  if (command === "create" && !flags["--agent"])
    throw new Failure("create needs --agent ID");
  const expires = flags["--expires"] ?? "7d";
  if (!(expires in DAYS))
    throw new Failure("--expires is 1d, 7d, 30d or never");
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
            label: arg,
            agent: flags["--agent"],
            can_message: canMessage,
            expires_days: DAYS[expires],
          });
  if (!result.ok)
    throw new Failure(String(result.data.detail ?? "request failed"));
  if (command !== "create") return result.data;
  const { path, ...link } = result.data as { path: string };
  return { ...link, link: new URL(path, server).href };
}

if (import.meta.main) await main(() => run(process.argv.slice(2)));
