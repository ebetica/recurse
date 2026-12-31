// Owner-scoped files and draft uploads: foreign owners are 404; bound bodies.
// Downloads are inert; image/media/Artifact previews retain sandbox CSP.
// Saved app state is owner-only HTTP: raw JSON, owner-scoped, no-store.
// Owner-only path images: bounded no-store snapshots scoped by conversation.

import { realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, relative } from "node:path";
import { resolveImagePath } from "../image_path";

import {
  AttachmentError,
  ID_REGEX,
  inlineMediaType,
  MAX_FILE_BYTES,
  type Manifest,
} from "../agents/runtime/attachments/base";
import {
  CropConflict,
  cropOperation,
  type CropOperation,
} from "../agents/runtime/attachments/crop";
import type { OpenedDownload } from "../agents/runtime/attachments/preview";
import type { UploadSource } from "../agents/runtime/attachments/publish";
import {
  contentDisposition,
  inlineRasterMediaType,
  checkFreeSpace,
  DiskFull,
  type DiskSpace,
  guardStream,
  PartConflict,
  type PartialUploads,
  type UploadPart,
  UploadSlots,
  UploadsBusy,
  uploadsOnHome,
} from "../agents/runtime/attachments";
import { parsePythonJson } from "../utils/python-json";
import { parseUrlencoded } from "./login";
import type { Uploaded } from "../shared/api/index";
import {
  HttpError,
  jsonResponse,
  sendReply,
  type Exchange,
  type Router,
} from "./router";
import { rangedResponse, type OpenedFile } from "./static";
import { resizable, thumbnail } from "./thumbnails";
import { agentMarked, isOwner } from "./request_auth";
import { guestOf } from "./request";
import { readPathImage } from "./path_image";
import type { RemoteExplorer } from "./explorer_remote";
import { environmentOf } from "./explorer";

/** Image extensions render inline; any other upload is a download. */
const ATTACH_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
/** Previews run no script; an SVG may also use inline styles and data: URLs. */
const PREVIEW_CSP = "default-src 'none'; sandbox";
const SVG_PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox";
/** Starlette's MultiPartParser max_part_size for non-file fields. */
const MULTIPART_FIELD_MAX_BYTES = 1024 * 1024;
/** Starlette's max_files and max_fields. */
const MULTIPART_MAX_ITEMS = 1000;
const ATTACH_MAX_BYTES = 25 * 1024 * 1024;
/** Form bodies past one maximal form file plus 1 MiB of fields are refused. */
const FORM_BODY_MAX_BYTES = ATTACH_MAX_BYTES + 1024 * 1024;

type Status<T> = readonly [number, T];
type Rec = Record<string, unknown>;

export interface FilesRoutesDeps {
  readonly themesFile: string;
  imageSource(
    cid: string,
    machine: string | undefined,
    guest: boolean,
  ): Promise<{
    cwd: string;
    elsewhere: boolean;
    remote(path: string): RemoteExplorer | null;
  } | null>;
  /** 503 `service_storage_unavailable` + Retry-After until action-ready. */
  requireActionReady(): void;
  readonly drafts: {
    createAttachmentDraft(): Promise<{ id: string }>;
    abandonAttachmentDraft(token: unknown): Promise<boolean>;
    openDraftFile(token: unknown, aid: string): Promise<OpenedDownload>;
    addDraftUpload(
      token: unknown,
      data: UploadSource,
      filename: string,
      options: {
        held: <T>(work: () => Promise<T>) => Promise<T>;
        part?: UploadPart;
      },
    ): Promise<Manifest>;
    readonly parts: Pick<PartialUploads, "drop">;
    releaseDraftFile(token: unknown, aid: string): Promise<boolean>;
  };
  /** SupervisorReads file composition and supervisor upload admission. */
  readonly files: {
    admitConversationUpload(
      owner: string | null,
      data: UploadSource,
      filename: string,
      options?: { crop?: CropOperation; part?: UploadPart },
    ): Promise<Record<string, unknown>>;
    cancelConversationCrop(owner: string, crop: CropOperation): Promise<void>;
    checkConversationCropOwner(owner: string): Promise<void>;
    /** The caller closes the returned blob. */
    composeFileDownload(
      cid: string,
      aid: string,
    ): Promise<Status<OpenedDownload | null>>;
    composeFileDelete(cid: string, aid: string): Promise<Status<boolean>>;
  };
  readonly nodes: {
    existing(
      cid: string,
    ): { releaseAttachment(aid: string): Promise<boolean> } | null;
  };
  /** False once an agent was deleted; null while that isn't known. */
  agentExists(cid: string): boolean | null;
  /** Free space of the data folder's filesystem, for the upload disk floor. */
  uploadSpace(): Promise<DiskSpace>;
  /** mutation_guard.mutate_external_storage: run under the lifecycle lease. */
  mutateExternalStorage<T>(work: () => Promise<T>): Promise<T>;
  /** mutation_guard._to_thread_fenced. */
  fenced<T>(work: () => Promise<T>): Promise<T>;
}

const errorName = (error: unknown) =>
  error instanceof Error ? error.name : "";
/** Python str(KeyError(message)). */
const keyErrorText = (error: Error) =>
  /^'.*'$/s.test(error.message) ? error.message : `'${error.message}'`;

/** Map a store AttachmentError to its honest HTTP status. */
function attachmentErrorResponse(error: Error): HttpError {
  const text = error.message;
  if (error instanceof CropConflict || error instanceof PartConflict)
    return new HttpError(409, text);
  if (text.includes("unavailable"))
    return new HttpError(503, "service_storage_unavailable");
  if (
    text.includes("too large") ||
    text.includes("instance") ||
    text.includes("limit")
  )
    return new HttpError(413, text);
  return new HttpError(422, text);
}

/** Starlette Response: text/* media types gain `; charset=utf-8`. */
function mediaHeader(media: string): string {
  return media.startsWith("text/") && !media.includes("charset=")
    ? `${media}; charset=utf-8`
    : media;
}

function bytesResponse(
  data: Uint8Array,
  media: string,
  headers: Record<string, string>,
): Response {
  return new Response(data as Uint8Array<ArrayBuffer>, {
    headers: {
      ...headers,
      "content-length": String(data.byteLength),
      "content-type": mediaHeader(media),
    },
  });
}

/** Files up to this size are answered from memory, keeping Content-Length. */
const BUFFERED_DOWNLOAD_MAX_BYTES = 4 * 1024 * 1024;

/**
 * A checked download's body: small files are read whole and closed; larger
 * ones are streamed from the open blob, which the response then closes.
 */
async function servedBody(
  opened: OpenedDownload,
): Promise<Uint8Array | OpenedFile> {
  if (opened.size > BUFFERED_DOWNLOAD_MAX_BYTES)
    return { handle: opened.blob, size: opened.size };
  return readWhole(opened);
}

/** A checked download's whole body; the blob stays open. */
async function readAll(opened: OpenedDownload): Promise<Uint8Array> {
  const data = new Uint8Array(opened.size);
  for (let at = 0; at < data.length; ) {
    const { bytesRead } = await opened.blob.read(
      data,
      at,
      data.length - at,
      at,
    );
    if (!bytesRead) throw new HttpError(404, "attachment not found");
    at += bytesRead;
  }
  return data;
}

/** A checked download's whole body; the blob is closed afterwards. */
async function readWhole(opened: OpenedDownload): Promise<Uint8Array> {
  try {
    return await readAll(opened);
  } finally {
    await opened.blob.close();
  }
}

/** Python urllib.parse.quote(text, safe=""). */
function quoteAll(text: string): string {
  return encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

interface FormFile {
  readonly filename: string;
  readonly data: Uint8Array;
}
type FormValue = string | FormFile;

/** python-multipart parse_options_header for one header value. */
function headerOptions(value: string): [string, Map<string, string>] {
  const options = new Map<string, string>();
  const parts = value.match(/(?:[^;"]|"(?:\\.|[^"\\])*")+/g) ?? [];
  const main = (parts.shift() ?? "").trim().toLowerCase();
  for (const raw of parts) {
    const at = raw.indexOf("=");
    if (at === -1) continue;
    const key = raw.slice(0, at).trim().toLowerCase();
    let item = raw.slice(at + 1).trim();
    if (item.length >= 2 && item.startsWith('"') && item.endsWith('"'))
      item = item.slice(1, -1).replace(/\\(.)/g, "$1");
    options.set(key, item);
  }
  return [main, options];
}

function indexOf(haystack: Uint8Array, needle: Uint8Array, from: number) {
  const buffer = Buffer.from(
    haystack.buffer,
    haystack.byteOffset,
    haystack.length,
  );
  return buffer.indexOf(needle as Uint8Array<ArrayBuffer>, from);
}

/** Starlette `_user_safe_decode`: UTF-8, else latin-1. */
function fieldText(data: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return Buffer.from(data).toString("latin1");
  }
}

/** Read a body, refusing with 413 once it passes `max` bytes. */
async function readCapped(request: Request, max: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, "file too large (max 25 MB)");
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** Starlette's form for one request body, as FastAPI saw it. */
async function parseForm(
  ex: Exchange,
  maxBytes = FORM_BODY_MAX_BYTES,
): Promise<Map<string, FormValue[]>> {
  const header = ex.request.headers.get("content-type") ?? "";
  const [type, options] = headerOptions(header);
  const body = await readCapped(ex.request, maxBytes);
  const form = new Map<string, FormValue[]>();
  const add = (name: string, value: FormValue) =>
    form.set(name, [...(form.get(name) ?? []), value]);
  if (type === "application/x-www-form-urlencoded") {
    for (const [name, value] of parseUrlencoded(body)) add(name, value);
    return form;
  }
  if (type !== "multipart/form-data") return form;
  const boundary = options.get("boundary");
  if (!boundary) throw new HttpError(400, "Missing boundary in multipart.");
  const delimiter = new TextEncoder().encode(`--${boundary}`);
  const encoder = new TextEncoder();
  let at = indexOf(body, delimiter, 0);
  let files = 0;
  let fields = 0;
  while (at !== -1) {
    let start = at + delimiter.length;
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break;
    if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
    const next = indexOf(body, encoder.encode(`\r\n--${boundary}`), start);
    if (next === -1) break;
    const part = body.subarray(start, next);
    const split = indexOf(part, encoder.encode("\r\n\r\n"), 0);
    const head =
      split === -1 ? "" : Buffer.from(part.subarray(0, split)).toString("utf8");
    const data = split === -1 ? new Uint8Array() : part.subarray(split + 4);
    let disposition = "";
    for (const line of head.split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon === -1) continue;
      if (line.slice(0, colon).trim().toLowerCase() === "content-disposition")
        disposition = line.slice(colon + 1).trim();
    }
    const [, params] = headerOptions(disposition);
    const name = params.get("name");
    if (name !== undefined) {
      const filename = params.get("filename");
      if (filename !== undefined) {
        if (++files > MULTIPART_MAX_ITEMS)
          throw new HttpError(
            400,
            `Too many files. Maximum number of files is ${MULTIPART_MAX_ITEMS}.`,
          );
        add(name, { filename, data: data.slice() });
      } else {
        if (++fields > MULTIPART_MAX_ITEMS)
          throw new HttpError(
            400,
            `Too many fields. Maximum number of fields is ${MULTIPART_MAX_ITEMS}.`,
          );
        if (data.length > MULTIPART_FIELD_MAX_BYTES)
          throw new HttpError(400, "Part exceeded maximum size of 1024KB.");
        add(name, fieldText(data));
      }
    }
    at = next + 2;
  }
  return form;
}

/** FastAPI `file: UploadFile = File(...)`. */
function formFile(form: Map<string, FormValue[]>): FormFile {
  const value = form.get("file")?.at(-1);
  if (value === undefined)
    throw new HttpError(422, [
      {
        type: "missing",
        loc: ["body", "file"],
        msg: "Field required",
        input: null,
      },
    ]);
  if (typeof value === "string")
    throw new HttpError(422, [
      {
        type: "value_error",
        loc: ["body", "file"],
        msg: "Value error, Expected UploadFile, received: <class 'str'>",
        input: value,
        ctx: { error: {} },
      },
    ]);
  return value;
}

/** FastAPI `name: str | None = Form(None)`; an uploaded file is not a str. */
function formString(form: Map<string, FormValue[]>, name: string) {
  const value = form.get(name)?.at(-1);
  return typeof value === "string" ? value : null;
}

/** Starlette `await request.json()`; any failure is the caller's answer. */
async function requestJson(ex: Exchange, failure: Error): Promise<Rec> {
  let payload: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      await ex.request.arrayBuffer(),
    );
    payload = parsePythonJson(text);
  } catch {
    throw failure;
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload))
    throw failure;
  return payload as Rec;
}

const str = (ex: Exchange, name: string) => {
  const value = ex.query[name];
  return value === null || value === undefined ? null : String(value);
};

/** A guest sees only images whose real path is inside the agent's folder. */
async function guestImageInside(cwd: string, target: string): Promise<void> {
  const [root, found] = await Promise.all([
    realpath(cwd).catch(() => null),
    realpath(target).catch(() => null),
  ]);
  const inside = found === null || root === null ? ".." : relative(root, found);
  if (inside === ".." || inside.startsWith("../") || isAbsolute(inside))
    throw new HttpError(404, "image not found");
}

export function registerFileRoutes(router: Router, deps: FilesRoutesDeps) {
  const uploadSlots = new UploadSlots();
  const ok = { ok: true } as const;

  router.download(
    "GET /api/conversations/{cid}/path-image",
    async (ex) => {
      if (
        !guestOf(ex) &&
        (agentMarked(ex) || !isOwner(ex, { allowBackendKey: true }))
      )
        throw new HttpError(
          403,
          "only the instance owner can view local images",
        );
      if (str(ex, "artifact") !== null)
        throw new HttpError(
          404,
          "Artifact images must be read from the published version",
        );
      const guest = !!guestOf(ex);
      if (guest && ex.query.machine)
        throw new HttpError(404, "image not found");
      const source = await deps.imageSource(
        ex.params.cid!,
        environmentOf(ex),
        guest,
      );
      if (!source) throw new HttpError(404, "conversation not found");
      const path = String(ex.query.path);
      const document = str(ex, "document");
      if (
        source.elsewhere &&
        [path, document].some((p) => p === "~" || p?.startsWith("~/"))
      )
        throw new HttpError(422, "home paths open only on the server");
      const location = resolveImagePath(source.cwd, path, document);
      if (!location) throw new HttpError(404, "image not found");
      const remote = source.remote(location);
      if (guest) {
        if (remote) throw new HttpError(404, "image not found");
        await guestImageInside(source.cwd, location);
      }
      let { data, media, name } = await readPathImage(
        location,
        remote,
        ATTACH_MAX_BYTES,
        ex.request.signal,
      );
      const download = ex.query.download === true;
      if (
        !download &&
        ex.query.thumbnail === true &&
        resizable(media, data.length)
      ) {
        const small = await thumbnail(async () => data, ex.request.signal);
        if (ex.request.signal.aborted)
          throw new HttpError(499, "request cancelled");
        if (small instanceof Uint8Array) {
          data = small;
          media = "image/webp";
        }
      }
      return bytesResponse(data, media, {
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          media === "image/svg+xml" ? SVG_PREVIEW_CSP : PREVIEW_CSP,
        ...(download
          ? { "content-disposition": contentDisposition(name) }
          : {}),
      });
    },
    {
      query: {
        path: { type: "str", required: true },
        machine: { type: "str" },
        v: { type: "str" },
        document: { type: "str" },
        artifact: { type: "str" },
        thumbnail: { type: "bool", default: false },
        download: { type: "bool", default: false },
      },
    },
  );

  router.api("POST /api/attachment-drafts", async () => {
    // Invariant: Staging for uploads made before the frontend draft has a
    // conversation id; gated so staging never races the startup scratch sweep.
    deps.requireActionReady();
    try {
      return await deps.mutateExternalStorage(() =>
        deps.drafts.createAttachmentDraft(),
      );
    } catch (error) {
      if (error instanceof AttachmentError)
        throw new HttpError(413, error.message);
      throw error;
    }
  });

  router.api("DELETE /api/attachment-drafts/{token}", async (ex) => {
    let removed: boolean;
    try {
      removed = await deps.mutateExternalStorage(() =>
        deps.drafts.abandonAttachmentDraft(ex.params.token),
      );
    } catch (error) {
      if (errorName(error) === "ValueError")
        throw new HttpError(400, "bad attachment draft");
      throw error;
    }
    if (!removed) throw new HttpError(404);
    return ok;
  });

  router.download("GET /api/attachment-drafts/{token}/{aid}", async (ex) => {
    // Invariant: Staged files render from their draft until transfer adopts
    // them.
    const { token, aid } = ex.params;
    let opened: OpenedDownload;
    try {
      opened = await deps.drafts.openDraftFile(token, aid);
    } catch (error) {
      if (["KeyError", "ValueError"].includes(errorName(error)))
        throw new HttpError(404, "attachment not found");
      throw error;
    }
    const name = String(opened.manifest.name || aid);
    const ext = extname(name).replace(/^\./, "").toLowerCase();
    const headers: Record<string, string> = {
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    };
    const media =
      ext && Object.hasOwn(ATTACH_TYPES, ext)
        ? ATTACH_TYPES[ext]!
        : "application/octet-stream";
    if (media === "application/octet-stream")
      headers["content-disposition"] =
        `attachment; filename*=utf-8''${quoteAll(basename(name) || aid)}`;
    const body = await servedBody(opened);
    if (body instanceof Uint8Array) return bytesResponse(body, media, headers);
    const plain = new Request(ex.request.url, { method: ex.request.method });
    return rangedResponse(plain, body, { ...headers, "content-type": media });
  });

  router.api(
    "POST /api/attachments",
    async (ex) => {
      const type = headerOptions(
        ex.request.headers.get("content-type") ?? "",
      )[0];
      if (type !== "multipart/form-data" && ex.query.filename !== undefined)
        return await streamedUpload(
          str(ex, "owner"),
          str(ex, "draft"),
          String(ex.query.filename),
          ex.request,
        );
      const form = await parseForm(ex);
      const file = formFile(form);
      const owner = formString(form, "owner");
      const draft = formString(form, "draft");
      // Invariant: request auth checked a guest's `?owner=`; its form may
      // name no other owner.
      if (guestOf(ex) && (draft || owner !== str(ex, "owner")))
        throw new HttpError(404, "conversation not found");
      let crop: CropOperation | undefined;
      if (form.has("crop_key") || form.has("crop_expires")) {
        if (
          draft ||
          form.get("crop_key")?.length !== 1 ||
          form.get("crop_expires")?.length !== 1
        )
          throw new HttpError(422, "invalid crop operation");
        try {
          crop = cropOperation(
            formString(form, "crop_key"),
            formString(form, "crop_expires"),
          );
        } catch (error) {
          if (error instanceof AttachmentError)
            throw attachmentErrorResponse(error);
          throw error;
        }
      }
      const data = file.data;
      if (data.length > ATTACH_MAX_BYTES)
        throw new HttpError(413, "file too large (max 25 MB)");
      if (!data.length) throw new HttpError(400, "empty file");
      return (await admitUpload(owner, draft, data, file.filename, {
        crop,
      })) as Uploaded;
    },
    {
      longRunning: true,
      query: {
        owner: { type: "str" },
        draft: { type: "str" },
        filename: { type: "str" },
      },
    },
  );

  // Raw-body upload: `?owner=` or `?draft=` plus `?filename=`. The body is
  // streamed to a staging file as it arrives, never held in memory.
  const streamedUpload = async (
    owner: string | null,
    draft: string | null,
    filename: string,
    request: Request,
  ): Promise<Uploaded> => {
    if (request.headers.get("content-length") === "0" || !request.body)
      throw new HttpError(400, "empty file");
    const declared = Number(request.headers.get("content-length") ?? 0);
    return (await admitUpload(owner, draft, request.body, filename, {
      declared: Number.isSafeInteger(declared) && declared > 0 ? declared : 0,
    })) as Uploaded;
  };

  // One part of a file too large for a single request, or without `offset`
  // the question how much has arrived. The last part answers with the file.
  const parsePart = (id: string, query: Exchange["query"]): UploadPart => {
    const size = query.size as number;
    const offset = (query.offset as number | null | undefined) ?? null;
    if (
      !ID_REGEX.test(id) ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      (offset !== null && (offset < 0 || offset > size))
    )
      throw new HttpError(422, "invalid upload part");
    if (size > MAX_FILE_BYTES)
      throw new HttpError(413, "file is too large (max 10 GB)");
    const room = (bytes: number) => checkFreeSpace(deps.uploadSpace, bytes);

    return { id, size, offset, room };
  };
  const uploadPart = async (
    owner: string | null,
    draft: string | null,
    filename: string,
    request: Request,
    part: UploadPart,
  ) => {
    // The browser then sends one request, as to a server without this route.
    if (uploadsOnHome())
      throw new HttpError(405, "uploads in parts are kept on the server only");
    return admitUpload(
      owner,
      draft,
      request.body ?? new Uint8Array(),
      filename,
      { part },
    );
  };
  router.api(
    "PUT /api/attachments/{name}",
    (ex) =>
      uploadPart(
        str(ex, "owner"),
        str(ex, "draft"),
        String(ex.query.filename),
        ex.request,
        parsePart(ex.params.name!, ex.query),
      ),
    {
      longRunning: true,
      query: {
        owner: { type: "str" },
        draft: { type: "str" },
        filename: { type: "str", required: true },
        size: { type: "int", required: true },
        offset: { type: "int" },
      },
    },
  );

  const admitUpload = async (
    owner: string | null,
    draft: string | null,
    body: UploadSource,
    filename: string,
    options: { crop?: CropOperation; declared?: number; part?: UploadPart },
  ): Promise<Uploaded | { received: number }> => {
    const { crop, part } = options;
    const declared =
      options.declared ?? (body instanceof Uint8Array ? body.length : 0);
    if (Boolean(owner) === Boolean(draft))
      throw new HttpError(422, "exactly one attachment owner is required");
    // Invariant: Refuse while the startup projection is not finalized, before
    // any work.
    deps.requireActionReady();
    let release = () => {};
    try {
      if (part?.offset !== null)
        release = uploadSlots.acquire(
          draft ? `draft:${draft}` : `owner:${owner}`,
        );
    } catch (error) {
      if (error instanceof UploadsBusy)
        throw new HttpError(429, error.message, { "retry-after": "5" });
      throw error;
    }
    let saved: Rec;
    let url: string;
    try {
      if (!part) await checkFreeSpace(deps.uploadSpace, declared);
      const data =
        part || body instanceof Uint8Array
          ? body
          : guardStream(body, deps.uploadSpace, declared);
      if (draft) {
        saved = await deps.drafts.addDraftUpload(draft, data, filename, {
          held: deps.fenced,
          part,
        });
        url = `/api/attachment-drafts/${draft}/${String(saved.id)}`;
      } else {
        saved = await deps.files.admitConversationUpload(
          owner,
          data,
          filename,
          { crop, part },
        );
        url = `/api/conversations/${owner}/attachments/${String(saved.id)}`;
      }
    } catch (error) {
      if (error instanceof Error && error.name === "KeyError")
        throw new HttpError(404, keyErrorText(error));
      if (error instanceof AttachmentError)
        throw attachmentErrorResponse(error);
      if (error instanceof DiskFull) throw new HttpError(507, error.message);
      throw error;
    } finally {
      release();
    }
    if (typeof saved.received === "number") return { received: saved.received };
    return {
      id: String(saved.id),
      url,
      filename: String(saved.name),
      is_image: Object.hasOwn(ATTACH_TYPES, String(saved.ext)),
    };
  };

  router.api("GET /api/conversations/{cid}/attachment-crops", async (ex) => {
    deps.requireActionReady();
    try {
      await deps.files.checkConversationCropOwner(ex.params.cid!);
    } catch (error) {
      if (error instanceof Error && error.name === "KeyError")
        throw new HttpError(404, keyErrorText(error));
      throw error;
    }
    return sendReply(ex, { idempotent: true, now: Date.now() }, (data) =>
      jsonResponse(data, 200, { "cache-control": "private, no-store" }),
    );
  });

  router.api(
    "DELETE /api/conversations/{cid}/attachment-crops/{key}",
    async (ex) => {
      deps.requireActionReady();
      try {
        const expiries = ex.url.searchParams.getAll("expires");
        if (expiries.length !== 1)
          throw new HttpError(422, "invalid crop operation");
        const crop = cropOperation(ex.params.key, expiries[0]);
        await deps.files.cancelConversationCrop(ex.params.cid!, crop);
      } catch (error) {
        if (error instanceof Error && error.name === "KeyError")
          throw new HttpError(404, keyErrorText(error));
        if (error instanceof AttachmentError)
          throw attachmentErrorResponse(error);
        throw error;
      }
      return ok;
    },
  );

  router.api(
    "DELETE /api/attachments/{name}",
    async (ex) => {
      const owner = str(ex, "owner");
      const draft = str(ex, "draft");
      if (Boolean(owner) === Boolean(draft))
        throw new HttpError(400, "exactly one attachment owner is required");
      const name = ex.params.name!;
      // First: an upload still arriving in parts ends here, stored or not.
      const dropped =
        ID_REGEX.test(name) &&
        (await deps.drafts.parts.drop(name).catch((error) => {
          if (error instanceof AttachmentError)
            throw attachmentErrorResponse(error);
          throw error;
        }));
      let removed: boolean;
      try {
        if (draft)
          removed = await deps.mutateExternalStorage(() =>
            deps.drafts.releaseDraftFile(draft, name),
          );
        else {
          const node = deps.nodes.existing(owner!);
          removed =
            node !== null &&
            (await deps.mutateExternalStorage(() =>
              node.releaseAttachment(name),
            ));
        }
      } catch (error) {
        if (errorName(error) === "ValueError")
          throw new HttpError(400, "bad attachment id");
        throw error;
      }
      if (!removed && !dropped) throw new HttpError(404);
      return ok;
    },
    { query: { owner: { type: "str" }, draft: { type: "str" } } },
  );

  const download = async (
    owner: string,
    id: string,
  ): Promise<OpenedDownload> => {
    const [status, value] = await deps.files.composeFileDownload(owner, id);
    if (status !== 200 || value === null) {
      if (status === 404) throw new HttpError(404, "attachment not found");
      throw new HttpError(status);
    }
    return value;
  };

  const attachment = async (owner: string, id: string, request: Request) => {
    // Invariant: Resolve an opaque id only in the owner's admitted
    // collection; always download as inert bytes, whatever the manifest's
    // guessed type.
    const opened = await download(owner, id);
    const headers = {
      "content-disposition": contentDisposition(String(opened.manifest.name)),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    };
    const body = await servedBody(opened);
    if (body instanceof Uint8Array)
      return bytesResponse(body, "application/octet-stream", headers);

    const plain = new Request(request.url, { method: request.method });
    return rangedResponse(plain, body, {
      ...headers,
      "content-type": "application/octet-stream",
    });
  };
  router.download(
    "GET /api/conversations/{cid}/attachments/{attachment_id}",
    (ex) => attachment(ex.params.cid!, ex.params.attachment_id!, ex.request),
  );

  const remove = async (owner: string, id: string) => {
    const [status, removed] = await deps.files.composeFileDelete(owner, id);
    if (status !== 200 || !removed) {
      if (status === 404) throw new HttpError(404, "attachment not found");
      throw new HttpError(status);
    }
    return ok;
  };
  router.api(
    "DELETE /api/conversations/{cid}/attachments/{attachment_id}",
    (ex) => remove(ex.params.cid!, ex.params.attachment_id!),
  );

  const PREVIEW_HEADERS = {
    "cache-control": "private, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
  };
  const preview = async (ex: Exchange, sized: boolean) => {
    // Invariant: Inline only when the immutable bytes match the raster
    // allowlist, or the filename names an SVG, audio, or video format. Media
    // answers Range requests so players can seek.
    const opened = await download(ex.params.cid!, ex.params.attachment_id!);
    const { manifest } = opened;
    let media: string | null = null;
    let body: Uint8Array | OpenedFile | null = null;
    let busy = false;
    try {
      const head = new Uint8Array(16);
      const { bytesRead } = await opened.blob.read(head, 0, 16, 0);
      const raster = inlineRasterMediaType(head.subarray(0, bytesRead));
      media =
        raster !== null && raster === manifest.inline_media_type
          ? raster
          : inlineMediaType(String(manifest.name));
      if (!media) throw new HttpError(404, "preview not available");
      // Invariant: A thumbnail that is not sent streams the original from the
      // still-open blob, so no slot hands a buffered original to a slow client.
      // An original sent while busy is never cached as the thumbnail.
      if (sized && raster === media && resizable(media, opened.size)) {
        const signal = ex.request.signal;
        const small = await thumbnail(() => readAll(opened), signal);
        if (signal.aborted) throw new HttpError(499, "request cancelled");
        if (small instanceof Uint8Array)
          return bytesResponse(small, "image/webp", {
            ...PREVIEW_HEADERS,
            "content-security-policy": PREVIEW_CSP,
          });
        busy = small === "busy";
      }
      body = await servedBody(opened);
    } finally {
      if (body === null) await opened.blob.close().catch(() => {});
    }
    return rangedResponse(ex.request, body, {
      ...PREVIEW_HEADERS,
      "content-security-policy":
        media === "image/svg+xml" ? SVG_PREVIEW_CSP : PREVIEW_CSP,
      "accept-ranges": "bytes",
      "content-length": String(opened.size),
      "content-type": mediaHeader(media),
      ...(busy ? { "cache-control": "no-store" } : {}),
    });
  };
  router.download(
    "GET /api/conversations/{cid}/attachments/{attachment_id}/preview",
    (ex) => preview(ex, false),
  );
  // Invariant: The thread and Files list show this; full-screen views and
  // downloads use the original bytes.
  router.download(
    "GET /api/conversations/{cid}/attachments/{attachment_id}/thumbnail",
    (ex) => preview(ex, true),
  );

  router.get("/api/attachments/{name}", async () => {
    // Invariant: Pre-cut global capability URLs are gone, not moved.
    throw new HttpError(410, "attachment URLs are conversation-scoped");
  });

  return {
    requestJson,
    bytesResponse,
    async readImage(owner: string, id: string, left: number) {
      const [status, opened] = await deps.files.composeFileDownload(owner, id);
      if (status !== 200 || !opened || opened.manifest.source !== "upload") {
        await opened?.blob.close();
        throw new HttpError(400, "Image upload is unavailable");
      }
      if (opened.size > left) {
        await opened.blob.close();
        throw new HttpError(413, "Save up to 25 MiB of images at a time");
      }
      const bytes = await readWhole(opened);
      const media = inlineRasterMediaType(bytes);
      if (
        !media ||
        media !== opened.manifest.inline_media_type ||
        media !== ATTACH_TYPES[id.split(".")[1]!]
      )
        throw new HttpError(400, "Use a PNG, JPEG, GIF or WebP image");
      return bytes;
    },
    streamedUpload,
    uploadPart,
    attachment,
    remove,
    parsePart,
    attachmentErrorResponse,
  };
}
