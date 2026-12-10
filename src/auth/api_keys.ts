// Agent-tree API keys: v1 access pinned to one top-level agent's subtree.
// A key is never the operator; its messages use the service origin. The file
// holds digests and is re-read per request, so revocation is immediate; any
// future waiting v1 route must re-check the key on every wake. See README.md.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { storedPermissions } from "../permissions";
import { PrivateJsonFile } from "./private_json";

const MAX_KEYS = 100;
const NAME = /^[A-Za-z0-9._-]{1,32}$/;
const POSTS_PER_MINUTE = 120;
const CREATES_PER_MINUTE = 20;
const DEFAULT_MAX_AGENTS = 50;
export const validMaxAgents = (n: unknown): n is number =>
  Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1000;
export const API_KEY_PREFIX = "recurse-api_";
const BEARER = /^Bearer recurse-api_([a-f0-9]{16})_([a-f0-9]{64})$/;
export const validApiKeyName = (name: unknown): name is string =>
  typeof name === "string" && NAME.test(name);

interface ApiKeyScope {
  agents: string;
  root_created: number;
}

interface KeyRecord {
  id: string;
  name: string;
  sha256: string;
  scope: ApiKeyScope;
  /** Live agents the key's subtree may hold for creates; absent means 50. */
  max_agents?: number;
  created: number;
  last_used: number | null;
  last_client: string | null;
}

export interface ApiKey {
  id: string;
  name: string;
  scope: ApiKeyScope;
  max_agents: number;
}

const validRow = (r: Record<string, unknown> | null): boolean =>
  !!r &&
  typeof r.id === "string" &&
  /^[a-f0-9]{16}$/.test(r.id) &&
  validApiKeyName(r.name) &&
  typeof r.sha256 === "string" &&
  /^[a-f0-9]{64}$/.test(r.sha256) &&
  !!r.scope &&
  typeof r.scope === "object" &&
  typeof (r.scope as Record<string, unknown>).agents === "string" &&
  Number.isFinite((r.scope as Record<string, unknown>).root_created) &&
  (r.max_agents === undefined || validMaxAgents(r.max_agents)) &&
  Number.isFinite(r.created) &&
  (r.last_used === null || Number.isFinite(r.last_used)) &&
  (r.last_client === null || typeof r.last_client === "string");

export class ApiKeys {
  readonly path: string;
  private readonly store: PrivateJsonFile<KeyRecord[]>;
  private readonly pending = new Set<string>();
  private readonly posts = new Map<string, number[]>();
  constructor(dataDir: string) {
    this.path = join(dataDir, "api-keys.json");
    this.store = new PrivateJsonFile(
      this.path,
      "API key store",
      () => [],
      (rows): rows is KeyRecord[] =>
        Array.isArray(rows) &&
        rows.every(validRow) &&
        new Set(rows.map((r) => r.id)).size === rows.length,
    );
  }

  private read(): Promise<KeyRecord[]> {
    return this.store.read();
  }

  private mutate<T>(work: (rows: KeyRecord[]) => T): Promise<T> {
    return this.store.mutate(work);
  }

  /** The secret appears only in this return value. Throws a RangeError. */
  async mint(
    name: string,
    scope: ApiKeyScope,
    maxAgents: number = DEFAULT_MAX_AGENTS,
  ) {
    const id = randomBytes(8).toString("hex");
    const secret = randomBytes(32).toString("hex");
    await this.mutate((rows) => {
      if (rows.some((r) => r.name === name))
        throw new RangeError("an API key with this name exists");
      if (rows.length >= MAX_KEYS) throw new RangeError("too many API keys");
      rows.push({
        id,
        name,
        sha256: createHash("sha256").update(secret).digest("hex"),
        scope,
        max_agents: maxAgents,
        created: Date.now() / 1000,
        last_used: null,
        last_client: null,
      });
    });
    return { id, name, key: `${API_KEY_PREFIX}${id}_${secret}` };
  }

  async list() {
    return (await this.read()).map(({ sha256: _, ...row }) => ({
      ...row,
      max_agents: row.max_agents ?? DEFAULT_MAX_AGENTS,
    }));
  }

  /** Whether the key is still stored; an unreadable store answers no. */
  async exists(id: string): Promise<boolean> {
    return (await this.read().catch(() => [])).some((r) => r.id === id);
  }

  /** Whether a key was removed. */
  revoke(id: string): Promise<boolean> {
    return this.mutate((rows) => {
      const at = rows.findIndex((r) => r.id === id);
      if (at >= 0) rows.splice(at, 1);
      return at >= 0;
    });
  }

  /** Unknown ids compare against random bytes, so both failures look alike. */
  async verify(authorization: string, client: string): Promise<ApiKey | null> {
    const match = BEARER.exec(authorization);
    if (!match) return null;
    let rows: KeyRecord[];
    try {
      rows = await this.read();
    } catch {
      return null;
    }
    const record = rows.find((r) => r.id === match[1]);
    const candidate = createHash("sha256").update(match[2]!).digest();
    const expected = record
      ? Buffer.from(record.sha256, "hex")
      : randomBytes(32);
    if (
      !timingSafeEqual(new Uint8Array(candidate), new Uint8Array(expected)) ||
      !record
    )
      return null;
    const stale = (row: KeyRecord) =>
      row.last_used === null || Date.now() / 1000 - row.last_used >= 60;
    if (stale(record) && !this.pending.has(record.id)) {
      this.pending.add(record.id);
      void this.mutate((current) => {
        const row = current.find((r) => r.id === record.id);
        if (row && stale(row)) {
          row.last_used = Date.now() / 1000;
          row.last_client = client.slice(0, 64);
        }
      })
        .catch(() => {})
        .finally(() => this.pending.delete(record.id));
    }
    return {
      id: record.id,
      name: record.name,
      scope: record.scope,
      max_agents: record.max_agents ?? DEFAULT_MAX_AGENTS,
    };
  }

  /** Seconds until this key may POST (or create) again; 0 records it. */
  retryAfter(id: string, kind: "post" | "create", now = Date.now()): number {
    const slot = `${kind}:${id}`;
    const limit = kind === "post" ? POSTS_PER_MINUTE : CREATES_PER_MINUTE;
    const recent = (this.posts.get(slot) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= limit) {
      this.posts.set(slot, recent);
      return Math.ceil((recent[0]! + 60_000 - now) / 1000);
    }
    recent.push(now);
    this.posts.set(slot, recent);
    return 0;
  }
}

/** The exact routes a key may call; everything else is refused before handlers. */
export function apiKeyAllowed(method: string, path: string): boolean {
  if (["GET", "HEAD"].includes(method))
    return /^\/api\/v1\/(version|schema|agents(?:\/[0-9A-Za-z_-]+(?:\/(?:idle|messages))?)?)$/.test(
      path,
    );
  return (
    method === "POST" &&
    (path === "/api/v1/agents" ||
      path === "/api/v1/agents/tags" ||
      /^\/api\/v1\/agents\/[0-9A-Za-z_-]+\/(messages|compact)$/.test(path))
  );
}

type Load = (id: string) => Record<string, unknown> | null;

/** Why the key is inert, or null; checked on every request, as at minting. */
export function inertReason(scope: ApiKeyScope, load: Load): string | null {
  const root = load(scope.agents);
  if (
    root === null ||
    root.created !== scope.root_created ||
    root.status === "deleting" ||
    !!root.reap_deferred
  )
    return "this key's agent was deleted";
  if (root.parent || root.side_of)
    return "this key's agent is no longer top-level";
  const { set } = storedPermissions(root.permissions);
  if (
    !(set.messages === "family" || set.messages === "tree") ||
    !(
      set.subagents === "none" ||
      (typeof set.subagents === "object" && set.subagents.remote === false)
    )
  )
    return "this key's agent must limit messages to family or tree and allow no remote subagents";
  return null;
}

/** Whether `id` reaches the key's root through stored parent links. */
export function inScope(scope: ApiKeyScope, id: string, load: Load): boolean {
  let current: string = id;
  for (let step = 0; step < 1000; step++) {
    const conv = load(current);
    if (conv === null || conv.side_of) return false;
    if (current === scope.agents) return true;
    if (typeof conv.parent !== "string" || !conv.parent) return false;
    current = conv.parent;
  }
  return false;
}
