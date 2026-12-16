// Never move the published ref backward on a save retry.
import { createHash, randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ARTIFACT_EDIT_MAX_BYTES as TEXT_LIMIT,
  ARTIFACT_WIRE_MAX_BYTES,
} from "../shared/artifacts";
import type { ApiReply } from "../shared/api";
import { imageIds, uploadImages, type ImageReader } from "./edit_images";
import {
  SLIDES_ENTRY,
  parseDeck,
  serializeDeck,
  uniqueElementIds,
} from "../shared/slides";
import { modelStep } from "../utils";
import {
  ArtifactConflict,
  ArtifactCorrupt,
  ArtifactInvalid,
  ArtifactLimit,
  ArtifactUnavailable,
  FULL_SHA_RE,
  artifactKind,
  blob,
  changed,
  context,
  decode,
  decodeStrict,
  git,
  head,
  isAncestor,
  openRepositoryWithHook,
  ownedBytes,
  pinRepositoryGitDir,
  publishRef,
  queueDocEdit,
  DRAFT_LIMIT,
  KEY,
  receipts,
  type Receipt,
  resolveVersion,
  safeRel,
  tree,
  withOwnerLock,
  writeFileAtomic,
  type ArtifactContext,
  type ResolvedContext,
} from "./store";

type Reply = ApiReply<"PUT /api/artifacts/{artifact_id}/edit">;
type Files = Record<string, string>;
type Request = {
  base: string;
  key: string;
  files: Files;
  images: string[];
  readImage: ImageReader;
};
const MAX_FILES = 16;
const DRAFT = "refs/recurse/drafts/";

function request({
  base,
  key,
  files,
  images,
  readImage,
}: {
  base: unknown;
  key: unknown;
  files: unknown;
  images?: unknown;
  readImage: ImageReader;
}): Request {
  if (
    typeof base !== "string" ||
    !FULL_SHA_RE.test(base) ||
    typeof key !== "string" ||
    !KEY.test(key) ||
    !files ||
    typeof files !== "object" ||
    Array.isArray(files)
  )
    throw new ArtifactInvalid(
      "expected a full base SHA, UUID key and text files",
    );
  const entries = Object.entries(files);
  if (!entries.length || entries.length > MAX_FILES)
    throw new ArtifactInvalid(`edit between 1 and ${MAX_FILES} files`);
  for (const [path, text] of entries) {
    if (
      safeRel(path) !== path ||
      (!path.endsWith(".md") &&
        !(path === SLIDES_ENTRY && entries.length === 1)) ||
      typeof text !== "string" ||
      text.includes("\0") ||
      !text.isWellFormed()
    )
      throw new ArtifactInvalid(
        "expected Markdown or slides.json and UTF-8 text",
      );
  }
  return {
    base,
    key,
    files: files as Files,
    images: imageIds(images, files as Files, MAX_FILES),
    readImage,
  };
}

function text(bytes: Uint8Array): string {
  try {
    const value = decodeStrict(bytes);
    if (!value.includes("\0")) return value;
  } catch {}
  throw new ArtifactInvalid("Markdown files must contain UTF-8 text");
}

type Document = {
  files: Files;
  modes: Record<string, string>;
  valid: (files: Files) => boolean;
};
async function document(
  ctx: ResolvedContext,
  repo: string,
  version: string,
  paths: string[],
): Promise<Document> {
  const rows = await tree(ctx, repo, version);
  const slides = paths[0] === SLIDES_ENTRY;
  if (artifactKind(rows) !== (slides ? "slides" : "document"))
    throw new ArtifactInvalid(
      "edit slides.json for Slides or Markdown files for a Doc",
    );
  const files: Files = {},
    modes: Record<string, string> = {};
  let left = TEXT_LIMIT;
  for (const path of paths) {
    const row = rows.find(([name]) => name === path);
    if (!row)
      throw new ArtifactInvalid("only existing Markdown files can be edited");
    const bytes = await blob(ctx, repo, row[1], left);
    left -= bytes.length;
    files[path] = text(ownedBytes(bytes));
    modes[path] = row[2];
  }
  return {
    files,
    modes,
    valid(candidate) {
      if (!slides) return true;
      try {
        parseDeck(
          candidate[SLIDES_ENTRY]!,
          new Set(rows.map(([path]) => path)),
        );
        return true;
      } catch {
        return false;
      }
    },
  };
}

async function temporary<T>(
  dir: string,
  values: (string | Uint8Array)[],
  work: (paths: string[]) => Promise<T>,
): Promise<T> {
  const paths: string[] = [];
  try {
    for (const value of values) {
      const path = join(dir, `edit-${randomUUID()}`);
      await writeFile(path, value, { flag: "wx", mode: 0o600 });
      paths.push(path);
    }
    return await work(paths);
  } finally {
    await Promise.all(paths.map((path) => unlink(path).catch(() => undefined)));
  }
}

async function commit(
  ctx: ResolvedContext,
  repo: string,
  dir: string,
  first: string,
  other: string | null,
  files: Files,
  modes: Document["modes"],
  message: string,
  images: Record<string, Uint8Array>,
  existing?: string | null,
) {
  const index = join(dir, `edit-index-${randomUUID()}`);
  const run = async (...args: string[]) =>
    decode(
      (await git(ctx, repo, args, { env: { GIT_INDEX_FILE: index } })).stdout,
    ).trim();
  try {
    await run("read-tree", first);
    for (const [path, value] of Object.entries({ ...files, ...images })) {
      const sha = await temporary(dir, [value], ([file]) =>
        run("hash-object", "-w", "--no-filters", file!),
      );
      if (images[path] && (await run("ls-files", "--", `:(literal)${path}`)))
        throw new ArtifactConflict("An image already exists at this path");
      await run(
        "update-index",
        "--add",
        "--cacheinfo",
        `${modes[path] ?? "100644"},${sha},${path}`,
      );
    }
    const expected = await run("write-tree");
    if (Object.keys(images).length)
      await tree(ctx, repo, expected, ARTIFACT_WIRE_MAX_BYTES);
    if (existing) {
      const raw = await run("cat-file", "commit", existing);
      const [headers, ...body] = raw.split("\n\n");
      if (body.join("\n\n") !== message)
        throw new ArtifactConflict("edit key was used for different text");
      if (headers!.startsWith(`tree ${expected}\nparent ${first}\nauthor `))
        return existing;
    }
    return await run(
      "commit-tree",
      expected,
      "-p",
      first,
      ...(other ? ["-p", other] : []),
      "-m",
      message,
    );
  } finally {
    await unlink(index).catch(() => undefined);
  }
}

function slideOrder(source: string) {
  try {
    const deck = parseDeck(source);
    uniqueElementIds(deck.slides);
    if (serializeDeck(deck) === source)
      return JSON.stringify(deck.slides.map((s) => s.id));
  } catch {}
  return null;
}

async function merge(
  ctx: ResolvedContext,
  repo: string,
  dir: string,
  base: Files,
  ours: Files,
  theirs: Files,
) {
  const files: Files = {};
  let left = TEXT_LIMIT;
  for (const name of Object.keys(ours)) {
    const inputs = [ours[name]!, base[name]!, theirs[name]!];
    let order: string | null = null;
    if (name === SLIDES_ENTRY) {
      if (base[name] === theirs[name]) return ours;
      order = slideOrder(base[name]!);
      if (
        !order ||
        slideOrder(ours[name]!) !== order ||
        slideOrder(theirs[name]!) !== order
      )
        return null;
    }
    const result = await temporary(dir, inputs, (paths) =>
      git(ctx, repo, ["merge-file", "-p", ...paths], {
        check: false,
        limit: TEXT_LIMIT * 3 + 65536,
      }),
    );
    if (result.returncode > 0 && result.returncode <= 127) return null;
    if (result.returncode !== 0) throw new ArtifactCorrupt("cannot merge Doc");
    left -= result.stdout.length;
    if (left < 0 && name === SLIDES_ENTRY) return null;
    if (left < 0) throw new ArtifactLimit("merged Markdown is too large");
    files[name] = text(result.stdout);
    if (order && slideOrder(files[name]) !== order) return null;
  }
  return files;
}

async function draftRef(ctx: ResolvedContext, repo: string, key: string) {
  const result = await git(
    ctx,
    repo,
    ["rev-parse", "--verify", "-q", `${DRAFT}${key}^{commit}`],
    { check: false },
  );
  if (result.returncode === 1) return null;
  const sha = decode(result.stdout).trim();
  if (result.returncode !== 0 || !FULL_SHA_RE.test(sha))
    throw new ArtifactCorrupt("cannot read draft");
  return sha;
}

async function validateBase(ctx: ResolvedContext, repo: string, base: string) {
  try {
    return await resolveVersion(ctx, repo, base);
  } catch (error) {
    if (!(error instanceof ArtifactInvalid)) throw error;
  }
  const result = await git(
    ctx,
    repo,
    [
      "show",
      "-s",
      "--format=%(trailers:key=Recurse-Edit-Key,valueonly)",
      `${base}^{commit}`,
    ],
    { check: false },
  );
  const key = decode(result.stdout).trim();
  if (
    result.returncode === 0 &&
    ((KEY.test(key) && (await draftRef(ctx, repo, key)) === base) ||
      (await isAncestor(ctx, repo, base, "HEAD")))
  )
    return base;
  throw new ArtifactInvalid("unknown Doc version or draft");
}

// A fast-forward can recreate a missing tracked file. Check both the index
// and the worktree on the edited paths before letting Git move the checkout.
async function advance(
  ctx: ResolvedContext,
  repo: string,
  current: string,
  version: string,
  paths: string[],
) {
  for (const flags of [["--cached"], []]) {
    const dirty = await git(
      ctx,
      repo,
      [
        "--literal-pathspecs",
        "diff",
        "--quiet",
        "--no-ext-diff",
        "--no-textconv",
        ...flags,
        current,
        "--",
        ...paths,
      ],
      { check: false },
    );
    if (dirty.returncode !== 0) return false;
  }
  const move = await git(
    ctx,
    repo,
    ["merge", "--ff-only", "--no-stat", "--no-overwrite-ignore", version],
    { check: false },
  );
  return move.returncode === 0;
}

async function save(
  ctx: ResolvedContext,
  repo: string,
  dir: string,
  owner: string,
  { key, base, files, images: ids, readImage }: Request,
): Promise<Reply> {
  const paths = Object.keys(files).sort();
  const digest = createHash("sha256")
    .update(JSON.stringify([base, paths.map((p) => [p, files[p]]), ...ids]))
    .digest("hex");
  const ledger = join(dir, "recurse-edits.json");
  const rows = await receipts(ledger);
  const prior = rows.find((row) => row.key === key);
  const read = (version: string) => document(ctx, repo, version, paths);
  if (prior && prior.digest !== digest)
    throw new ArtifactConflict("edit key was used for different text");
  const params = [key];
  if (prior?.state === "saved" || prior?.state === "conflict") {
    modelStep("ArtifactEdit", "SaveBegin", repo, { params });
    modelStep("ArtifactEdit", "SaveReplay", repo, {
      params,
      sha: prior.version,
    });
  }
  if (prior?.state === "saved")
    return {
      version: prior.version,
      draft: prior.draft,
      files: (await read(prior.version)).files,
    };
  // A matching receipt already validated this base, whose independent draft
  // ref may have aged out while the new draft still retains it as a parent.
  if (!prior) await validateBase(ctx, repo, base);
  const original = await read(base);
  const valid = original.valid(files);
  if (!valid) {
    // A retained deck can reference an image deleted at the new base.
    try {
      uniqueElementIds(parseDeck(files[SLIDES_ENTRY]!).slides);
    } catch (error) {
      throw new ArtifactInvalid(
        error instanceof Error ? error.message : "invalid slides.json",
      );
    }
  }
  const conflict = (draft: string, head: string, theirs: Files): Reply => ({
    conflict: true,
    draft,
    head,
    files: Object.fromEntries(
      paths.map((p) => [
        p,
        { base: original.files[p]!, ours: files[p]!, theirs: theirs[p]! },
      ]),
    ),
  });
  if (prior?.state === "conflict")
    return conflict(
      prior.draft,
      prior.version,
      (await read(prior.version)).files,
    );
  const images = await uploadImages(paths[0]!, ids, readImage);
  const ref = DRAFT + key;
  const existing = await draftRef(ctx, repo, key);
  modelStep("ArtifactEdit", "SaveBegin", repo, { params });
  const message = `Edit Doc\n\nRecurse-Edit-Key: ${key}\nRecurse-Edit-Digest: ${digest}`;
  const draft = await commit(
    ctx,
    repo,
    dir,
    base,
    null,
    files,
    original.modes,
    message,
    images,
    prior?.draft ?? existing,
  );
  const completed = rows.filter((row) => row.state === "saved");
  const pending = rows.filter(
    (row) => row.key !== key && row.state !== "saved",
  );
  const record = (state: Receipt["state"], version: string) =>
    writeFileAtomic(
      ctx,
      ledger,
      ownedBytes(
        Buffer.from(
          JSON.stringify([
            ...completed.slice(state === "saved" ? -63 : -64),
            ...pending,
            { key, digest, draft, version, state },
          ]),
        ),
      ),
    );
  if (!prior || existing !== draft) {
    const changes: string[] = [];
    if (pending.length >= DRAFT_LIMIT) {
      const oldest = pending.findIndex((row) => row.state !== "advancing");
      if (oldest < 0)
        throw new ArtifactConflict(
          "finish pending Doc saves before adding another draft",
        );
      pending.splice(oldest, 1);
    }
    // A transfer or crash can leave a draft ref without a local receipt.
    const refs = await git(ctx, repo, [
      "for-each-ref",
      "--format=%(refname:strip=3)",
      `--count=${DRAFT_LIMIT + 1}`,
      DRAFT + [8, 4, 4, 4, 12].map((n) => "[0-9a-f]".repeat(n)).join("-"),
    ]);
    const keys = decode(refs.stdout)
      .trim()
      .split("\n")
      .filter((id) => KEY.test(id) && id !== key);
    const retained = new Set(pending.map((row) => row.key));
    while (keys.length >= DRAFT_LIMIT) {
      const index = keys.findIndex((id) => !retained.has(id));
      if (index < 0)
        throw new ArtifactConflict(
          "finish pending Doc saves before adding another draft",
        );
      const [expired] = keys.splice(index, 1);
      changes.push(`delete ${DRAFT}${expired}`);
    }
    changes.push(`update ${ref} ${draft} ${existing ?? "0".repeat(40)}`);
    await git(ctx, repo, ["update-ref", "--no-deref", "--stdin"], {
      input: changes.join("\n") + "\n",
    });
    if (!existing) modelStep("ArtifactEdit", "SaveDraft", repo, { params });
  }
  if (!prior) await record("blocked", draft);
  const finish = async (version: string, result: Files): Promise<Reply> => {
    const pub = await publishRef(ctx, repo, version, undefined, {
      forwardOnly: true,
    });
    modelStep("ArtifactEdit", "SavePublish", repo, { params, sha: pub });
    await changed(ctx, owner);
    const saved = () => record("saved", version);
    if (paths[0] === SLIDES_ENTRY) await saved();
    else await queueDocEdit(ctx, owner, repo, version, pending, saved);
    await git(ctx, repo, ["update-ref", "--no-deref", "-d", ref, draft], {
      check: false,
    });
    modelStep("ArtifactEdit", "SaveDone", repo, { params, sha: version });
    return { version, draft, files: result };
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await head(ctx, repo);
    if (!current) throw new ArtifactConflict("Doc has no HEAD");
    if (
      prior?.state === "advancing" &&
      (await isAncestor(ctx, repo, draft, prior.version)) &&
      (await isAncestor(ctx, repo, prior.version, current))
    )
      return finish(prior.version, (await read(prior.version)).files);
    if (existing && (await isAncestor(ctx, repo, draft, current)))
      throw new ArtifactConflict("draft was already applied; refresh the Doc");
    modelStep("ArtifactEdit", "SaveMerge", repo, { params, sha: current });
    let version = draft,
      result = files;
    if (current !== base || !valid) {
      const latest = current === base ? original : await read(current);
      // A draft outside HEAD's history can supply conflict text, not a merge
      // base: Git would treat its missing edits as deletions by the agent.
      const merged =
        current !== base && (await isAncestor(ctx, repo, base, current))
          ? await merge(ctx, repo, dir, original.files, files, latest.files)
          : null;
      if (!merged || !latest.valid(merged)) {
        await record("conflict", current);
        modelStep("ArtifactEdit", "SaveConflict", repo, {
          params,
          sha: current,
        });
        return conflict(draft, current, latest.files);
      }
      result = merged;
      version = await commit(
        ctx,
        repo,
        dir,
        current,
        draft,
        result,
        latest.modes,
        "Merge Doc edit",
        images,
      );
    }
    await record("advancing", version);
    if (
      await advance(ctx, repo, current, version, [
        ...paths,
        ...Object.keys(images),
      ])
    ) {
      modelStep("ArtifactEdit", "SaveAdvance", repo, { params, sha: version });
      return finish(version, result);
    }
    if ((await head(ctx, repo)) !== current) {
      modelStep("ArtifactEdit", "SaveAdvance", repo, { params });
      continue;
    }
    await record("blocked", draft);
    modelStep("ArtifactEdit", "SaveBlocked", repo, { params });
    return { blocked: true, draft };
  }
  throw new ArtifactConflict("Doc is busy; retry the save");
}

export async function edit(
  value: ArtifactContext,
  owner: string,
  id: string,
  input: Parameters<typeof request>[0],
): Promise<Reply> {
  const ctx = context(value);
  if (ctx.onHome)
    throw new ArtifactUnavailable(
      "Doc editing is not available on a remote default environment yet",
    );
  const validated = request(input);
  const repo = await openRepositoryWithHook(ctx, owner, id);
  // The repository inode serializes browser saves. The separate owner lock
  // is taken only inside publishRef, never across the merge or an agent hook.
  return withOwnerLock(repo, async () => {
    const dir = await pinRepositoryGitDir(repo);
    try {
      return await save(ctx, repo, dir.path, owner, validated);
    } finally {
      await dir.close();
    }
  });
}
