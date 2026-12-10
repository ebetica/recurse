// Operator sign-in for command-line tools (`./recurse environment`,
// `./recurse api-key`). It signs in through POST /login and keeps the session
// cookie only in memory; the password comes from a file or the terminal, never
// argv or the environment, which other processes can read.
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

/** A refusal the CLI prints as one line on stderr before exiting 1. */
export class Failure extends Error {}

/** Splits argv into flags (those in `valued` take a value) and words. */
export function parseArgs(argv: readonly string[], valued: readonly string[]) {
  const flags: Record<string, string> = {};
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") flags.help = "1";
    else if (valued.includes(arg)) {
      const value = argv[++i];
      if (value === undefined) throw new Failure(`${arg} needs a value`);
      flags[arg] = value;
    } else if (arg.startsWith("-")) throw new Failure(`unknown option ${arg}`);
    else words.push(arg);
  }
  return { flags, words };
}

/** The flags every operator CLI accepts, with their --help lines. */
export const SIGN_IN_FLAGS = ["--server", "--password-file", "--code"];
export const SIGN_IN_USAGE = `  --server URL       default: http://127.0.0.1:<port> from server.json in
                     $CHAT_DATA_DIR, else ./.recurse-data in this checkout;
                     for a ./recurse <target> instance set CHAT_DATA_DIR to
                     its data folder or pass --server
  --password-file F  operator password, in a file only you can read;
                     else asked on the terminal. Not needed when no
                     operator password is set.
  --code CODE        two-factor code, when two-factor sign-in is on`;

const callerPath = (path: string) =>
  resolve(process.env.RECURSE_CALLER_CWD ?? process.cwd(), path);

async function defaultServer(): Promise<string> {
  const data = resolve(process.env.CHAT_DATA_DIR ?? ".recurse-data");
  try {
    const { port } = JSON.parse(await readFile(`${data}/server.json`, "utf8"));
    if (port) return `http://127.0.0.1:${port}`;
  } catch {}
  throw new Failure(
    `no running instance found: ${data}/server.json is missing; set CHAT_DATA_DIR=<data folder> or pass --server URL`,
  );
}

/** Reads a password typed on the terminal without echoing it. */
async function prompt(): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY)
    throw new Failure("operator password required: pass --password-file F");
  process.stderr.write("Operator password: ");
  input.setRawMode(true);
  input.resume();
  let typed = "";
  try {
    for await (const chunk of input) {
      for (const char of String(chunk)) {
        if (char === "\u0003") throw new Failure("cancelled");
        if (char === "\r" || char === "\n") return typed;
        typed = char === "\u007f" ? typed.slice(0, -1) : typed + char;
      }
    }
    return typed;
  } finally {
    input.setRawMode(false);
    input.pause();
    process.stderr.write("\n");
  }
}

/** A secret file's contents; refuses files other users can read. */
export async function secret(file: string): Promise<string> {
  const path = callerPath(file);
  if (((await stat(path)).mode & 0o077) !== 0)
    throw new Failure(`${file} is readable by others; chmod 600 it`);
  return (await readFile(path, "utf8")).replace(/\r?\n$/, "");
}

/** The server URL from --server or server.json; plain http only locally. */
export async function serverUrl(
  flags: Record<string, string>,
): Promise<string> {
  const server = flags["--server"] ?? (await defaultServer());
  const url = new URL(server);
  if (
    url.protocol === "http:" &&
    !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
  )
    throw new Failure("--server must use https unless it is this computer");
  return server;
}

/**
 * The session cookie, or none when `probe` (an operator-only path) answers
 * without asking for sign-in, i.e. the server has no operator password.
 */
export async function signIn(
  server: string,
  flags: Record<string, string>,
  probe: string,
): Promise<string | null> {
  if ((await fetch(`${server}${probe}`)).status !== 401) return null;
  const form = new URLSearchParams({
    password: flags["--password-file"]
      ? await secret(flags["--password-file"])
      : await prompt(),
    code: flags["--code"] ?? "",
  });
  const answer = await fetch(`${server}/login`, {
    method: "POST",
    body: form,
    redirect: "manual",
  });
  const cookie = answer.headers.get("set-cookie")?.split(";")[0];
  if (answer.status !== 303 || !cookie)
    throw new Failure(
      answer.status === 429
        ? "too many sign-in attempts; try again later"
        : "sign-in refused: wrong password or code",
    );
  return cookie;
}

/** One JSON request with the session cookie. */
export async function request(
  server: string,
  cookie: string | null,
  method: string,
  path: string,
  body?: object,
): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (cookie) headers.cookie = cookie;
  const response = await fetch(`${server}${path}`, {
    method,
    headers,
    body: body && JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  return { ok: response.ok, data };
}

/** Runs a CLI: prints its result as one JSON line, or the failure and exits 1. */
export async function main(run: () => Promise<unknown>): Promise<void> {
  try {
    console.log(JSON.stringify(await run()));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
