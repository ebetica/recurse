// Share links let a visitor without the password into one agent's subtree or one published Artifact version.
// Only the secret's digest is stored; the guest cookie is signed with this
// file's own `cookie_key`, never the owner's key (rotating it signs out
// every guest). Re-read per request, so revocation applies at once.
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { join } from "node:path";
import { allowsTool, currentPermissions, listsPlugin } from "../permissions";
import { PrivateJsonFile } from "./private_json";

export const GUEST_COOKIE = "recurse_guest";
const MAX_LINKS = 200;
const COOKIE_MAX_AGE = 30 * 86400;
const ID = /^[a-f0-9]{16}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const COOKIE =
  /^g1\.([a-f0-9]{16})\.([a-f0-9]{16})\.(\d{1,12})\.([a-f0-9]{64})$/;
/** Link lifetimes the owner can pick, in days; null never expires. */
export const SHARE_LINK_DAYS = [1, 7, 30, null] as const;
export const validShareLinkLabel = (label: unknown): label is string =>
  typeof label === "string" &&
  label.trim() === label &&
  label.length >= 1 &&
  label.length <= 64 &&
  !/[\p{Cc}\p{Cf}]/u.test(label);

interface ShareScope {
  artifact?: { id: string; version: string; title: string };
  agents: string;
  root_created: number;
}

interface LinkRecord {
  id: string;
  sha256: string;
  label: string;
  kind: "tree" | "artifact";
  scope: ShareScope;
  can_message: boolean;
  expires: number | null;
  created: number;
  last_used: number | null;
}

export type ShareLink = Omit<LinkRecord, "sha256">;

interface Stored {
  cookie_key: string;
  links: LinkRecord[];
}

export interface GuestSession {
  link: ShareLink;
  guest_id: string;
}

type Load = (id: string) => Record<string, unknown> | null;

function validArtifact(value: unknown): boolean {
  const item = value as ShareScope["artifact"];
  return (
    !!item &&
    typeof item.title === "string" &&
    typeof item.id === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(item.id) &&
    typeof item.version === "string" &&
    /^[a-f0-9]{40}$/.test(item.version)
  );
}

const validLink = (r: Record<string, unknown> | null): boolean =>
  !!r &&
  typeof r.id === "string" &&
  ID.test(r.id) &&
  typeof r.sha256 === "string" &&
  HEX64.test(r.sha256) &&
  validShareLinkLabel(r.label) &&
  !!r.scope &&
  typeof r.scope === "object" &&
  typeof (r.scope as Record<string, unknown>).agents === "string" &&
  Number.isFinite((r.scope as Record<string, unknown>).root_created) &&
  (r.kind === "tree"
    ? !("artifact" in r.scope)
    : r.kind === "artifact" &&
      r.can_message === false &&
      "artifact" in r.scope &&
      validArtifact(r.scope.artifact)) &&
  typeof r.can_message === "boolean" &&
  (r.expires === null || Number.isFinite(r.expires)) &&
  Number.isFinite(r.created) &&
  (r.last_used === null || Number.isFinite(r.last_used));

const validStored = (value: unknown): value is Stored => {
  const v = value as Record<string, unknown> | null;
  return (
    !!v &&
    typeof v === "object" &&
    typeof v.cookie_key === "string" &&
    HEX64.test(v.cookie_key) &&
    Array.isArray(v.links) &&
    v.links.every(validLink) &&
    new Set(v.links.map((r: LinkRecord) => r.id)).size === v.links.length
  );
};

const digest = (text: string) => createHash("sha256").update(text).digest();
const sameBytes = (a: Buffer, b: Buffer) =>
  timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
const view = ({ sha256: _, ...link }: LinkRecord): ShareLink => link;

/** Whether the link works now: not expired, and its root is the same agent. */
export function linkLive(link: ShareLink, load: Load, now: number): boolean {
  if (link.expires !== null && link.expires <= now) return false;
  const root = load(link.scope.agents);
  return (
    root !== null &&
    root.created === link.scope.root_created &&
    root.status !== "deleting" &&
    !root.reap_deferred
  );
}

/** Why visitors may not message this agent (it reaches host files or shell), or null. */
export function guestUnsafeReason(
  conv: Record<string, unknown>,
): string | null {
  const { set } = currentPermissions(conv);
  const offHost =
    set.environments !== undefined && !set.environments.includes("local");
  const hostTools = ["read", "write", "edit", "grep", "find", "copy", "bash"];
  if (
    (set.messages === "family" || set.messages === "tree") &&
    set.subagents === "none" &&
    !listsPlugin(set) &&
    (offHost || !hostTools.some((tool) => allowsTool(set, tool)))
  )
    return null;
  return "a link that lets visitors message needs an agent whose permission set limits messages to family or tree, allows no subagents, lists no plugins, and either has no file or shell tools or excludes the local environment";
}

const ANIMALS = [
  "otter",
  "badger",
  "heron",
  "lynx",
  "marten",
  "osprey",
  "puffin",
  "quokka",
  "raven",
  "salmon",
  "tapir",
  "walrus",
  "yak",
  "zebra",
  "alpaca",
  "beaver",
  "bison",
  "camel",
  "coyote",
  "crane",
  "dingo",
  "eagle",
  "egret",
  "falcon",
  "ferret",
  "gecko",
  "gibbon",
  "gopher",
  "hare",
  "hedgehog",
  "ibex",
  "iguana",
  "jackal",
  "jaguar",
  "kestrel",
  "koala",
  "lemur",
  "llama",
  "magpie",
  "mink",
  "moose",
  "narwhal",
  "newt",
  "ocelot",
  "okapi",
  "panda",
  "pelican",
  "pika",
  "plover",
  "quail",
  "robin",
  "seal",
  "sloth",
  "stoat",
  "swift",
  "tern",
  "toucan",
  "turtle",
  "vole",
  "wombat",
  "wren",
  "finch",
  "orca",
  "dolphin",
];

/** A guest's display name when no sign-in proxy names them. */
export function guestName(guestId: string): string {
  return `anonymous ${ANIMALS[digest(guestId).readUInt8(0) % ANIMALS.length]}`;
}

export class ShareLinks {
  readonly path: string;
  private readonly store: PrivateJsonFile<Stored>;
  private readonly pending = new Set<string>();
  constructor(dataDir: string) {
    this.path = join(dataDir, "share-links.json");
    this.store = new PrivateJsonFile(
      this.path,
      "share link store",
      () => ({ cookie_key: randomBytes(32).toString("hex"), links: [] }),
      validStored,
    );
  }

  /** The secret appears only in this return value. Throws a RangeError. */
  async mint(
    label: string,
    scope: ShareScope,
    canMessage: boolean,
    expires: number | null,
  ): Promise<{ link: ShareLink; secret: string }> {
    const secret = randomBytes(32).toString("hex");
    const record: LinkRecord = {
      id: randomBytes(8).toString("hex"),
      sha256: digest(secret).toString("hex"),
      label,
      kind: scope.artifact === undefined ? "tree" : "artifact",
      scope,
      can_message: canMessage,
      expires,
      created: Date.now() / 1000,
      last_used: null,
    };
    await this.store.mutate((stored) => {
      if (stored.links.length >= MAX_LINKS)
        throw new RangeError("too many share links");
      stored.links.push(record);
    });
    return { link: view(record), secret };
  }

  async list(): Promise<ShareLink[]> {
    return (await this.store.read()).links.map(view);
  }

  /** Whether a link was removed. */
  revoke(id: string): Promise<boolean> {
    return this.store.mutate((stored) => {
      const at = stored.links.findIndex((r) => r.id === id);
      if (at >= 0) stored.links.splice(at, 1);
      return at >= 0;
    });
  }

  /**
   * The link this secret opens, or null. Unknown ids compare against random
   * bytes, so an unknown id and a wrong secret look alike.
   */
  async exchange(id: string, secret: string): Promise<ShareLink | null> {
    let stored: Stored;
    try {
      stored = await this.store.read();
    } catch {
      return null;
    }
    const record = stored.links.find((r) => r.id === id);
    const expected = record
      ? Buffer.from(record.sha256, "hex")
      : randomBytes(32);
    if (!sameBytes(digest(secret), expected) || !record) return null;
    const stale = (row: LinkRecord) =>
      row.last_used === null || Date.now() / 1000 - row.last_used >= 60;
    if (stale(record) && !this.pending.has(id)) {
      this.pending.add(id);
      void this.store
        .mutate((current) => {
          const row = current.links.find((r) => r.id === id);
          if (row && stale(row)) row.last_used = Date.now() / 1000;
        })
        .catch(() => {})
        .finally(() => this.pending.delete(id));
    }
    return view(record);
  }

  /** A signed guest cookie value and its Max-Age in seconds. */
  async cookie(
    link: ShareLink,
    guestId: string,
    now: number,
  ): Promise<{ value: string; maxAge: number }> {
    // Invariant: a live link was minted, so the file and its key are saved.
    const { cookie_key } = await this.store.read();
    const maxAge = Math.max(
      0,
      Math.floor(
        Math.min(
          COOKIE_MAX_AGE,
          link.expires === null ? COOKIE_MAX_AGE : link.expires - now,
        ),
      ),
    );
    const exp = Math.floor(now) + maxAge;
    const mac = sign(cookie_key, link.id, guestId, exp);
    return { value: `g1.${link.id}.${guestId}.${exp}.${mac}`, maxAge };
  }

  /**
   * The guest every cookie copy names, or null unless each copy verifies for
   * the same guest of a live link.
   */
  async verifyCookies(
    copies: readonly string[],
    load: Load,
    now: number,
  ): Promise<GuestSession | null> {
    let stored: Stored;
    try {
      stored = await this.store.read();
    } catch {
      return null;
    }
    let session: GuestSession | null = null;
    for (const copy of copies) {
      const match = COOKIE.exec(copy);
      if (!match) return null;
      const [, id, guestId, exp, mac] = match;
      const expected = Buffer.from(
        sign(stored.cookie_key, id!, guestId!, Number(exp)),
        "hex",
      );
      if (!sameBytes(Buffer.from(mac!, "hex"), expected)) return null;
      const record = stored.links.find((r) => r.id === id);
      if (!record || Number(exp) <= now) return null;
      const link = view(record);
      if (!linkLive(link, load, now)) return null;
      if (session && (session.link.id !== id || session.guest_id !== guestId))
        return null;
      session = { link, guest_id: guestId! };
    }
    return session;
  }
}

const sign = (key: string, id: string, guestId: string, exp: number) =>
  createHmac("sha256", new Uint8Array(Buffer.from(key, "hex")))
    .update(`g1|${id}|${guestId}|${exp}`)
    .digest("hex");
