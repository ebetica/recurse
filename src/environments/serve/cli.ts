// `./recurse serve`: run this computer as an environment for Recurse servers, and
// its `status`, `forget` and `new-token` subcommands.
import { access } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { readRelease, releaseLabel } from "../../release";
import { retire } from "../../utils";
import { startEnvironment } from "./environment";
import { MIN_TOKEN_LENGTH } from "./credentials";
import { ID_PATTERN, EnvironmentStore } from "./store";

const USAGE = `usage: recurse serve [--port 8100] [--host 0.0.0.0] [--data DIR]
                     [--plain | --tls-cert FILE --tls-key FILE]
       recurse serve status [--data DIR]
       recurse serve forget SERVER_ID [--data DIR]
       recurse serve new-token [--data DIR]

Run this computer as an environment: Recurse servers dial it and run their
agents' file tools and commands here. A server needs the token only for its
first connection; after that its own secret identifies it.

  --port N         port to listen on (default 8100)
  --host H         address to listen on (default 0.0.0.0; 127.0.0.1 with
                   --plain)
  --data DIR       where the environment keeps its state and agents'
                   folders (default ~/.recurse-environment, or
                   ~/.recurse-machine if only that exists)
  --plain          serve plain HTTP, only behind your own TLS proxy
  --tls-cert/--tls-key
                   a real certificate instead of the self-signed one
  status           list servers with their last contact and size
  forget ID        revoke that server: stop its commands, retire its folders
  new-token        replace the token; servers already added keep working

environment:
  RECURSE_ENVIRONMENT_TOKEN  use this token (24 characters or more)
                             instead of a stored one
  RECURSE_ENVIRONMENT_TOKEN_ONCE=1
                             that token pairs one server only, even
                             after a restart`;

class UsageError extends Error {}

function parse(argv: readonly string[]) {
  const flags: Record<string, string | true> = {};
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--plain" || arg === "-h" || arg === "--help")
      flags[arg] = true;
    else if (
      ["--port", "--host", "--data", "--tls-cert", "--tls-key"].includes(arg)
    ) {
      const value = argv[++i];
      if (value === undefined) throw new UsageError(`${arg} needs a value`);
      flags[arg] = value;
    } else if (arg.startsWith("-"))
      throw new UsageError(`unknown option ${arg}`);
    else words.push(arg);
  }
  return { flags, words };
}

function age(at: number | null): string {
  if (at === null) return "never";
  const minutes = Math.round((Date.now() - at) / 60_000);
  return minutes < 120
    ? `${minutes} min ago`
    : `${Math.round(minutes / 60)} h ago`;
}

/** ~/.recurse-environment; ~/.recurse-environment when only that exists, so an
 * environment set up before the rename keeps its pairings. */
async function defaultDataDir(): Promise<string> {
  const current = join(process.env.HOME || homedir(), ".recurse-environment");
  const before = join(process.env.HOME || homedir(), ".recurse-machine");
  const exists = (path: string) =>
    access(path).then(
      () => true,
      () => false,
    );
  return !(await exists(current)) && (await exists(before)) ? before : current;
}

async function main(argv: readonly string[]): Promise<number> {
  const { flags, words } = parse(argv);
  if (flags["-h"] || flags["--help"]) {
    console.log(USAGE);
    return 0;
  }
  const dataDir = resolve(String(flags["--data"] ?? (await defaultDataDir())));
  const store = new EnvironmentStore(dataDir);
  const [command, ...rest] = words;
  if (command === "status") {
    const servers = await store.servers();
    if (servers.length === 0) console.log("No servers have connected.");
    for (const server of servers) {
      const size = await store.size(server.id);
      const mib = size === null ? "?" : (size / 1024 / 1024).toFixed(1);
      console.log(
        `${server.id}  last contact ${age(server.lastContact)}  ${mib} MiB`,
      );
    }
    return 0;
  }
  if (command === "forget") {
    const id = rest[0];
    if (id === undefined || !ID_PATTERN.test(id))
      throw new UsageError("forget needs a server id");
    await store.init();
    const gone = retire(store.serverDir(id), store.trash);
    console.log(
      gone
        ? `Forgot ${id}; a running serve stops its commands within a minute.`
        : `No server ${id}.`,
    );
    return gone ? 0 : 1;
  }
  if (command === "new-token") {
    await store.init();
    const token = await store.replaceToken();
    console.log(
      `Token: ${token}   (shown once; paste it in each server's Settings → Environments)`,
    );
    return 0;
  }
  if (command !== undefined) throw new UsageError(`unknown command ${command}`);
  if (flags["--plain"] && flags["--tls-cert"])
    throw new UsageError("--plain and --tls-cert conflict");
  if (Boolean(flags["--tls-cert"]) !== Boolean(flags["--tls-key"]))
    throw new UsageError("--tls-cert and --tls-key go together");
  const port = Number(flags["--port"] ?? 8100);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new UsageError("--port must be a port number");
  await store.init();
  // Compatibility: RECURSE_MACHINE_TOKEN is the name before the rename.
  const envToken =
    process.env.RECURSE_ENVIRONMENT_TOKEN ||
    process.env.RECURSE_MACHINE_TOKEN ||
    undefined;
  const firstToken =
    envToken === undefined && (await store.tokenDigest()) === null
      ? await store.replaceToken()
      : null;
  const host =
    typeof flags["--host"] === "string"
      ? flags["--host"]
      : flags["--plain"]
        ? "127.0.0.1"
        : "0.0.0.0";
  if (flags["--plain"] && !["127.0.0.1", "::1", "localhost"].includes(host))
    console.error(
      `Warning: --plain serves unencrypted HTTP on ${host}; put a TLS proxy in front.`,
    );
  if (envToken !== undefined && envToken.length < MIN_TOKEN_LENGTH)
    throw new UsageError(
      `RECURSE_ENVIRONMENT_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`,
    );
  const environment = await startEnvironment({
    dataDir,
    port,
    hostname: host,
    plain: flags["--plain"] === true,
    tlsCert:
      typeof flags["--tls-cert"] === "string" ? flags["--tls-cert"] : undefined,
    tlsKey:
      typeof flags["--tls-key"] === "string" ? flags["--tls-key"] : undefined,
    token: envToken,
    tokenOnce: process.env.RECURSE_ENVIRONMENT_TOKEN_ONCE === "1",
    release: releaseLabel(await readRelease()),
  });
  console.log(`Recurse environment listening on :${environment.port}`);
  console.log("Add it in Settings → Environments:");
  console.log(`  Address: ${environment.address(hostname())}`);
  if (firstToken !== null)
    console.log(
      `  Token:   ${firstToken}   (shown once; run \`serve new-token\` to replace it)`,
    );
  const stop = () => void environment.stop().then(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return await new Promise<number>(() => {});
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`${USAGE}\nrecurse serve: error: ${error.message}`);
    process.exitCode = 2;
  }
}
