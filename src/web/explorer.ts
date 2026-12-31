// Folder reads and file views/saves via a pinned Worker with bounded pages
// (explorer_remote.ts for other environments): the owner's at any path, a
// guest's only inside the agent's folder. Search returns relative paths.
// Homes forward via the backend proxy (API 8+). Markdown saves warn.
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import {
  contentDisposition,
  inlineMediaType,
} from "../agents/runtime/attachments";

import {
  EXPLORER_EDIT_BYTES,
  EXPLORER_PAGE_SIZE,
  ExplorerIO,
  type ExplorerScope,
} from "./explorer_io";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Type } from "typebox";
import { point } from "../shared/extension_points";
import { plainNames, type RemoteExplorer } from "./explorer_remote";
import { agentMarked, isOwner } from "./request_auth";
import { guestOf } from "./request";
import {
  HttpError,
  jsonResponse,
  sendReply,
  type Exchange,
  type Router,
} from "./router";
import { rangedResponse } from "./static";

export const findFiles = point(
  "files.find",
  (_agent, cwd, query, signal) =>
    plainNames(new NodeExecutionEnv({ cwd }), cwd, query, signal),
  { schema: Type.Array(Type.String()) },
);

/** A publication opens on the environment it was published from. */
export const environmentOf = (ex: Exchange): string | undefined => {
  const environment = ex.query.machine;
  if (typeof environment !== "string" || !environment) return undefined;
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(environment))
    throw new HttpError(422, "invalid environment");
  return environment;
};

interface ExplorerRoutesDeps {
  /** The folder to start from on `environment` (default: the agent's own). */
  cwd(cid: string, environment?: string): Promise<string | null>;
  /** Reads on another environment (default: the agent's); null when local. */
  remote?(cid: string, environment?: string): RemoteExplorer | null;
  /** Why a guest may not change this agent's files now, or null. */
  guestWriteRefusal?(cid: string): string | null;
  search: typeof findFiles;
  signal?: AbortSignal;
}
const SAFE_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
};

/**
 * A file path outside the working folder becomes its parent folder and name;
 * inside it, a path relative to the folder.
 */
function locate(root: string, path: string): { root: string; path: string } {
  if (!path || path.includes("\0")) return { root, path };
  const target =
    path === "~" || path.startsWith("~/")
      ? resolve(process.env.HOME || homedir(), path.slice(2))
      : resolve(root, path);
  const inside = relative(root, target);
  if (inside !== ".." && !inside.startsWith("../") && !isAbsolute(inside))
    return { root, path: inside };
  return { root: dirname(target), path: basename(target) };
}

async function bodyText(request: Request): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > EXPLORER_EDIT_BYTES)
    throw new HttpError(413, "the file is too large to save here");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > EXPLORER_EDIT_BYTES)
      throw new HttpError(413, "the file is too large to save here");
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array(Buffer.concat(chunks)),
    );
  } catch {
    throw new HttpError(422, "the file text is not valid UTF-8");
  }
}

/** Register routes without indexing, opening a folder, or starting a Worker. */
export function registerExplorerRoutes(
  router: Router,
  deps: ExplorerRoutesDeps,
) {
  const io = new ExplorerIO(deps.signal);
  const searches = new Map<string, AbortController>();
  const scope = async (
    owner: string,
    path: string,
    guest: boolean,
    anywhere = false,
    write = false,
    environment?: string,
  ): Promise<ExplorerScope> => {
    if (guest) {
      if (environment) throw new HttpError(404, "file not found");
      return guestScope(owner, path, write);
    }
    const root = await deps.cwd(owner, environment);
    if (!root) throw new HttpError(404, "conversation not found");
    if (path.length > 4096) throw new HttpError(422, "file path is too long");
    if (path.includes("\0")) throw new HttpError(422, "invalid file path");
    if (
      (path === "~" || path.startsWith("~/")) &&
      deps.remote?.(owner, environment)
    )
      throw new HttpError(422, "home paths open only on the server");
    return {
      owner,
      ...(anywhere ? locate(root, path) : { root, path }),
    };
  };
  // Invariant: a guest stays inside the agent's folder (no home, absolute, `..`,
  // `.git` or symlinked-out paths, resolved where the agent works); saves follow
  // guest-message refusals. Locally a guest-safe agent can't swap a symlink
  // before the Worker's open; elsewhere any process sharing that OS user can.
  const guestScope = async (
    owner: string,
    path: string,
    write: boolean,
  ): Promise<ExplorerScope> => {
    const parts = path.split("/");
    if (
      path.length > 4096 ||
      path.includes("\0") ||
      path.startsWith("/") ||
      parts.some((part) => part === ".." || part === ".git" || part === "~")
    )
      throw new HttpError(404, "file not found");
    if (write) {
      const refusal = deps.guestWriteRefusal
        ? deps.guestWriteRefusal(owner)
        : "saving is unavailable";
      if (refusal !== null) throw new HttpError(403, refusal);
    }
    const root = await deps.cwd(owner);
    if (!root) throw new HttpError(404, "conversation not found");
    const remote = deps.remote?.(owner) ?? null;
    const real = (at: string) =>
      remote ? remote.realpath(at) : realpath(at).catch(() => null);
    const top = await real(root);
    if (top === null) throw new HttpError(404, "file not found");
    let probe = resolve(root, path);
    for (;;) {
      const found = await real(probe);
      if (found !== null) {
        const inside = relative(top, found);
        if (inside === ".." || inside.startsWith("../") || isAbsolute(inside))
          throw new HttpError(404, "file not found");
        break;
      }
      if (probe === root || dirname(probe) === probe) break;
      probe = dirname(probe);
    }
    return { owner, root, path };
  };
  const pathQuery = {
    path: { type: "str" as const },
    machine: { type: "str" as const },
  };
  const browse = (ex: Exchange, anywhere = false, write = false) => {
    if (
      !guestOf(ex) &&
      (agentMarked(ex) || !isOwner(ex, { allowBackendKey: true }))
    )
      throw new HttpError(403, "only the instance owner can browse files");
    return scope(
      ex.params.cid!,
      String(ex.query.path ?? ""),
      !!guestOf(ex),
      anywhere,
      write,
      environmentOf(ex),
    );
  };
  const pinned = <T extends object>(ex: Exchange, preview: T) => {
    const environment = environmentOf(ex);
    return environment ? { ...preview, machine: environment } : preview;
  };
  const safe = (data: unknown) => jsonResponse(data, 200, SAFE_HEADERS);
  const list = async (
    folder: ExplorerScope,
    signal: AbortSignal,
    page: { cursor?: string; limit?: number },
    environment?: string,
  ) => {
    const remote = deps.remote?.(folder.owner, environment);
    const scope = {
      ...folder,
      cursor: page.cursor,
      limit: Math.min(page.limit ?? EXPLORER_PAGE_SIZE, EXPLORER_PAGE_SIZE),
    };
    return remote ? remote.list(scope) : io.call("list", scope, signal);
  };
  router.api(
    "GET /api/conversations/{cid}/tree",
    async (ex) =>
      sendReply(
        ex,
        await list(
          await browse(ex),
          ex.request.signal,
          {
            cursor:
              typeof ex.query.cursor === "string" ? ex.query.cursor : undefined,
          },
          environmentOf(ex),
        ),
        safe,
      ),
    { query: { ...pathQuery, cursor: { type: "str" } } },
  );

  router.api(
    "GET /api/conversations/{cid}/tree/file",
    async (ex) => {
      const folder = await browse(ex, true);
      const offset = Number(ex.query.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new HttpError(422, "invalid file offset");
      const version =
        typeof ex.query.version === "string" ? ex.query.version : undefined;
      const remote = deps.remote?.(folder.owner, environmentOf(ex));
      if (remote)
        return sendReply(
          ex,
          pinned(ex, await remote.preview({ ...folder, offset })),
          safe,
        );
      return sendReply(
        ex,
        pinned(
          ex,
          await io.call(
            "preview",
            { ...folder, offset, version },
            ex.request.signal,
          ),
        ),
        safe,
      );
    },
    {
      query: {
        ...pathQuery,
        offset: { type: "int", default: 0 },
        version: { type: "str" },
      },
    },
  );

  const save = async (
    file: ExplorerScope,
    request: Request,
    canonicalPath: unknown,
    version: unknown,
    overwrite: boolean,
    environment?: string,
  ) => {
    if (
      typeof canonicalPath !== "string" ||
      !canonicalPath ||
      canonicalPath.length > 4096
    )
      throw new HttpError(422, "reopen the file before saving");
    const remote = deps.remote?.(file.owner, environment);
    const input = {
      ...file,
      text: await bodyText(request),
      canonicalPath,
      version: typeof version === "string" && version ? version : null,
      overwrite,
    };
    return remote ? remote.save(input) : io.call("save", input, request.signal);
  };
  router.api(
    "PUT /api/conversations/{cid}/tree/file",
    async (ex) =>
      sendReply(
        ex,
        pinned(
          ex,
          await save(
            await browse(ex, true, true),
            ex.request,
            ex.query.canonicalPath,
            ex.query.version,
            ex.query.overwrite === true,
            environmentOf(ex),
          ),
        ),
        safe,
      ),
    {
      query: {
        ...pathQuery,
        version: { type: "str" },
        overwrite: { type: "bool", default: false },
        canonicalPath: { type: "str" },
      },
    },
  );

  const search = async (
    folder: ExplorerScope,
    query: string,
    signal: AbortSignal,
    environment?: string,
  ) => {
    if (query.length > 128) throw new HttpError(422, "search is too long");
    const remote = deps.remote?.(folder.owner, environment);
    if (!remote) await io.call("admit", folder, signal);
    if (!query) return [];
    if (searches.size >= 16 && !searches.has(folder.owner))
      throw new HttpError(429, "too many file searches; try again shortly");
    searches.get(folder.owner)?.abort();
    const controller = new AbortController();
    searches.set(folder.owner, controller);
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) controller.abort();
    try {
      const found = remote
        ? await remote.search(folder.root, query, controller.signal)
        : await deps.search(
            folder.owner,
            folder.root,
            query,
            controller.signal,
          );
      if (controller.signal.aborted)
        throw new HttpError(499, "request cancelled");
      return found;
    } catch (error) {
      if (controller.signal.aborted)
        throw new HttpError(499, "request cancelled");
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "file search unavailable; try again");
    } finally {
      signal.removeEventListener("abort", abort);
      if (searches.get(folder.owner) === controller)
        searches.delete(folder.owner);
    }
  };
  router.api(
    "GET /api/conversations/{cid}/tree/search",
    async (ex) =>
      sendReply(
        ex,
        {
          results: await search(
            await browse(ex),
            String(ex.query.q ?? "").trim(),
            ex.request.signal,
            environmentOf(ex),
          ),
        },
        safe,
      ),
    { query: { q: { type: "str" }, ...pathQuery } },
  );

  const raw = async (
    folder: ExplorerScope,
    request: Request,
    mediaQuery?: unknown,
    environment?: string | null,
  ) => {
    // Invariant: `media=1` serves only allowlisted audio and video inline,
    // under the sandbox CSP and nosniff; every other file stays a download.
    const media = mediaQuery ? inlineMediaType(basename(folder.path)) : null;
    if (
      mediaQuery &&
      (mediaQuery !== "1" || !/^(?:audio|video)\//.test(media ?? ""))
    )
      throw new HttpError(415, "only audio and video files can play here");
    const remote =
      environment === null ? null : deps.remote?.(folder.owner, environment);
    const opened = remote
      ? await remote.download(folder)
      : await io.call("download", folder, request.signal);
    let closing: Promise<void> | undefined;
    const handle = remote
      ? {
          async read(
            buffer: Uint8Array,
            offset: number,
            length: number,
            position: number,
          ) {
            const bytes = await remote.read(
              folder.owner,
              opened.token,
              position,
              length,
            );
            buffer.set(bytes, offset);
            return { bytesRead: bytes.length };
          },
          close() {
            return (closing ??= remote
              .release(folder.owner, opened.token)
              .catch(() => undefined));
          },
        }
      : {
          async read(
            buffer: Uint8Array,
            offset: number,
            length: number,
            position: number,
          ) {
            const bytes = await io.call("read", {
              owner: folder.owner,
              token: opened.token,
              offset: position,
              length,
            });
            buffer.set(bytes, offset);
            return { bytesRead: bytes.length };
          },
          close() {
            return (closing ??= io
              .call("release", { owner: folder.owner, token: opened.token })
              .then(() => undefined));
          },
        };
    return rangedResponse(
      request,
      { handle, size: opened.size },
      {
        ...SAFE_HEADERS,
        "accept-ranges": "bytes",
        "content-length": String(opened.size),
        "content-type": media ?? "application/octet-stream",
        "content-disposition": contentDisposition(basename(opened.name)),
      },
    );
  };
  router.download(
    "GET /api/conversations/{cid}/tree/raw",
    async (ex) =>
      raw(
        await browse(ex, true),
        ex.request,
        ex.query.media,
        environmentOf(ex),
      ),
    {
      query: { ...pathQuery, media: { type: "str" } },
      longRunning: true,
    },
  );
  return { list, search, raw, save, scope, close: () => io.close() };
}
