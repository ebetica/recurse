// `recurse import`: plan (default) or apply one export archive while this
// instance's server is stopped. Ids are kept; any clash
// refuses the whole import.
import { createHash, randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { admitCopiedStore, SqliteWorker } from "../agents/durable";
import { AgentStore } from "../agents/storage";
import {
  agentTempLeaf,
  AGENT_TEMP_KEY_RE,
  deletionReceiptName,
  statePaths,
} from "../state_paths";
import { retirePath } from "../utils/trash-sweep";
import {
  assertPlainTree,
  CID_RE,
  FORMAT,
  FORMAT_VERSION,
  importTag,
  probeServerLock,
  run,
  SETTINGS_FILES,
  TransferError,
  type Manifest,
} from "./files";

const IMPORT_STAGING = ".import-staging";
/** Per-conversation note of the archive (manifest hash) that imported it. */
const MARKER = "imported-from.json";
const ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/u;
const TOP_LEVEL = new Set([
  "manifest.json",
  "conversations",
  "uploads",
  "memories",
  "hooks",
  "artifacts",
  "settings",
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

interface ImportOptions {
  dataDir: string;
  archive: string;
  apply: boolean;
  settings: boolean;
  log?: (line: string) => void;
  /** Runs before "artifact-fetch" and "record" steps; a throw acts as a crash. */
  step?: (name: string, id: string) => void;
}

export interface ImportPlan {
  source: string;
  tag: string;
  conversations: string[];
  clashes: string[];
  /** Ids whose record this same archive already wrote (rerun after a crash). */
  done: string[];
  hooks: string[];
  /** Clashing global memories and their new name (null: skipped). */
  renamedMemories: [string, string | null][];
  /** Settings files that replace this instance's (kept as *.before-import). */
  replacedSettings: string[];
  settings: string[];
  applied: boolean;
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new TransferError(`${what} is not valid JSON.`);
  }
}

async function exists(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null)) !== null;
}

function validManifest(value: unknown): value is Manifest {
  return (
    isRecord(value) &&
    value.format === FORMAT &&
    value.version === FORMAT_VERSION &&
    isRecord(value.source) &&
    typeof value.source.name === "string" &&
    Array.isArray(value.agents) &&
    value.agents.every(
      (a) => isRecord(a) && typeof a.id === "string" && CID_RE.test(a.id),
    )
  );
}

/** `<name>.imported-<source>.md` for a clashing global memory file. */
function renamedMemory(path: string, slug: string): string {
  const name = basename(path);
  const stem = name.endsWith(".md") ? name.slice(0, -3) : name;
  return join(dirname(path), `${stem}.${slug}.md`);
}

/** Read the plan; with `apply`, move the archive's data into this instance. */
export async function importInstance(
  options: ImportOptions,
): Promise<ImportPlan> {
  const { dataDir } = options;
  const archive = resolve(options.archive);
  const lock = await probeServerLock(dataDir, options.apply);
  if (!lock)
    throw new TransferError(
      "This instance's server is running. Stop it, then run recurse import again.",
    );
  const paths = statePaths(
    {
      ...process.env,
      CHAT_DATA_DIR: dataDir,
      RECURSE_ISOLATED_DATA_DIR: undefined,
    },
    dataDir,
  );
  let staging: string | null = null;
  try {
    const members = (await run(["tar", "-tf", archive]))
      .split("\n")
      .filter(Boolean);
    // Only files and folders: the verbose listing's first character is the
    // member type ("-" file, "d" folder; links and devices are refused).
    for (const line of (await run(["tar", "-tvf", archive])).split("\n"))
      if (line && line[0] !== "-" && line[0] !== "d")
        throw new TransferError(`Archive holds a link or device: ${line}`);
    for (const member of members) {
      const parts = member.replace(/\/$/u, "").split("/");
      if (
        member.startsWith("/") ||
        parts.some((part) => part === ".." || part === "." || part === "") ||
        !TOP_LEVEL.has(parts[0]!)
      )
        throw new TransferError(`Unexpected archive member: ${member}`);
    }
    const manifestText = await run(["tar", "-xOf", archive, "manifest.json"]);
    const manifest = parseJson(manifestText, "manifest.json");
    const archiveHash = createHash("sha256").update(manifestText).digest("hex");
    if (!validManifest(manifest))
      throw new TransferError(
        "manifest.json is not a recurse export manifest this version reads.",
      );
    const tag = importTag(manifest.source.name);
    const plan: ImportPlan = {
      source: manifest.source.name,
      tag,
      conversations: manifest.agents.map((a) => a.id),
      clashes: [],
      done: [],
      hooks: members.filter((m) => m.startsWith("hooks/") && !m.endsWith("/")),
      renamedMemories: [],
      settings: options.settings
        ? members.filter((m) => m.startsWith("settings/") && !m.endsWith("/"))
        : [],
      replacedSettings: [],
      applied: false,
    };
    for (const member of plan.settings)
      if (await exists(join(paths.CONFIG_DIR, basename(member))))
        plan.replacedSettings.push(basename(member));
    // An id clashes once its agent record exists, unless this archive wrote
    // it (its marker holds the manifest hash): a rerun after a crash finishes.
    // Deleted-bin entries never clash: a revive picks a new id then.
    for (const cid of plan.conversations) {
      if (!(await exists(join(dataDir, "agents", `${cid}.sqlite`)))) continue;
      const marker = await readFile(join(paths.CONV_DIR, cid, MARKER), "utf8")
        .then((text) => JSON.parse(text) as unknown)
        .catch(() => null);
      if (isRecord(marker) && marker.archive === archiveHash)
        plan.done.push(cid);
      else plan.clashes.push(cid);
    }
    for (const member of members) {
      if (!member.startsWith("memories/global/") || member.endsWith("/"))
        continue;
      if (await exists(join(dataDir, member)))
        plan.renamedMemories.push([
          member,
          (await exists(join(dataDir, renamedMemory(member, tag))))
            ? null
            : renamedMemory(member, tag),
        ]);
    }
    if (plan.clashes.length)
      throw Object.assign(
        new TransferError(
          `These ids already exist here, so nothing was imported: ${plan.clashes.join(", ")}`,
        ),
        { plan },
      );
    if (!options.apply) return plan;
    staging = join(dataDir, IMPORT_STAGING, randomBytes(16).toString("hex"));
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await run([
      "tar",
      "-xf",
      archive,
      "-C",
      staging,
      "--no-same-owner",
      "--no-same-permissions",
    ]);
    await assertPlainTree(staging);
    await applyImport(staging, plan, paths, archiveHash, options);
    plan.applied = true;
    return plan;
  } finally {
    if (staging) await retirePath(staging, paths.TRASH_DIR);
    await lock.close();
  }
}

/** Move one staged path into place unless something is already there. */
async function place(
  from: string,
  to: string,
  log: (line: string) => void,
): Promise<void> {
  if (!(await exists(from))) return;
  if (await exists(to)) {
    log(`Skipped ${to}: it already exists.`);
    return;
  }
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  await rename(from, to);
}

async function applyImport(
  staged: string,
  plan: ImportPlan,
  paths: ReturnType<typeof statePaths>,
  archiveHash: string,
  options: ImportOptions,
): Promise<void> {
  const { dataDir, settings } = options;
  const log = options.log ?? (() => {});
  const step = options.step ?? (() => {});
  const worker = new SqliteWorker();
  const agents = new AgentStore(join(dataDir, "agents"));
  const ids = new Set(plan.conversations);
  const now = Date.now() / 1000;
  const records = new Map<string, Record<string, unknown>>();
  try {
    // Check every store and record before anything moves into place.
    for (const cid of plan.conversations) {
      const from = join(staged, "conversations", cid);
      const record = parseJson(
        await readFile(join(from, "record.json"), "utf8"),
        `record.json of ${cid}`,
      );
      if (!isRecord(record))
        throw new TransferError(`record.json of ${cid} is not an object.`);
      records.set(cid, record);
      if (await exists(join(from, "session.sqlite")))
        await admitCopiedStore(worker, join(from, "session.sqlite")).catch(
          (error: unknown) => {
            throw new TransferError(`Store of ${cid}: ${String(error)}`);
          },
        );
    }
    for (const [cid, record] of records) {
      const from = join(staged, "conversations", cid);
      await mkdir(join(paths.CONV_DIR, cid), { recursive: true, mode: 0o700 });
      await writeFile(
        join(paths.CONV_DIR, cid, MARKER),
        JSON.stringify({ archive: archiveHash, source: plan.source }),
      );
      for (const file of ["session.sqlite", "transcript.txt"])
        await place(
          join(from, file),
          join(paths.CONV_DIR, cid, "durable", file),
          log,
        );
      const key = record.tmp_key;
      if (typeof key === "string" && AGENT_TEMP_KEY_RE.test(key))
        await place(
          join(staged, "uploads", cid),
          join(paths.AGENT_FILES_DIR, agentTempLeaf(paths, key), "uploads"),
          log,
        );
      await place(
        join(staged, "hooks", cid),
        join(dataDir, "hooks", "agents", cid),
        log,
      );
      for (const kind of ["agents", "trees"])
        await place(
          join(staged, "memories", kind, cid),
          join(dataDir, "memories", kind, cid),
          log,
        );
    }
    const owners = await readdir(join(staged, "artifacts")).catch(
      () => [] as string[],
    );
    for (const owner of owners.sort())
      if (CID_RE.test(owner))
        await importArtifacts(staged, owner, paths, log, step);
    const renamed = new Map(plan.renamedMemories);
    for (const member of await walk(
      join(staged, "memories", "global"),
      "memories/global",
    ))
      await place(
        join(staged, member),
        join(dataDir, renamed.get(member) ?? member),
        log,
      );
    if (settings)
      for (const file of SETTINGS_FILES) {
        const from = join(staged, "settings", file);
        if (!(await exists(from))) continue;
        const to = join(paths.CONFIG_DIR, file);
        await mkdir(paths.CONFIG_DIR, { recursive: true, mode: 0o700 });
        // Same bytes: a rerun already placed it. Otherwise back up to the
        // first free name, so no earlier backup or edit is ever lost.
        if (await exists(to)) {
          const [now, next] = await Promise.all(
            [to, from].map((path) => readFile(path, "utf8")),
          );
          if (now === next) continue;
          let backup = `${to}.before-import`;
          for (let n = 2; await exists(backup); n++)
            backup = `${to}.before-import.${n}`;
          await rename(to, backup);
          log(`Kept the previous ${file} as ${basename(backup)}.`);
        }
        await rename(from, to);
      }
    // Records last: a conversation appears only once its files are in place.
    for (const [cid, record] of records) {
      if (plan.done.includes(cid)) continue;
      step("record", cid);
      const parent =
        typeof record.parent === "string" && ids.has(record.parent)
          ? record.parent
          : null;
      const tags = isRecord(record.tags) ? { ...record.tags } : {};
      if (Object.keys(tags).length < 16)
        tags[plan.tag] = { at: now, by: "operator" };
      const {
        active_turn: _turn,
        status: _status,
        draft: _draft,
        ...rest
      } = record;
      agents.enqueueMetadata(cid, { ...rest, id: cid, parent, tags });
      if (!(await agents.flush(cid)))
        throw new TransferError(`Could not save the agent record of ${cid}.`);
    }
  } finally {
    await agents.dispose();
    await worker.close();
  }
}

async function walk(dir: string, prefix: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(
    () => [],
  ))
    if (entry.isDirectory())
      out.push(
        ...(await walk(join(dir, entry.name), `${prefix}/${entry.name}`)),
      );
    else if (entry.isFile()) out.push(`${prefix}/${entry.name}`);
  return out;
}

/** Rebuild each of `owner`'s Artifact repositories from its bundle, in
 * staging first so an interrupted apply never leaves a partial repository. */
async function importArtifacts(
  staged: string,
  owner: string,
  paths: ReturnType<typeof statePaths>,
  log: (line: string) => void,
  step: (name: string, id: string) => void,
): Promise<void> {
  const dir = join(staged, "artifacts", owner);
  for (const name of (await readdir(dir).catch(() => [] as string[])).sort()) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!ARTIFACT_ID_RE.test(id)) continue;
    const target = join(paths.ARTIFACTS_DIR, owner, id);
    const bundle = join(dir, `${id}.bundle`);
    if (
      await exists(join(paths.ARTIFACTS_DIR, owner, deletionReceiptName(id)))
    ) {
      log(
        `Skipped Artifact ${owner}/${id}: it was deleted here, so it stays deleted.`,
      );
      continue;
    }
    if (await exists(target)) {
      // A repository with no refs and no files where the archive has commits
      // is an earlier interrupted import: replace it.
      const refs = await run([
        "git",
        "-C",
        target,
        "for-each-ref",
        "--format=%(refname)",
      ]).catch(() => "");
      const files = (await readdir(target)).some((file) => file !== ".git");
      if (refs.trim() || files || !(await exists(bundle))) {
        log(`Skipped Artifact ${owner}/${id}: it already exists.`);
        continue;
      }
      await retirePath(target, paths.TRASH_DIR);
    }
    const repo = join(staged, "repos", owner, id);
    const meta = parseJson(await readFile(join(dir, name), "utf8"), name);
    await mkdir(repo, { recursive: true, mode: 0o700 });
    await run(["git", "init", "-q", repo]);
    const git = (...args: string[]) => run(["git", "-C", repo, ...args]);
    await git("config", "user.name", "recurse-artifacts");
    await git("config", "user.email", "recurse-artifacts@localhost");
    if (isRecord(meta) && typeof meta.title === "string")
      await git("config", "recurse.title", meta.title);
    if (await exists(bundle)) {
      step("artifact-fetch", `${owner}/${id}`);
      await git(
        "fetch",
        "-q",
        "--update-head-ok",
        bundle,
        "refs/heads/*:refs/heads/*",
        "refs/tags/*:refs/tags/*",
        "refs/recurse/*:refs/recurse/*",
      );
      const heads = (
        await git("for-each-ref", "--format=%(refname)", "refs/heads/")
      )
        .split("\n")
        .filter(Boolean);
      const head = heads.includes("refs/heads/master")
        ? "refs/heads/master"
        : heads[0];
      if (head) {
        await git("symbolic-ref", "HEAD", head);
        await git("reset", "-q", "--hard");
      }
    }
    await mkdir(join(paths.ARTIFACTS_DIR, owner), {
      recursive: true,
      mode: 0o700,
    });
    await rename(repo, target);
  }
}
