#!/usr/bin/env bun
// ./recurse prepares setup; src/local.ts supervises HEAD or execs once/prebuilt
// under the data lock. Agent worktrees leave target checkouts untouched.
// Isolation checks precede credentials/state; src/launcher owns lifecycle/config.
import { realpath, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { ARTIFACT_PATHS } from "./build_stamp.cli";
import { GitMissing } from "./git_available";
import {
  RootError,
  preparePiAgentDir,
  resolveRoots,
  validateIsolatedEnvironment,
  validateIsolatedPath,
  validateLaunchEnvironment,
  type Roots,
} from "./local_roots";
import { parseProxySignIn } from "./proxy_sign_in";
import { parseTrustedProxies } from "./trusted_proxies";
import { buildCurrentGeneration } from "./launcher/build.cli";
import {
  HERE,
  exists,
  isDirectory,
  prepareWorkingArea,
  repoUrl,
} from "./launcher/git";
import { acquireSupervisorLock, LOCK_FD_ENV } from "./launcher/lock.cli";
import { Supervisor } from "./launcher/supervisor.cli";
import { execReplacing, logError, say } from "./launcher/system";
import { versionLine } from "./release";
import { pyResolve } from "./utils";

export { HERE };
const BUN_MIN_VERSION = "1.4.0";

export const PREBUILT_ARTIFACTS = [
  "web/index.html",
  "web/icons.ts",
  "web/dist/app.js",
  "web/dist/app.css",
  "web/dist/katex.css",
  "src/extensions/core/safety/index.ts",
  "src/extensions/core/environment/managed_tools.ts",
  "src/extensions/extra/fff/fff_thread.worker.ts",
  "src/extensions/extra/mcp/mcp.ts",
  "src/extensions/extra/rtk/rtk.ts",
  ".recurse/ripgrep/bin/rg",

  "src/auth/anthropic_oauth.ts",
  ...ARTIFACT_PATHS,
] as const;

const USAGE =
  "usage: src/local.ts [-h] [--version] [--once] [--prebuilt] [--default-environment LABEL] [repo]";
const HELP = `${USAGE}

Run Recurse locally. See the header of src/local.ts.

positional arguments:
  repo                  git repo the agents develop: a URL or a local
                        directory (default: the recurse repo)

options:
  -h, --help            show this help message and exit
  --version             print the Recurse release and, in a Git checkout,
                        its commit, for example "recurse 0.1.0 (abc1234)"
  --once, --no-supervise
                        single process, no source supervisor
  --prebuilt            serve installed artifacts without installs or
                        builds (a missing target clone is made once);
                        implies --once
  --default-environment LABEL
                        keep the data folder (memories, worktrees,
                        scratch) in environment LABEL (a computer
                        running ./recurse serve) and start top-level
                        agents there (default: this computer); Settings
                        never changes it

commands of ./recurse (run before any setup):
  update                update this checkout in place on the channel it
                        was installed with (install.sh --update); a
                        running supervisor rebuilds and restarts into it;
                        unfinished turns resume after restart
  update --check        print the channel and the installed and available
                        versions; changes nothing
  serve                 run this computer as a machine that Recurse
                        servers dial (./recurse serve --help); open a
                        folder named serve as ./serve
  environment add|list|remove
                        manage this server's environments
                        (./recurse environment --help)
  api-key add|list|revoke
                        manage agent-tree API keys; add prints the key
                        once (./recurse api-key --help)
  share-link create|list|revoke
                        manage share links that let guests read an agent
                        subtree; create prints the link once
                        (./recurse share-link --help)
  export [--out FILE]   write this instance's data to one archive file
  import ARCHIVE        read an archive into this stopped instance (dry
                        run unless --apply); see export --help

environment:
  RECURSE_READ_ONLY_SIGN_INS
                        external auth.json used without writes or OAuth
                        refresh; credentials need at least one hour left.
                        Other Pi state stays under PI_CODING_AGENT_DIR.

Run ./recurse to use the checkout's pinned Bun.
`;

/**
 * Minimal .env loader: `KEY=VALUE` lines, `#` comments, optional surrounding
 * quotes. Never overrides a variable already set in the real environment.
 */
async function loadDotenv(path: string): Promise<void> {
  let text: string;
  try {
    text = await Bun.file(path).text();
  } catch {
    return;
  }
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const at = line.indexOf("=");
    const key = line.slice(0, at).trim();
    const value = line
      .slice(at + 1)
      .trim()
      .replace(/^"+|"+$/g, "")
      .replace(/^'+|'+$/g, "");
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

/** An exit with a message, as Python's sys.exit("..."). */
export class LauncherExit extends Error {
  override name = "SystemExit";
  constructor(
    readonly code: number,
    message = "",
  ) {
    super(message);
  }
}

function expandUser(path: string): string {
  const home = process.env.HOME;
  if (!home || !(path === "~" || path.startsWith("~/"))) return path;
  return home + path.slice(1);
}

// Resolve local directory repo arguments; pass URL-shaped values unchanged.
// Missing paths fail rather than silently falling back.
export async function resolveRepoArg(arg: string): Promise<string> {
  const path = expandUser(arg);
  if (await isDirectory(path)) return realpath(path);
  if (arg.includes(":")) return arg;
  if (await exists(path))
    throw new LauncherExit(1, `error: ${arg} is not a directory`);
  throw new LauncherExit(1, `error: ${arg}: no such file or directory`);
}

/**
 * Default local state: inside a local target (so agent worktrees sit under
 * the target's own CLAUDE.md/AGENTS.md), else under this checkout.
 */
export async function defaultDataDir(
  repo: string | null,
  here: string = HERE,
): Promise<string> {
  if (!repo) return join(here, ".recurse-data");
  const trimmed = repo.replace(/\/+$/, "");
  let base = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  if (base.endsWith(".git")) base = base.slice(0, -4);
  const name = base.replace(/[^\p{L}\p{N}_.-]+/gu, "-") || "repo";
  const root = (await isDirectory(repo)) ? await pyResolve(repo) : here;
  return join(root, `.recurse-data-${name}`);
}

/** Select local state, enforcing an opt-in isolated-launch declaration. */
export async function configureDataDir(repo: string | null): Promise<string> {
  const declared = process.env.RECURSE_ISOLATED_DATA_DIR;
  if (declared === undefined) {
    process.env.CHAT_DATA_DIR ??= await defaultDataDir(repo);
  } else {
    if (!declared.trim())
      throw new Error("RECURSE_ISOLATED_DATA_DIR must not be empty");
    if (!isAbsolute(declared))
      throw new Error("RECURSE_ISOLATED_DATA_DIR must be an absolute path");
    const ambient = process.env.CHAT_DATA_DIR;
    if (
      ambient !== undefined &&
      (await pyResolve(ambient)) !== (await pyResolve(declared))
    )
      throw new Error(
        "CHAT_DATA_DIR conflicts with RECURSE_ISOLATED_DATA_DIR; " +
          "refusing to start an isolated supervisor against inherited state",
      );
    process.env.CHAT_DATA_DIR = declared;
  }
  const dataDir = resolve(process.env.CHAT_DATA_DIR!);
  process.env.CHAT_DATA_DIR = dataDir;
  return dataDir;
}

function listen(host: string, port: number): Promise<number | null> {
  // Spec: SO_REUSEADDR treats TIME_WAIT as free but live listeners as taken.
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(null));
    server.listen({ host, port, exclusive: true }, () => {
      const address = server.address();
      const chosen =
        typeof address === "object" && address !== null ? address.port : null;
      server.close(() => done(chosen));
    });
  });
}

/** `port` if it is free on `host`, else a random free port. */
export async function resolvePort(host: string, port: number): Promise<number> {
  for (const candidate of [port, 0]) {
    const chosen = await listen(host, candidate);
    if (chosen === null) continue;
    if (candidate === 0 && port !== 0)
      say(`port ${port} is in use → using random free port ${chosen}`);
    return chosen;
  }
  return port;
}

/** Resolve the requested port once and carry it across supervisor re-exec. */
export async function resolveListenPort(host: string): Promise<number> {
  const raw = process.env.PORT ?? "8787";
  if (!/^\s*[+-]?\d+\s*$/.test(raw)) throw new Error(`invalid PORT: ${raw}`);
  const requested = Number(raw);
  // Invariant: Never probe pinned ports with temporary listeners; let the real
  // server bind/report failure.
  const port =
    process.env.PORT !== undefined && requested !== 0
      ? requested
      : await resolvePort(host, requested);
  process.env.PORT = String(port);
  return port;
}

/** Fail closed on missing image artifacts; never repair them at startup. */
export async function validatePrebuiltArtifacts(
  here: string = HERE,
): Promise<void> {
  if (!process.env.RECURSE_HOME?.trim())
    throw new RootError("--prebuilt requires explicit RECURSE_HOME");
  for (const relative of PREBUILT_ARTIFACTS) {
    const path = join(here, relative);
    let file = false;
    try {
      file = (await stat(path)).isFile();
    } catch {
      file = false;
    }
    if (!file) throw new RootError(`missing prebuilt artifact: ${path}`);
  }
}

/** Resolve and prepare the persistent roots, then publish RECURSE_HOME. */
async function prepareLocalEnvironment(
  prepare: () => Promise<Roots> = async () => {
    const roots = resolveRoots();
    await preparePiAgentDir(roots);
    return roots;
  },
): Promise<Roots> {
  const roots = await prepare();
  delete process.env.RECURSE_CODE_HOME;
  process.env.RECURSE_HOME = roots.state;
  return roots;
}

/** Refuse an older Bun, naming the minimum and executable that was found. */
export function bunGate(
  version: string | undefined = process.versions.bun,
  executable: string = process.execPath,
): void {
  const minimum = BUN_MIN_VERSION.split(".").map(Number);
  const actual = (version ?? "").split(".").map(Number);
  const supported = minimum.every(
    (part, index) => (actual[index] ?? 0) === part,
  )
    ? actual.length >= minimum.length
    : (actual[0] ?? 0) > (minimum[0] ?? 0) ||
      ((actual[0] ?? 0) === (minimum[0] ?? 0) &&
        (actual[1] ?? 0) > (minimum[1] ?? 0)) ||
      ((actual[0] ?? 0) === (minimum[0] ?? 0) &&
        (actual[1] ?? 0) === (minimum[1] ?? 0) &&
        (actual[2] ?? 0) >= (minimum[2] ?? 0));
  if (supported) return;
  throw new RootError(
    `Running Recurse directly requires Bun ${BUN_MIN_VERSION} or newer, but ${executable} ` +
      `reports ${version || "no version"}. Run ./recurse from the checkout to use its pinned Bun.`,
  );
}

interface MainDeps {
  validateLaunchEnvironment: typeof validateLaunchEnvironment;
  validateIsolatedEnvironment: typeof validateIsolatedEnvironment;
  validatePrebuiltArtifacts: () => Promise<void>;
  prepareLocalEnvironment: () => Promise<Roots>;
  resolveListenPort: (host: string) => Promise<number>;
  prepareWorkingArea: (repoDir: string) => Promise<void>;
  buildCurrentGeneration: (
    codeDir: string,
    options: { managedReady: boolean },
  ) => Promise<boolean>;
  supervise: (host: string, port: number, dataDir: string) => Promise<void>;
  execve: typeof execReplacing;
  bunVersion: string | undefined;
}

/** SIGUSR1's diagnostic line; the supervisor replaces it once it runs. */
let stateLine = (): string => `[launcher] state pid=${process.pid} starting`;

export function mainDeps(): MainDeps {
  return {
    validateLaunchEnvironment,
    validateIsolatedEnvironment,
    validatePrebuiltArtifacts: () => validatePrebuiltArtifacts(),
    prepareLocalEnvironment: () => prepareLocalEnvironment(),
    resolveListenPort,
    prepareWorkingArea: (repoDir) => prepareWorkingArea(repoDir),
    buildCurrentGeneration: (codeDir, options) =>
      buildCurrentGeneration(codeDir, options),
    async supervise(host, port, dataDir) {
      const supervisor = new Supervisor(host, port, dataDir);
      stateLine = () =>
        `[supervisor] state pid=${process.pid} child=${supervisor.child?.pid ?? "none"} ` +
        `head=${supervisor.watchedSha?.slice(0, 7) ?? "unknown"} ` +
        `pending=${supervisor.pendingReexecSha?.slice(0, 7) ?? "none"}`;
      await supervisor.start();
      await supervisor.run();
    },
    execve: execReplacing,
    bunVersion: process.versions.bun,
  };
}

/** Serve in this process: exec the server, keeping pid and lock descriptor. */
export async function serveOnce(
  host: string,
  port: number,
  prebuilt: boolean,
  deps: MainDeps,
): Promise<void> {
  // Invariant: Setup owns cloning; prebuilt fresh state still needs a clone.
  // Serving once never self-deploys, so it skips the self-deploy git probe.
  await deps.prepareWorkingArea(join(process.env.CHAT_DATA_DIR!, "repo"));
  if (!prebuilt) {
    const managedReady = process.env.RECURSE_MANAGED_BUILD_READY === "1";
    delete process.env.RECURSE_MANAGED_BUILD_READY;
    if (!(await deps.buildCurrentGeneration(HERE, { managedReady })))
      throw new Error("the current source generation could not be built");
  }
  say(`recurse → http://${host}:${port}`);
  say("  state directory configured");
  say("  agents' repository configured");
  if (!process.env.GITHUB_TOKEN && !(await isDirectory(repoUrl())))
    say(
      "  GITHUB_TOKEN unset → setup can only clone public remotes; " +
        "private ones fail fast (rerun setup with a token)",
    );
  process.chdir(HERE);
  const bun = process.execPath;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const lock = Number(env[LOCK_FD_ENV]);
  await deps.execve(
    bun,
    [bun, "src/server.ts", "--host", host, "--port", String(port)],
    env,
    Number.isInteger(lock) && lock > 2 ? [lock] : [],
  );
}

interface Args {
  repo: string | null;
  once: boolean;
  prebuilt: boolean;
  defaultEnvironment: string | null;
}

/** argparse's grammar: flags anywhere, at most one positional. */
function parseArgs(argv: readonly string[]): Args | "help" | "version" {
  const args: Args = {
    repo: null,
    once: false,
    prebuilt: false,
    defaultEnvironment: null,
  };
  let positional = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!positional && (arg === "-h" || arg === "--help")) return "help";
    if (!positional && arg === "--version") return "version";
    if (!positional && (arg === "--once" || arg === "--no-supervise"))
      args.once = true;
    else if (!positional && arg === "--prebuilt") args.prebuilt = true;
    // Compatibility: --default-environment is the flag's name before the rename.
    else if (
      !positional &&
      (arg === "--default-environment" || arg === "--default-machine")
    ) {
      const label = argv[++i];
      if (label === undefined || label.startsWith("-"))
        throw new LauncherExit(
          2,
          `${USAGE}\nlocal.ts: error: --default-environment needs a label`,
        );
      args.defaultEnvironment = label;
    } else if (!positional && arg === "--") positional = true;
    else if (!positional && arg.startsWith("-") && arg !== "-")
      throw new LauncherExit(
        2,
        `${USAGE}\nlocal.ts: error: unrecognized arguments: ${arg}`,
      );
    else if (args.repo === null) args.repo = arg;
    else
      throw new LauncherExit(
        2,
        `${USAGE}\nlocal.ts: error: unrecognized arguments: ${arg}`,
      );
  }
  return args;
}

function failWith(error: unknown): never {
  throw new LauncherExit(
    2,
    `[recurse] error: ${error instanceof Error ? error.message : String(error)}`,
  );
}

/** Launch: validate, pick state, take the lock, then serve or supervise. */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  deps: MainDeps = mainDeps(),
): Promise<void> {
  // `export` and `import` are launcher words, like `update` in ./recurse.
  const transfer =
    argv[0] === "export" || argv[0] === "import" ? argv[0] : null;
  const args = parseArgs(transfer ? [] : argv);
  if (args === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (args === "version") {
    process.stdout.write(await versionLine());
    return;
  }
  // The server (and each supervised restart) reads home from here.
  if (args.defaultEnvironment !== null)
    process.env.RECURSE_DEFAULT_ENVIRONMENT = args.defaultEnvironment;
  try {
    bunGate(deps.bunVersion);
    // Invariant: Validate isolation before dotenv and again after it can add
    // escaped paths or credentials.
    deps.validateLaunchEnvironment(process.env);
    const envFile = process.env.RECURSE_ENV_FILE;
    if (envFile || !process.env.RECURSE_ISOLATED_ROOT)
      await loadDotenv(envFile || join(HERE, ".env"));
    deps.validateIsolatedEnvironment(process.env);
    parseTrustedProxies(process.env.RECURSE_TRUSTED_PROXIES);
    parseProxySignIn(process.env);
    if (args.prebuilt) await deps.validatePrebuiltArtifacts();
    await deps.prepareLocalEnvironment();
  } catch (error) {
    failWith(error);
  }
  let repo: string | null = null;
  if (args.repo !== null) {
    try {
      validateIsolatedPath(args.repo, "CHAT_REPO_URL");
      repo = await resolveRepoArg(args.repo);
      // Spec: CLI repo arguments override env/.env.
      process.env.CHAT_REPO_URL = repo;
      deps.validateIsolatedEnvironment(process.env);
    } catch (error) {
      if (error instanceof RootError) failWith(error);
      throw error;
    }
  }
  let dataDir: string;
  try {
    dataDir = await configureDataDir(repo);
    deps.validateIsolatedEnvironment(process.env);
  } catch (error) {
    logError("supervisor_data_dir_refused", error);
    throw new LauncherExit(2);
  }
  if (transfer) {
    const { runTransfer } = await import("./transfer");
    const name = process.env.CHAT_APP_NAME ?? "Recurse";
    const code = await runTransfer(transfer, argv.slice(1), dataDir, name);
    if (code) throw new LauncherExit(code);
    return;
  }
  const host = process.env.HOST ?? "127.0.0.1";
  const port = await deps.resolveListenPort(host);
  let lock;
  try {
    lock = await acquireSupervisorLock(dataDir);
  } catch (error) {
    logError("supervisor_lock_refused", error);
    throw new LauncherExit(2);
  }
  try {
    if (args.once || args.prebuilt)
      await serveOnce(host, port, args.prebuilt, deps);
    else await deps.supervise(host, port, dataDir);
  } finally {
    lock.close();
  }
}

if (import.meta.main) {
  process.on("SIGUSR1", () => say(stateLine()));
  try {
    await main();
  } catch (error) {
    if (error instanceof LauncherExit) {
      if (error.message) process.stderr.write(`${error.message}\n`);
      process.exit(error.code);
    }
    if (error instanceof GitMissing) {
      process.stderr.write(`[recurse] ${error.message}\n`);
      process.exit(1);
    }
    logError("supervisor_failed", error);
    process.stderr.write(
      `[recurse] ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
  process.exit(0);
}
