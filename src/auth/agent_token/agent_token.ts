// The per-agent token: what an agent's Recurse tools present to the local
// server instead of the operator's server.json token. The file identifies the caller until reap.
// This attributes requests; processes with the same Unix user can read it.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { link, mkdir, open, readFile, rm, unlink } from "node:fs/promises";
import { join } from "node:path";

export const AGENT_TOKEN_PREFIX = "rat_";
const TOKEN_RE = /^rat_[0-9a-f]{64}_([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/;

/** The agent's token file: `<data>/conversations/<cid>/.recurse/server.json`. */
export function agentTokenPath(dataDir: string, cid: string): string {
  return join(dataDir, "conversations", cid, ".recurse", "server.json");
}

function parsed(text: string): string | null {
  try {
    const value = (JSON.parse(text) as { token?: unknown }).token;
    return typeof value === "string" && TOKEN_RE.test(value) ? value : null;
  } catch {
    return null;
  }
}

/** The token in a token file's text, if it is `cid`'s (for Recurse tools). */
export function agentTokenIn(text: string, cid: string): string | null {
  const token = parsed(text);
  return token !== null && TOKEN_RE.exec(token)?.[1] === cid ? token : null;
}

/** The port and token in an environment's server file, if the token is `cid`'s. */
function environmentServerIn(
  text: string,
  cid: string,
): { port: number; token: string } | null {
  let port: unknown;
  try {
    port = (JSON.parse(text) as { port?: unknown }).port;
  } catch {
    return null;
  }
  const token = agentTokenIn(text, cid);
  return token !== null && Number.isInteger(port) && Number(port) > 0
    ? { port: Number(port), token }
    : null;
}

/**
 * An environment's port and the agent's token from `.recurse/server.json` in the
 * agent's folder there (`dir`) only, so a planted file can't redirect tools.
 */
export function findEnvironmentServer(
  cid: string,
  dir: string | undefined,
  read: (path: string) => string | null,
): { port: number; token: string } | null {
  if (!dir) return null;
  const text = read(join(dir, ".recurse", "server.json"));
  return text === null ? null : environmentServerIn(text, cid);
}

/** CHAT_DATA_DIR on an environment that is not home, which has no data folder. */
export const DATA_IS_ON_HOME = "/recurse-data-is-on-home";

/**
 * The home environment's label when this process runs on another environment
 * (CHAT_DATA_DIR is the placeholder), else null: local data paths don't exist.
 */
function homeWhenAway(env: NodeJS.ProcessEnv): string | null {
  if (env.CHAT_DATA_DIR !== DATA_IS_ON_HOME) return null;
  return env.RECURSE_HOME_ENVIRONMENT || "the home environment";
}

/**
 * The home label when this process can't make worktrees here: away from home
 * on a server too old to set WORKTREE_ROOT (the environment's data folder).
 */
export function worktreesUnavailable(env: NodeJS.ProcessEnv): string | null {
  return env.WORKTREE_ROOT ? null : homeWhenAway(env);
}

/** Why a worktree can't be made or used away from home. */
export function worktreeRefusal(home: string): string {
  return `Worktrees are only available on the home environment (${home}); run this there or use environment: ${home}`;
}

async function currentToken(path: string): Promise<string | null> {
  try {
    return parsed(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * The agent's token, minting it when absent. Concurrent callers agree: the
 * file is published with link(2), which never replaces an existing token.
 */
export async function ensureAgentToken(
  dataDir: string,
  cid: string,
): Promise<string> {
  const path = agentTokenPath(dataDir, cid);
  const existing = await currentToken(path);
  if (existing !== null) return existing;
  const dir = join(dataDir, "conversations", cid, ".recurse");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const token = `${AGENT_TOKEN_PREFIX}${randomBytes(32).toString("hex")}_${cid}`;
  const tmp = join(dir, `.${randomBytes(4).toString("hex")}.tmp`);
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.write(JSON.stringify({ token }));
  } finally {
    await handle.close();
  }
  try {
    await link(tmp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await unlink(tmp);
  }
  const published = await currentToken(path);
  if (published === null) throw new Error(`agent token unreadable: ${cid}`);
  return published;
}

/** Revoke the agent's token by deleting its file. */
export async function revokeAgentToken(
  dataDir: string,
  cid: string,
): Promise<void> {
  await rm(agentTokenPath(dataDir, cid), { force: true });
}

/** The agent a presented token belongs to, or null when invalid or revoked. */
export async function verifyAgentToken(
  dataDir: string,
  supplied: string,
  live: (cid: string) => boolean,
): Promise<string | null> {
  const cid = TOKEN_RE.exec(supplied)?.[1];
  if (cid === undefined || !live(cid)) return null;
  const stored = await currentToken(agentTokenPath(dataDir, cid));
  if (stored === null || stored.length !== supplied.length) return null;
  return timingSafeEqual(
    new Uint8Array(Buffer.from(stored)),
    new Uint8Array(Buffer.from(supplied)),
  )
    ? cid
    : null;
}

/**
 * Every string in `value` with the exact token masked. The token's alphabet
 * has nothing JSON or URL encoding changes, so one form covers them.
 */
export function maskAgentToken<T>(value: T, token: string): T {
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") return item.replaceAll(token, "[redacted]");
    if (Array.isArray(item)) return item.map(walk);
    if (item !== null && typeof item === "object")
      return Object.fromEntries(
        Object.entries(item).map(([key, entry]) => [key, walk(entry)]),
      );
    return item;
  };
  return walk(value) as T;
}
