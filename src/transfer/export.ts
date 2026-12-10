// `recurse export`: read one instance into a tar archive (see README.md).
// Reads only, and only while the server is stopped (it holds the stores
// open in SQLite EXCLUSIVE locking mode).
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SqliteWorker } from "../agents/durable";
import { AgentStore } from "../agents/storage";
import { agentTempLeaf, AGENT_TEMP_KEY_RE, statePaths } from "../state_paths";
import { readRelease, releaseLabel } from "../release";
import { retirePath } from "../utils/trash-sweep";
import {
  copyTree,
  FORMAT,
  FORMAT_VERSION,
  probeServerLock,
  run,
  SETTINGS_FILES,
  TransferError,
  type Manifest,
} from "./files";

/** Copy one store's committed state with `VACUUM INTO`; false if absent. */
async function vacuumInto(
  worker: SqliteWorker,
  source: string,
  destination: string,
): Promise<boolean> {
  if (!(await lstat(source).catch(() => null))?.isFile()) return false;
  const db = await worker.openDatabase(source);
  try {
    await db.run("VACUUM INTO ?", destination);
  } finally {
    await db.close();
  }
  return true;
}

async function exists(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null)) !== null;
}

async function names(dir: string): Promise<string[]> {
  return (await readdir(dir).catch(() => [] as string[]))
    .filter((n) => !n.startsWith("."))
    .sort();
}

interface ExportOptions {
  dataDir: string;
  out: string;
  name: string;
}

/** Write the archive and return its manifest. */
export async function exportInstance(
  options: ExportOptions,
): Promise<Manifest> {
  const { dataDir } = options;
  const paths = statePaths(
    {
      ...process.env,
      CHAT_DATA_DIR: dataDir,
      RECURSE_ISOLATED_DATA_DIR: undefined,
    },
    dataDir,
  );
  const out = resolve(options.out);
  const partial = `${out}.partial`;
  const lock = await probeServerLock(dataDir, true);
  if (!lock)
    throw new TransferError(
      "This instance's server is running. Stop it, then run recurse export again.",
    );
  const staging = join(
    dataDir,
    ".export-staging",
    randomBytes(16).toString("hex"),
  );
  const root = join(staging, "archive");
  const worker = new SqliteWorker();
  const agents = new AgentStore(join(dataDir, "agents"));
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const manifest: Manifest = {
      format: FORMAT,
      version: FORMAT_VERSION,
      source: {
        name: options.name,
        release: releaseLabel(await readRelease()),
      },
      created: Date.now() / 1000,
      agents: [],
      counts: {
        conversations: 0,
        memories: 0,
        artifacts: 0,
        uploads: 0,
        hooks: 0,
        settings: 0,
      },
    };
    const owners = new Set<string>();
    for (const cid of await agents.allAgentIds()) {
      const [record] = await agents.loadPersistedAgent(cid);
      if (!record) continue;
      const dir = join(root, "conversations", cid);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await vacuumInto(
        worker,
        join(paths.CONV_DIR, cid, "durable", "session.sqlite"),
        join(dir, "session.sqlite"),
      );
      await copyTree(
        join(paths.CONV_DIR, cid, "durable", "transcript.txt"),
        join(dir, "transcript.txt"),
      );
      await writeFile(join(dir, "record.json"), JSON.stringify(record));
      manifest.agents.push({
        id: cid,
        title: typeof record.title === "string" ? record.title : null,
        parent: typeof record.parent === "string" ? record.parent : null,
      });
      owners.add(cid);
      const key = record.tmp_key;
      if (typeof key === "string" && AGENT_TEMP_KEY_RE.test(key))
        manifest.counts.uploads! += (
          await copyTree(
            join(paths.AGENT_FILES_DIR, agentTempLeaf(paths, key), "uploads"),
            join(root, "uploads", cid),
          )
        ).length;
    }
    manifest.counts.conversations = manifest.agents.length;
    for (const cid of owners) {
      manifest.counts.memories! += (
        await copyTree(
          join(dataDir, "memories", "agents", cid),
          join(root, "memories", "agents", cid),
        )
      ).length;
      manifest.counts.memories! += (
        await copyTree(
          join(dataDir, "memories", "trees", cid),
          join(root, "memories", "trees", cid),
        )
      ).length;
      manifest.counts.hooks! += (
        await copyTree(
          join(dataDir, "hooks", "agents", cid),
          join(root, "hooks", cid),
        )
      ).length;
      for (const artifact of await names(join(paths.ARTIFACTS_DIR, cid))) {
        const repo = join(paths.ARTIFACTS_DIR, cid, artifact);
        if (!(await exists(join(repo, ".git")))) continue;
        const dir = join(root, "artifacts", cid);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const title = await run([
          "git",
          "-C",
          repo,
          "config",
          "--get",
          "recurse.title",
        ]).catch(() => "");
        const refs = (
          await run(["git", "-C", repo, "for-each-ref", "--format=%(refname)"])
        ).trim();
        if (refs)
          await run([
            "git",
            "-C",
            repo,
            "bundle",
            "create",
            join(dir, `${artifact}.bundle`),
            "--all",
          ]);
        await writeFile(
          join(dir, `${artifact}.json`),
          JSON.stringify({ title: title.trim() || null }),
        );
        manifest.counts.artifacts! += 1;
      }
    }
    manifest.counts.memories! += (
      await copyTree(
        join(dataDir, "memories", "global"),
        join(root, "memories", "global"),
      )
    ).length;
    for (const file of SETTINGS_FILES)
      manifest.counts.settings! += (
        await copyTree(
          join(paths.CONFIG_DIR, file),
          join(root, "settings", file),
        )
      ).length;
    await writeFile(
      join(root, "manifest.json"),
      JSON.stringify(manifest, null, 2),
    );
    await run([
      "tar",
      "-cf",
      partial,
      "-C",
      root,
      ...(await readdir(root)).sort(),
    ]);
    await rename(partial, out);
    return manifest;
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  } finally {
    await worker.close();
    await agents.dispose();
    await retirePath(staging, paths.TRASH_DIR);
    await lock.close();
  }
}
