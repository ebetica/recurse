// Folder reads and file views/saves via a pinned Worker with bounded pages
// (explorer_remote.ts for other environments): the operator's at any path, a
// guest's only inside the agent's folder. Search returns fff's page as is.
// Homes forward via the backend proxy (API 8+). Markdown saves warn.
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { inlineMediaType } from "../agents/runtime/attachments";
import { contentDisposition } from "../agents/runtime/attachments/published";
import type { FileNameSearch } from "../extensions/extra/fff/fff_worker";
import {
  EXPLORER_EDIT_BYTES,
  ExplorerIO,
  type ExplorerScope,
} from "./explorer_io";
import type { RemoteExplorer } from "./explorer_remote";
import { agentMarked, isOperator } from "./request_auth";
import { guestOf } from "./request";
import {
  HttpError,
  jsonResponse,
  sendReply,
  type Exchange,
  type Router,
} from "./router";
import { rangedResponse } from "./static";

interface ExplorerRoutesDeps {
  /** The folder to start from on `environment` (default: the agent's own). */
  cwd(cid: string, environment?: string): Promise<string | null>;
  /** Reads on another environment (default: the agent's); null when local. */
  remote?(cid: string, environment?: string): RemoteExplorer | null;
  /** Why a guest may not change this agent's files now, or null. */
  guestWriteRefusal?(cid: string): string | null;
  search(
    cid: string,
    cwd: string,
    query: string,
    signal: AbortSignal,
  ): Promise<FileNameSearch>;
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

async function bodyText(ex: Exchange): Promise<string> {
  const declared = Number(ex.request.headers.get("content-length") ?? 0);
  if (declared > EXPLORER_EDIT_BYTES)
    throw new HttpError(413, "the file is too large to save here");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of ex.request.body ?? []) {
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
): ExplorerIO {
  const io = new ExplorerIO(deps.signal);
  const searches = new Map<string, AbortController>();
  const scope = async (
    ex: Exchange,
    anywhere = false,
    write = false,
  ): Promise<ExplorerScope> => {
    if (guestOf(ex)) return await guestScope(ex, write);
    if (agentMarked(ex) || !isOperator(ex, { allowBackendKey: true }))
      throw new HttpError(403, "only the operator can browse files");
    const owner = ex.params.cid!;
    const root = await deps.cwd(owner, environmentOf(ex));
    if (!root) throw new HttpError(404, "conversation not found");
    const path = typeof ex.query.path === "string" ? ex.query.path : "";
    if (path.length > 4096) throw new HttpError(422, "file path is too long");
    if (path.includes("\0")) throw new HttpError(422, "invalid file path");
    if (
      (path === "~" || path.startsWith("~/")) &&
      deps.remote?.(owner, environmentOf(ex))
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
    ex: Exchange,
    write: boolean,
  ): Promise<ExplorerScope> => {
    const owner = ex.params.cid!;
    const path = typeof ex.query.path === "string" ? ex.query.path : "";
    const parts = path.split("/");
    if (
      ex.query.machine ||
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
  /** A publication opens on the environment it was published from. */
  const environmentOf = (ex: Exchange): string | undefined => {
    const environment = ex.query.machine;
    if (typeof environment !== "string" || !environment) return undefined;
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(environment))
      throw new HttpError(422, "invalid environment");
    return environment;
  };
  const pinned = <T extends object>(ex: Exchange, preview: T) => {
    const environment = environmentOf(ex);
    return environment ? { ...preview, machine: environment } : preview;
  };
  const safe = (data: unknown) => jsonResponse(data, 200, SAFE_HEADERS);
  router.api(
    "GET /api/conversations/{cid}/tree",
    async (ex) => {
      const folder = await scope(ex);
      const cursor =
        typeof ex.query.cursor === "string" ? ex.query.cursor : undefined;
      const remote = deps.remote?.(folder.owner, environmentOf(ex));
      return sendReply(
        ex,
        remote
          ? await remote.list({ ...folder, cursor })
          : await io.call("list", { ...folder, cursor }, ex.request.signal),
        safe,
      );
    },
    { query: { ...pathQuery, cursor: { type: "str" } } },
  );

  router.api(
    "GET /api/conversations/{cid}/tree/file",
    async (ex) => {
      const folder = await scope(ex, true);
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

  router.api(
    "PUT /api/conversations/{cid}/tree/file",
    async (ex) => {
      const file = await scope(ex, true, true);
      const remote = deps.remote?.(file.owner, environmentOf(ex));
      const version =
        typeof ex.query.version === "string" && ex.query.version
          ? ex.query.version
          : null;
      const canonicalPath = ex.query.canonicalPath;
      if (
        typeof canonicalPath !== "string" ||
        !canonicalPath ||
        canonicalPath.length > 4096
      )
        throw new HttpError(422, "reopen the file before saving");
      const text = await bodyText(ex);
      if (remote)
        return sendReply(
          ex,
          pinned(
            ex,
            await remote.save({
              ...file,
              text,
              version,
              canonicalPath,
              overwrite: ex.query.overwrite === true,
            }),
          ),
          safe,
        );
      return sendReply(
        ex,
        await io.call(
          "save",
          {
            ...file,
            text,
            version,
            canonicalPath,
            overwrite: ex.query.overwrite === true,
          },
          ex.request.signal,
        ),
        safe,
      );
    },
    {
      query: {
        ...pathQuery,
        version: { type: "str" },
        overwrite: { type: "bool", default: false },
        canonicalPath: { type: "str" },
      },
    },
  );

  router.api(
    "GET /api/conversations/{cid}/tree/search",
    async (ex) => {
      const folder = await scope(ex);
      const query = typeof ex.query.q === "string" ? ex.query.q.trim() : "";
      if (query.length > 128) throw new HttpError(422, "search is too long");
      const remote = deps.remote?.(folder.owner, environmentOf(ex));
      if (!remote) await io.call("admit", folder, ex.request.signal);
      if (!query) return sendReply(ex, { results: [] }, safe);
      if (searches.size >= 16 && !searches.has(folder.owner))
        throw new HttpError(429, "too many file searches; try again shortly");
      searches.get(folder.owner)?.abort();
      const controller = new AbortController();
      searches.set(folder.owner, controller);
      const abort = () => controller.abort();
      ex.request.signal.addEventListener("abort", abort, { once: true });
      if (ex.request.signal.aborted) controller.abort();
      try {
        const found = remote
          ? {
              paths: await remote.search(folder.root, query, controller.signal),
            }
          : await deps.search(
              folder.owner,
              folder.root,
              query,
              controller.signal,
            );
        if (controller.signal.aborted)
          throw new HttpError(499, "request cancelled");
        return sendReply(ex, { results: found.paths }, safe);
      } catch (error) {
        if (controller.signal.aborted)
          throw new HttpError(499, "request cancelled");
        if (error instanceof HttpError) throw error;
        throw new HttpError(503, "file search unavailable; try again");
      } finally {
        ex.request.signal.removeEventListener("abort", abort);
        if (searches.get(folder.owner) === controller)
          searches.delete(folder.owner);
      }
    },
    { query: { q: { type: "str" }, ...pathQuery } },
  );

  router.download(
    "GET /api/conversations/{cid}/tree/raw",
    async (ex) => {
      const folder = await scope(ex, true);
      // Invariant: `media=1` serves only allowlisted audio and video inline,
      // under the sandbox CSP and nosniff; every other file stays a download.
      const media = ex.query.media
        ? inlineMediaType(basename(folder.path))
        : null;
      if (
        ex.query.media &&
        (ex.query.media !== "1" || !/^(?:audio|video)\//.test(media ?? ""))
      )
        throw new HttpError(415, "only audio and video files can play here");
      const remote = deps.remote?.(folder.owner, environmentOf(ex));
      const opened = remote
        ? await remote.download(folder)
        : await io.call("download", folder, ex.request.signal);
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
        ex.request,
        { handle, size: opened.size },
        {
          ...SAFE_HEADERS,
          "accept-ranges": "bytes",
          "content-length": String(opened.size),
          "content-type": media ?? "application/octet-stream",
          "content-disposition": contentDisposition(basename(opened.name)),
        },
      );
    },
    { query: { ...pathQuery, media: { type: "str" } }, longRunning: true },
  );
  return io;
}
