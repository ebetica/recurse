// `./recurse environment add|list|remove`: manage this server's environments
// from a script, signed in as the user (auth/owner_cli.ts).
type Flags = Record<string, string>;
interface Api {
  Failure: new (message: string) => Error;
  main(run: () => Promise<unknown>): Promise<void>;
  parseArgs(
    argv: readonly string[],
    valued: string[],
  ): { flags: Flags; words: string[] };
  request(
    server: string,
    cookie: string | null,
    method: string,
    path: string,
    body?: object,
  ): Promise<{ ok: boolean; data: Record<string, unknown> }>;
  secret(path: string): Promise<string>;
  serverUrl(flags: Flags): Promise<string>;
  signIn(server: string, flags: Flags, probe: string): Promise<string | null>;
  SIGN_IN_FLAGS: string[];
  SIGN_IN_USAGE: string;
}
export default function command({ args, api }: { args: string[]; api: Api }) {
  const {
    Failure,
    main,
    parseArgs,
    request,
    secret,
    serverUrl,
    signIn,
    SIGN_IN_FLAGS,
    SIGN_IN_USAGE,
  } = api;

  const USAGE = `usage: recurse environment add LABEL ADDRESS --token-file F [--wait SECONDS]
       recurse environment list
       recurse environment remove LABEL

Add, list or remove the environments this server's agents run on (computers
running \`./recurse serve\`). Prints one JSON line and exits 0, or prints the
server's message and exits 1.

  --token-file F     file holding the environment token serve uses
  --wait SECONDS     keep retrying while the environment is unreachable
                     (serve not listening yet)
${SIGN_IN_USAGE}

LABEL is 1-63 lowercase letters, digits or dashes, starting with a letter
or digit. ADDRESS is the address serve printed, https://host:port#sha256=…; one without
its #sha256= part is refused with the certificate's fingerprint to check.`;

  const VALUED = ["--token-file", "--wait", ...SIGN_IN_FLAGS];

  const call = (
    server: string,
    cookie: string | null,
    method: string,
    path: string,
    body?: object,
  ) => request(server, cookie, method, `/api/v1/environments${path}`, body);

  async function run(argv: readonly string[]): Promise<unknown> {
    const { flags, words } = parseArgs(argv, VALUED);
    const [command, label, address] = words;
    const shapes: Record<string, number> = { add: 3, list: 1, remove: 2 };
    if (flags.help || !command || shapes[command] !== words.length) {
      if (flags.help) {
        console.log(USAGE);
        process.exit(0);
      }
      throw new Failure(USAGE);
    }
    const server = await serverUrl(flags);
    if (command === "add" && !flags["--token-file"])
      throw new Failure("add needs --token-file F");
    const wait = Number(flags["--wait"] ?? 0);
    if (!(wait >= 0)) throw new Failure("--wait needs a number of seconds");
    const token =
      command === "add" ? (await secret(flags["--token-file"]!)).trim() : "";
    const cookie = await signIn(server, flags, "/api/v1/environments");
    let result;
    if (command === "list") result = await call(server, cookie, "GET", "");
    else if (command === "remove")
      result = await call(
        server,
        cookie,
        "DELETE",
        `/${encodeURIComponent(label!)}`,
      );
    else {
      const deadline = Date.now() + wait * 1000;
      for (;;) {
        result = await call(server, cookie, "POST", "", {
          label,
          address,
          token,
        });
        if (result.ok || result.data.code !== "unreachable") break;
        if (Date.now() >= deadline) break;
        console.error(`waiting for ${label}: ${String(result.data.detail)}`);
        await Bun.sleep(1000);
      }
    }
    if (!result.ok)
      throw new Failure(String(result.data.detail ?? "request failed"));
    const agents = result.data.agents;
    if (Array.isArray(agents) && agents.length)
      console.error(
        `${agents.length} ${agents.length === 1 ? "agent" : "agents"} still on ${label}: ${agents.join(", ")} (reap them with subagent.ts rm)`,
      );
    return result.data;
  }

  return main(() => run(args));
}
