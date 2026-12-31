// Runs commands in nono (Apache-2.0, nono.LICENSE), which stops writes outside
// given folders. `nono wrap` becomes the command; `nono run` stays beside it to
// limit websites (through its proxy), memory and processes. The pinned release is
// downloaded when Settings turns this on or an update moved the pin.
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import { opens, within } from "recurse/permissions";
import type { Points } from "recurse/plugin";
import { abortable, anyAbortSignal } from "recurse/utils";

const VERSION = "0.84.0";
/** Each platform's release and the SHA-256 of its archive. */
const BUILDS: Readonly<Record<string, [string, string]>> = {
  "linux x64": [
    "x86_64-unknown-linux-musl",
    "f7266b859dc3c5856788782c4ebbe5d2babd9b81c3acac60568633bae91c196a",
  ],
  "linux arm64": [
    "aarch64-unknown-linux-gnu",
    "537361bf7d6d442e393f7879c7dd0867a451141a0f7523857c5da068fe7a5d11",
  ],
  "darwin x64": [
    "x86_64-apple-darwin",
    "e4f1a453dc85dd5c7778bf495068071498ff108ec7271de4fc7e6336fbd1a586",
  ],
  "darwin arm64": [
    "aarch64-apple-darwin",
    "7979b3eeb3d3c13338e55ddeb05a2a9208cd637567c4bc16be28c377cdc5527a",
  ],
};
// Holds no settings. Only root can create it; nono refuses one that commands may read.
const NO_HOME = "/.recurse-sandbox";
// Never exists: `nono run` would copy itself (36 MB) there for each command.
const NO_TMP = `${NO_HOME}/none`;

const THIS_COMPUTER = ["localhost", "127.0.0.1"];

type Sandbox = Points["command.sandbox"];
type Command = Parameters<Sandbox>[0];
type Started = Pick<Awaited<ReturnType<Sandbox>>, "argv" | "env">;
type Limits = Pick<Command, "websites" | "memory" | "processes" | "cores">;

const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const unavailable = (reason: string) =>
  new Error(`Not available on this machine: ${reason}`);

/** The pinned nono in `store`, downloaded first when it is missing. */
async function install(store: string, signal?: AbortSignal): Promise<string> {
  const folder = join(store, VERSION);
  const nono = join(folder, "nono");
  if (await Bun.file(nono).exists()) return nono;
  const build = BUILDS[`${process.platform} ${process.arch}`];
  if (!build) throw unavailable("it needs Linux or macOS on x64 or arm64.");
  // Older kernels refuse to move a file to another folder.
  const [major = 0, minor = 0] = release().split(".").map(Number);
  if (process.platform === "linux" && major * 100 + minor < 519)
    throw unavailable("it needs Linux 5.19 or newer.");
  await mkdir(store, { recursive: true });
  // An older version, or what a stopped server left.
  for (const left of await readdir(store))
    await rm(join(store, left), { recursive: true, force: true });
  const [target, sum] = build;
  const url = `https://github.com/nolabs-ai/nono/releases/download/v${VERSION}/nono-v${VERSION}-${target}.tar.gz`;
  let archive: Uint8Array;
  try {
    const timeout = AbortSignal.timeout(300_000);
    const response = await fetch(url, {
      signal: signal ? anyAbortSignal([signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    archive = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw new Error(
      `Couldn't download ${url} (${(error as Error).message}). Check the internet connection and try again.`,
    );
  }
  if (Bun.SHA256.hash(archive, "hex") !== sum)
    throw new Error(`${url} isn't the expected file, so it wasn't used.`);
  const unpacked = join(store, "download");
  await mkdir(unpacked);
  const tar = Bun.spawn(["tar", "-xzf", "-", "-C", unpacked, "nono"], {
    stdin: archive,
    stderr: "ignore",
  });
  if ((await tar.exited) !== 0) throw new Error(`Couldn't unpack ${url}.`);
  await rename(unpacked, folder);
  return nono;
}

/** Where `nono run` keeps files, below the process id of the command's first
 * shell. On Linux it refuses to run when a folder that commands may read
 * contains this one. */
function stateFolder(dataDir: string): string {
  const uid = process.getuid!();
  if (process.platform === "darwin") return join(dataDir, "nono", "state");
  return uid === 0 ? NO_HOME : `/run/user/${uid}/recurse-sandbox`;
}

/** Delete what killed commands left there; the others delete their own. */
export async function sweepSandbox(dataDir: string): Promise<void> {
  const state = stateFolder(dataDir);
  for (const name of await readdir(state).catch(() => [])) {
    if (!/^\d+$/.test(name)) continue;
    try {
      process.kill(Number(name), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        await rm(join(state, name), { recursive: true, force: true });
    }
  }
}

/** `folder`, or what else is in it if it is / or contains `hidden`. */
async function around(folder: string, hidden?: string): Promise<string[]> {
  if (!(await stat(folder).catch(() => null))) return [];
  if (folder !== "/" && !(hidden && within(folder, hidden))) return [folder];
  const inside = (await readdir(folder)).map((name) => join(folder, name));
  const parts = await Promise.all(
    inside
      .filter((path) => path !== hidden && path !== NO_HOME)
      .map((path) => around(path, hidden)),
  );
  return parts.flat();
}

/** What goes before a command to run it in nono, and what that starts with. */
async function wrap(
  nono: string,
  {
    dataDir,
    scratch,
    folders,
    websites,
    memory,
    processes,
    cores,
  }: Omit<Command, "env">,
  env: Command["env"] = {},
): Promise<Started> {
  const own = Object.entries(env).filter(
    ([name]) => /^[a-z_]\w*$/i.test(name) && !/^RECURSE_.*_FD$/.test(name),
  );
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const state =
    websites || memory || processes ? stateFolder(dataDir) : undefined;
  if (state) {
    await mkdir(state, { recursive: true, mode: 0o700 }).catch(() => {
      throw unavailable(`it can't write in ${state}.`);
    });
    await sweepSandbox(dataDir);
  }
  const hidden = process.platform === "linux" ? state : undefined;
  const reach = async (paths: readonly string[]) =>
    (await Promise.all(paths.map((path) => around(path, hidden)))).flat();
  const profile = join(scratch, `.sandbox-${crypto.randomUUID()}.json`);
  await writeFile(
    profile,
    JSON.stringify({
      meta: { name: "recurse", version: "1.0.0" },
      security: {
        signal_mode: "allow_all",
        ipc_mode: "full",
        process_info_mode: "allow_all",
      },
      // Would allow /tmp, also where the user's folders don't include it.
      groups: { exclude: ["system_write_linux"] },
      filesystem: {
        read: await reach(["/"]),
        allow: await reach(["/dev", ...folders]),
      },
      ...(websites && {
        network: {
          // Linux can't tell this computer's ports from others', so servers here
          // are reached through the proxy too.
          allow_domain: [...websites, ...THIS_COMPUTER],
          ...(process.platform === "linux"
            ? { listen_port: [0], listen_port_range: [[3000, 9999]] }
            : { open_port: [0] }),
        },
      }),
      // On macOS nono blocks the keychain, where gh and Git keep sign-ins, and
      // reading some folders; these rules come after its own and win.
      unsafe_macos_seatbelt_rules: [
        "(allow file-read*)",
        "(allow mach-lookup)",
      ],
      ...(state && { allow_parent_of_protected: true }),
    }),
  );
  const command = [
    nono,
    ...(state ? ["run", "--no-audit"] : ["wrap"]),
    "-s",
    "--no-diagnostics",
    "--profile",
    profile,
    ...(memory ? ["--memory", memory] : []),
    ...(processes ? ["--max-processes", String(processes)] : []),
    "--",
    "/bin/sh",
    "-c",
    takeOut(own.map(([name]) => name)),
    profile,
  ];
  // Without a temporary folder `nono run` deletes /dev/null at the end, if it may.
  const tmp = state && process.getuid!() === 0 ? '"$d"' : NO_TMP;
  const start = `/usr/bin/env -u PWD TMPDIR=${tmp} XDG_STATE_HOME="$d" "$@" ${command.map(shellQuote).join(" ")}`;
  // The kernel kills everything in a memory group at once, and nono exits with 137.
  const text = `The command used more than its ${memory} of memory, so all of it was stopped.`;
  const outside = state
    ? `trap : HUP INT QUIT TERM; d=${shellQuote(state)}/$$; /bin/mkdir -p "$d"; ${start}; code=$?; /bin/rm -rf "$d"; ${memory ? `[ $code != 137 ] || echo ${shellQuote(text)} >&2; ` : ""}exit $code`
    : `d=${NO_HOME}; exec ${start}`;
  return {
    argv: [
      ...(cores ? await onCores(cores) : []),
      "/bin/sh",
      "-c",
      `${HAND_ON} ${outside}`,
      "sh",
    ],
    env: {
      ...Object.fromEntries(own.map(([name, value]) => [carried(name), value])),
      HOME: NO_HOME,
      NONO_NO_UPDATE_CHECK: "1",
    },
  };
}

const PROXY = [
  ...["HTTP", "HTTPS", "ALL"].flatMap((name) => [
    `${name}_PROXY`,
    `${name.toLowerCase()}_proxy`,
  ]),
  "NODE_USE_ENV_PROXY",
];
/** `nono run` saves its arguments, so the command, with its tokens, goes through as variables. */
const HAND_ON = String.raw`n=0; c=; for a; do n=$((n+1)); c="$c \"RECURSE_ARG_$n=\${$n}\""; done; eval "set -- $c";`;
/** nono drops, changes and reads some variables, and names ending in _FD are removed, so a command's own go through as this. */
const carried = (name: string) => `RECURSE_ENV_${name}_`;
/** What nono starts with and what it adds, except its proxy. */
const NOT_FOR_COMMANDS =
  "HOME TMPDIR XDG_STATE_HOME PATH RUST_LOG BROWSER NO_PROXY no_proxy NONO_NO_UPDATE_CHECK NONO_CAP_FILE NONO_SUPERVISOR_PATH NONO_NO_PROXY NONO_PROXY_TOKEN";
/** Remove the profile ($0), take the command and its variables, `names` (never RECURSE_*_FD), back out and reset SIGPIPE. */
const takeOut = (names: string[]) =>
  String.raw`/bin/rm -f "$0"; n=1; c=; u=; while eval "[ \"\${RECURSE_ARG_$n+x}\" ]"; do c="$c \"\$RECURSE_ARG_$n\""; u="$u RECURSE_ARG_$n"; n=$((n+1)); done; eval "set -- $c"; unset $u ${NOT_FOR_COMMANDS}; /usr/bin/env --default-signal=PIPE /bin/sh -c : 2>/dev/null && set -- /usr/bin/env --default-signal=PIPE "$@"; for RECURSE_NAME_FD in ${names.join(" ")}; do eval "command export $RECURSE_NAME_FD=\"\$${carried("${RECURSE_NAME_FD}")}\"" 2>/dev/null; unset "${carried("${RECURSE_NAME_FD}")}"; done; exec "$@"`;

async function runs(
  argv: string[],
  env: Record<string, string>,
): Promise<boolean> {
  const run = Bun.spawn(argv, {
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  return (await run.exited) === 0;
}

/** Run on `count` of the cores this server may use, others for each command. */
async function onCores(count: number): Promise<string[]> {
  const status = await readFile("/proc/self/status", "utf8");
  const usable = /^Cpus_allowed_list:\s*(\S+)/m
    .exec(status)![1]!
    .split(",")
    .flatMap((range) => {
      const [from, to = from] = range.split("-").map(Number);
      return Array.from({ length: to! - from! + 1 }, (_, at) => from! + at);
    });
  if (count >= usable.length) return [];
  const chosen = usable.sort(() => Math.random() - 0.5).slice(0, count);
  return [Bun.which("taskset") ?? "taskset", "-c", chosen.join(",")];
}

/** Whether four busy programs on one core get no more than one core's time:
 * gVisor, for one, accepts the limit and ignores it. */
async function coresHold(): Promise<boolean> {
  const busy =
    "for n in 1 2 3 4; do (i=0; while [ $i -lt 100000 ]; do i=$((i+1)); done) & done; wait";
  const argv = await onCores(1);
  if (!argv.length) return true;
  if (!Bun.which("taskset")) return false;
  const started = performance.now();
  const run = Bun.spawn([...argv, "/bin/sh", "-c", busy], { stdin: "ignore" });
  await run.exited;
  const used = Number(run.resourceUsage()!.cpuTime.total) / 1000;
  return used / (performance.now() - started) < 1.3;
}

const known = new Map<string, Promise<boolean>>();
/** What `test` found; a failure is tested again the next time. */
async function works(
  name: string,
  test: () => Promise<boolean>,
): Promise<boolean> {
  const tested = known.get(name) ?? test();
  known.set(name, tested);
  let works = false;
  try {
    return (works = await tested);
  } finally {
    if (!works) known.delete(name);
  }
}

/** Fail with the reason if this computer can't keep one of `limits`. */
async function checkComputer(
  nono: string,
  { dataDir, env, websites, memory, processes, cores }: Command,
): Promise<void> {
  const proxy = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].find(
    (name) => env[name],
  );
  if (websites && proxy)
    throw new Error(
      `Limiting websites doesn't work behind another proxy (${proxy} is set).`,
    );
  if (process.platform === "darwin" && (memory || processes || cores))
    throw new Error(
      "Limits on memory, processes and cores don't work on a Mac.",
    );
  const starts = async (limits: Limits) => {
    const scratch = await mkdtemp(join(dataDir, "nono", "check-"));
    try {
      const command = { dataDir, scratch, folders: [], ...limits };
      const start = await wrap(nono, command);
      return await runs([...start.argv, "/bin/true"], start.env);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };
  if (websites && !(await works("websites", () => starts({ websites: [] }))))
    throw new Error(
      "Limiting websites doesn't work here: on Linux it needs version 6.7 or newer.",
    );
  const group = () => starts({ memory: "1G", processes: 500 });
  if ((memory || processes) && !(await works("group", group)))
    throw new Error(
      "Limits on memory and processes don't work here: Recurse has to run in a user's systemd session.",
    );
  if (cores && !(await works("cores", coresHold)))
    throw new Error(
      "Limits on cores don't work here: they need the program taskset and a system that obeys it.",
    );
}

/** Install nono and see it allow one write and stop another. */
async function check(dataDir: string, signal?: AbortSignal): Promise<string> {
  const store = join(dataDir, "nono");
  const nono = await install(store, signal);
  signal?.throwIfAborted();
  await sweepSandbox(dataDir);
  const scratch = await mkdtemp(join(store, "check-"));
  try {
    const inside = join(scratch, "inside");
    await mkdir(inside);
    const { argv, env } = await wrap(nono, {
      dataDir,
      scratch,
      folders: [inside],
    });
    // The second file shows that the command ran past the first write.
    const run = Bun.spawn(
      [...argv, "/bin/sh", "-c", "echo a > ../out; echo a > in"],
      {
        cwd: inside,
        env,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        signal,
      },
    );
    const said = await new Response(run.stderr).text();
    await run.exited;
    if (!(await Bun.file(join(inside, "in")).exists()))
      throw unavailable(said.trim().split("\n").at(-1) || "it can't start.");
    if (await Bun.file(join(scratch, "out")).exists())
      throw unavailable("it doesn't stop writes here.");
    return nono;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const ready = new Map<string, Promise<string>>();

/** The working nono for this data folder; checked once per server start, and
 * again when its file is gone. */
export async function prepareSandbox(
  dataDir: string,
  signal?: AbortSignal,
): Promise<string> {
  const store = join(dataDir, "nono");
  const known = ready.get(store);
  if (known) {
    const nono = await known;
    if (await Bun.file(nono).exists()) return nono;
    if (ready.get(store) !== known) return prepareSandbox(dataDir, signal);
  }
  const checking = check(dataDir, signal);
  ready.set(store, checking);
  checking.catch(() => ready.delete(store));
  return checking;
}

const REFUSED =
  /permission denied(?! \(publickey)|readonly database|operation not permitted|read-only file system|\bE(?:ACCES|PERM|ROFS)\b/i;
const WEBSITE_REFUSED =
  /not in the allowlist|CONNECT tunnel failed, response 403|Proxy CONNECT aborted/;
/** Whether a line with a 403 names a website that isn't in `websites`. */
const refusedWebsite = (output: string, websites: readonly string[]) =>
  (output.match(/^.*\b403\b.*$/gm) ?? []).some((line) =>
    Array.from(line.matchAll(/\bhttps?:\/\/([\w.-]+)/gi)).some(
      ([, host]) =>
        !opens([...websites, ...THIS_COMPUTER], host!.toLowerCase()),
    ),
  );
const TOO_MANY = /resource temporarily unavailable|cannot fork|\bEAGAIN\b/i;

export const nonoSandbox: Sandbox = async (command) => {
  const { dataDir, websites, processes, env, signal } = command;
  const preparing = prepareSandbox(dataDir);
  const nono = await (signal ? abortable(preparing, signal) : preparing);
  await checkComputer(nono, command);
  const ssh = `'ProxyCommand=bash "${join(import.meta.dir, "ssh_proxy.sh")}" %h %p'`;
  const own = websites
    ? {
        ...Object.fromEntries(
          Object.entries(env).filter(
            ([name]) => !PROXY.includes(name) && !/^no_proxy$/i.test(name),
          ),
        ),
        // Git adds "$@" and gives either one to a shell.
        GIT_SSH_COMMAND: env.GIT_SSH_COMMAND
          ? `${env.GIT_SSH_COMMAND} -o ${ssh}`
          : String.raw`sh -c "$(git config core.sshCommand || echo ssh) -o \"\$0\" \"\$@\"" ${ssh}`,
        GIT_SSH_VARIANT: "ssh",
      }
    : env;
  return {
    ...(await wrap(nono, command, own)),
    refusal(output) {
      const denied = REFUSED.test(output);
      return [
        ...(denied ? (["folders"] as const) : []),
        ...(websites &&
        (denied ||
          WEBSITE_REFUSED.test(output) ||
          refusedWebsite(output, websites))
          ? (["websites"] as const)
          : []),
        ...(processes && TOO_MANY.test(output) ? (["processes"] as const) : []),
      ];
    },
  };
};
