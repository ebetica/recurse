// One path space for the current environment and one for attachment ids.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, link, lstat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ExecutionEnv, FileError } from "@earendil-works/pi-durable/env";
import {
  showFiles,
  shownPath,
  AttachmentError,
  DiskFull,
  type PartialUploads,
} from "../../agents/runtime/attachments";
import { LOCAL_ENVIRONMENT } from "../../shared/environment_label";
import {
  sandboxOn,
  writableFolders,
  agentFolders,
  allowsEnvironment,
  allowsTool,
  inFolders,
} from "../../permissions";
import type { registerExplorerRoutes } from "../explorer";
import type { registerFileRoutes } from "../files";
import type { CollectionSnapshot } from "../../agents/runtime/node_files";
import type { ConversationsRoutesDeps } from "../conversations";
import { guestOf, jsonDictBody } from "../request";
import { HttpError, type Exchange, type Router } from "../router";
import { resource, type Resources } from "./resources";
import { v1 } from "./agents";

interface Files extends Resources {
  explorer: ReturnType<typeof registerExplorerRoutes>;
  uploads: ReturnType<typeof registerFileRoutes>;
  parts: PartialUploads;
  reads: Pick<ConversationsRoutesDeps["reads"], "composeFilePage">;
  snapshot(id: string): CollectionSnapshot | null;
}

function fileError(error: FileError): never {
  throw new HttpError(error.code === "not_found" ? 404 : 422, error.message);
}

// Unlike ln, link never treats a newly appearing directory as a destination folder.
const publishExclusive = `link "$1" "$2" 2>/dev/null && exit 0
[ ! -e "$2" ] && [ ! -L "$2" ] || exit 17
set -C
{ cat "$1" || { rm -f "$2"; exit 1; }; } > "$2"`;

async function write(
  env: ExecutionEnv,
  path: string,
  body: ReadableStream<Uint8Array> | null,
  overwrite: boolean,
  local: boolean,
) {
  const temp = join(dirname(path), `.recurse-${randomUUID()}`);
  let moved = false;
  try {
    const created = await env.writeFile(temp, new Uint8Array(), context);
    if (!created.ok) fileError(created.error);
    for await (const chunk of body ?? []) {
      const added = await env.appendFile(temp, chunk, context);
      if (!added.ok) fileError(added.error);
    }
    const before = await env.fileInfo(path, context);
    if (!before.ok && before.error.code !== "not_found")
      fileError(before.error);
    if (!overwrite) {
      const exists = new HttpError(
        409,
        "A file with this name already exists.",
      );
      if (before.ok) throw exists;
      if (local) {
        try {
          await link(temp, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") throw exists;
          // copyFile removes a partial destination if copying fails.
          await copyFile(temp, path, constants.COPYFILE_EXCL).catch(
            (failure: NodeJS.ErrnoException) => {
              if (failure.code === "EEXIST") throw exists;
              throw new HttpError(422, "cannot create the file");
            },
          );
        }
      } else {
        const linked = await env.exec(
          ["sh", "-c", publishExclusive, "create", temp, path],
          undefined,
          context,
        );
        if (!linked.ok || linked.value.exitCode !== 0) {
          if (
            (linked.ok && linked.value.exitCode === 17) ||
            (await env.fileInfo(path, context)).ok
          )
            throw exists;
          throw new HttpError(422, "cannot create the file");
        }
      }
      return { ok: true as const };
    }
    if (before.ok) {
      if (before.value.kind !== "file")
        throw new HttpError(422, "not a regular file");
      if (local) {
        const info = await lstat(path);
        if (!info.isFile()) throw new HttpError(422, "not a regular file");
        await chmod(temp, info.mode & 0o7777);
      } else {
        const copied = await env.exec(
          ["chmod", "--reference=" + path, "--", temp],
          undefined,
          context,
        );
        if (!copied.ok || copied.value.exitCode !== 0)
          throw new HttpError(422, "cannot preserve the file permissions");
      }
    }
    const saved = await env.renameFile(temp, path, context);
    if (!saved.ok) fileError(saved.error);
    moved = true;
    return { ok: true as const };
  } finally {
    if (!moved) await env.remove(temp, { force: true }, context);
  }
}

function location(deps: Files, ex: Exchange, tool: string) {
  const target = resource(deps, ex, tool);
  const attachments = ex.query.in === "attachments";
  if (!attachments && ex.query.in != null)
    throw new HttpError(422, "in must be attachments or omitted");
  const path = ex.params.path;
  if (path !== undefined && (!path || path.includes("\0")))
    throw new HttpError(422, "invalid file path");
  if (
    tool === "write" &&
    path !== undefined &&
    path
      .replace(/^\//, "")
      .split("/")
      .some((part) => !part || part === "." || part === "..")
  )
    throw new HttpError(422, "invalid file path");
  return { ...target, attachments };
}
const place = { in: { type: "str" } } as const;
export function registerFiles(router: Router, deps: Files) {
  const { explorer, uploads } = deps;
  router.api(
    "GET /api/v1/agents/{id}/files",
    v1(async (ex) => {
      const { attachments, id } = location(deps, ex, "read");
      const query = String(ex.query.q ?? "").trim();
      if (attachments) {
        const [status, page] = await deps.reads.composeFilePage(
          id,
          typeof ex.query.cursor === "string" ? ex.query.cursor : null,
          ex.query.limit,
          (ex.query.generation ?? null) as number | null,
        );
        if (status !== 200 || !page)
          throw new HttpError(status === 400 ? 422 : status);
        return {
          files: page.files
            .filter((file) =>
              file.name.toLowerCase().includes(query.toLowerCase()),
            )
            .map((file) => ({
              name: file.name,
              path: file.id,
              type: "file" as const,
              ...("size" in file && typeof file.size === "number"
                ? { size: file.size }
                : {}),
            })),
          cursor: page.cursor,
          generation: page.generation,
          stale: page.stale,
        };
      }
      const folder = await explorer.scope(
        id,
        String(ex.query.path ?? ""),
        !!guestOf(ex),
      );
      const limit = Math.max(1, Number(ex.query.limit));
      if (!Number.isSafeInteger(limit))
        throw new HttpError(422, "limit is outside the safe range");
      const cursor =
        typeof ex.query.cursor === "string" ? ex.query.cursor : undefined;
      if (query) {
        const start = Number(cursor ?? 0);
        if (!Number.isSafeInteger(start) || start < 0)
          throw new HttpError(422, "invalid search cursor");
        const paths = await explorer.search(folder, query, ex.request.signal);
        const end = start + limit;
        return {
          files: paths
            .slice(start, end)
            .map((path) => ({ path, name: basename(path) })),
          cursor: end < paths.length ? String(end) : null,
        };
      }
      const page = await explorer.list(folder, ex.request.signal, {
        cursor,
        limit,
      });
      return {
        files: page.entries.map((entry) => ({
          ...entry,
          path: join(page.path, entry.name),
        })),
        cursor: page.cursor,
        root: page.root,
      };
    }),
    {
      query: {
        ...place,
        path: { type: "str" },
        q: { type: "str" },
        cursor: { type: "str" },
        limit: { type: "int", default: 1000 },
        generation: { type: "int" },
      },
    },
  );
  router.download(
    "GET /api/v1/agents/{id}/files/{path:path}",
    v1(async (ex) => {
      const { attachments, id, label, caller } = location(deps, ex, "read");
      const path = ex.params.path!;
      if (!attachments)
        return explorer.raw(
          await explorer.scope(id, path, !!guestOf(ex), true),
          ex.request,
        );
      const snapshot = deps.snapshot(id);
      const shown = snapshot && (await shownPath(snapshot, ex.params.path!));
      if (!shown) return uploads.attachment(id, path, ex.request);
      if (guestOf(ex)) throw new HttpError(404, "attachment not found");
      if (
        shown.label !== label &&
        caller &&
        !allowsEnvironment(
          caller.now.set,
          shown.label,
          deps.launcherOf(shown.label),
        )
      )
        throw new HttpError(404, "attachment not found");
      return explorer.raw(
        { owner: id, root: "/", path: shown.path.slice(1) },
        ex.request,
        undefined,
        shown.label === LOCAL_ENVIRONMENT ? null : shown.label,
      );
    }),
    { query: place, longRunning: true },
  );
  router.api(
    "PUT /api/v1/agents/{id}/files/{path:path}",
    v1(async (ex) => {
      const place = location(deps, ex, "write");
      const { attachments, id, label } = place;
      const path = ex.params.path!;
      const part =
        ex.query.upload != null ||
        ex.query.offset != null ||
        ex.query.size != null;
      const upload = part
        ? uploads.parsePart(String(ex.query.upload ?? ""), ex.query)
        : null;
      if (attachments) {
        if (
          !part &&
          (!ex.request.body || ex.request.headers.get("content-length") === "0")
        )
          throw new HttpError(422, "empty file");
        return upload
          ? uploads.uploadPart(id, null, path, ex.request, upload)
          : uploads.streamedUpload(id, null, path, ex.request);
      }
      const guest = !!guestOf(ex);
      const file = await explorer.scope(id, path, guest, true, true);
      const target = resolve(file.root, file.path);
      if (!guest) await writable(deps, place, target);
      if (
        guest ||
        ex.query.canonical_path != null ||
        ex.query.version != null
      ) {
        if (part)
          throw new HttpError(422, "parts cannot be used with an editor save");
        await explorer.save(
          file,
          ex.request,
          ex.query.canonical_path,
          ex.query.version,
          ex.query.overwrite === true,
        );
        return { ok: true as const };
      }
      const opened = await deps.durable.open(id);
      const { env } = await opened.files(label, opened.conversation.id);
      const overwrite = ex.query.overwrite !== false;
      const save = (
        body: ReadableStream<Uint8Array> | null,
        replace: boolean,
      ) => write(env, target, body, replace, label === LOCAL_ENVIRONMENT);
      if (!upload) return save(ex.request.body, overwrite);
      try {
        const result = await deps.parts.add(
          upload,
          ex.request.body ?? new Uint8Array(),
          path,
          { owner: id, label, path: target, overwrite },
          async (staged, replace) =>
            save(Bun.file(join(staged.dir, staged.tmp)).stream(), replace),
        );
        return typeof result.received === "number"
          ? { received: result.received }
          : { ok: true as const };
      } catch (error) {
        if (error instanceof AttachmentError)
          throw uploads.attachmentErrorResponse(error);
        if (error instanceof DiskFull) throw new HttpError(507, error.message);
        throw error;
      }
    }),
    {
      longRunning: true,
      query: {
        ...place,
        upload: { type: "str" },
        size: { type: "int" },
        offset: { type: "int" },
        version: { type: "str" },
        canonical_path: { type: "str" },
        overwrite: { type: "bool" },
      },
    },
  );
  router.api(
    "DELETE /api/v1/agents/{id}/files/{path:path}",
    v1(async (ex) => {
      const place = location(deps, ex, "write");
      const { id, label } = place;
      if (place.attachments) return uploads.remove(id, ex.params.path!);
      if (guestOf(ex)) throw new HttpError(403);
      const file = await explorer.scope(id, ex.params.path!, false, true, true);
      const target = resolve(file.root, file.path);
      await writable(deps, place, target);
      const opened = await deps.durable.open(id);
      const { env } = await opened.files(label, opened.conversation.id);
      const info = await env.fileInfo(target, context);
      if (!info.ok) fileError(info.error);
      if (info.value.kind === "directory")
        throw new HttpError(422, "not a file");
      const removed = await env.remove(target, {}, context);
      if (!removed.ok) fileError(removed.error);
      return { ok: true as const };
    }),
    { query: place },
  );
  registerShowFiles(router, deps);
}

export function registerShowFiles(router: Router, deps: Resources) {
  router.api(
    "POST /api/v1/agents/{id}/files/show",
    v1(async (ex) => {
      const { paths, name, call, publication } = await jsonDictBody(ex);
      if (
        (call !== undefined && (typeof call !== "string" || !call)) ||
        (publication !== undefined &&
          (typeof publication !== "string" ||
            !/^[0-9a-f]{32}$/.test(publication))) ||
        !Array.isArray(paths) ||
        !paths.length ||
        !paths.every((path) => typeof path === "string") ||
        (name !== undefined && (typeof name !== "string" || paths.length !== 1))
      )
        throw new HttpError(
          422,
          "provide paths and, for one file only, an optional name",
        );
      const { id, label, row } = resource(deps, ex, "publish");
      if (row.side_of)
        throw new HttpError(403, "a side conversation cannot publish files");
      const opened = await deps.durable.open(id);
      const { env, collection } = await opened.files(
        label,
        opened.conversation.id,
      );
      // Existing manifests require both ids, even for a Files-only publication.
      const run =
        publication ??
        (call
          ? createHash("sha256")
              .update(JSON.stringify([id, call, label, env.cwd, paths, name]))
              .digest("hex")
              .slice(0, 32)
          : randomUUID().replaceAll("-", ""));
      const files = await showFiles(
        collection,
        id,
        run,
        call ?? run,
        { paths, name },
        label,
        env,
      );
      return { files };
    }),
  );
}

async function writable(
  deps: Files,
  { row, label, caller }: ReturnType<typeof resource>,
  target: string,
) {
  if (!caller) return;
  if (!allowsTool(caller.now.set, "bash"))
    throw new HttpError(403, "use the write tool to check this path");
  if (label !== LOCAL_ENVIRONMENT || !sandboxOn(deps.config)) return;
  const folders = await writableFolders(
    agentFolders(deps.config.paths, row),
    caller.now.set,
  );
  if (
    !(await inFolders(folders, dirname(target))) ||
    !(await inFolders(folders, target))
  )
    throw new HttpError(
      403,
      "the file is outside the agent’s writable folders",
    );
}
