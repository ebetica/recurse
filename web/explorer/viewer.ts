// One file viewer per pane body, shared by inline Explorer and file tabs.
// Draft text stays in memory and the save request; the agent sees only the path.
// Reading modes keep separate comment anchors. Preview sends the formatted
// quote and file version, not line numbers from the rendered document.
import { html, nothing, render, type TemplateResult } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { backendFor } from "../backends/index.js";
import { loadExplorerStyle } from "../explorer-style.js";
import { apiPath } from "../../src/shared/api/index.js";
import { openFileTab, openPane } from "../panes.js";
import { copyText } from "../tool_details.js";
import {
  fileViewModes,
  HTML_OFFLINE_NOTE,
  HTML_PREVIEW_FAILED,
  isHtmlFile,
  PREVIEW_TOO_LARGE,
} from "../html-file-view.js";
import { documentEdit } from "../document-edit.js";
import { sendOperatorMessage } from "../conversation/index.js";
import {
  commentKey,
  comments,
  notifyCommentChange,
  keepUnsentSelection,
  dropComments,
  pendingFor,
  type CommentPane,
} from "../artifacts/index.js";
import { commentMount } from "../comments/selection-draft/index.js";
import { installBoxComments } from "../comments/box/index.js";
import {
  bindFileComments,
  mountViewers,
  openImage,
  previewTemplate,
  releaseViewers,
} from "../files/index.js";
import type { SessionFile } from "../files/model.js";
import { BACK_ICON, FILE_DOWNLOAD_ICON } from "../icons.js";
import { askToConfirm } from "../confirm-dialog.js";
import type { PaneCacheDef, PaneNavigation } from "../types.js";
import type { ExplorerPreview } from "../../src/shared/explorer_types.js";
import { absolutePath, endpoint, read } from "./io.js";
import { openFileChanges } from "../diff.js";
import { can } from "../access.js";

interface ExplorerElement extends HTMLElement {
  _rs?: CommentPane["_rs"];
}
export interface Viewer {
  cid: string;
  element: ExplorerElement;
  readonly root: string;
  file: string | null;
  tabId?: string;
  filePaths: string[];
  notice: string;
  preview?: ExplorerPreview;
  previewText: string;
  formattedPreview: boolean;
  formattedLoading?: "open" | "switch";
  htmlFrameFailed?: boolean;
  markdownRender?: AbortController;
  markdownEditor?: ReturnType<
    typeof import("../markdown-editor/index.js").mountEditor
  >;
  editingMarkdown?: boolean;
  code?: {
    host: HTMLElement;
    controller: AbortController;
    editor?: ReturnType<typeof import("../code-editor/index.js").mountCode>;
    focusOffset?: number;
  };
  revealFolder?: (path: string) => void;
  tabSeed?: ExplorerPreview;
  previewError: string;
  previewLoading: boolean;
  previewRequest?: AbortController;
  /** Editor text; `editBase` is the opened version, null for a new file. */
  editing: symbol | false;
  draft: string;
  editBase: string | null;
  saving: boolean;
  saveError: string;
  conflict: boolean;
  pathExpanded: boolean;
  disposed: boolean;
  repaint: () => void;
  listedPaths: () => string[];
}
const viewers = new WeakMap<HTMLElement, Viewer>();
const boxComments = new WeakSet<HTMLElement>();
const MAX_PREVIEW = 256 * 1024;
const previewFormat = (path: string) =>
  isHtmlFile(path)
    ? "HTML"
    : /\.(?:md|markdown)$/i.test(path)
      ? "Markdown"
      : null;
export const phone = matchMedia("(max-width: 700px)");

const filePath = (view: Viewer, path = view.file!): string =>
  view.root ? absolutePath(view.root, path) : path;
export const visiblePath = (path: string): string =>
  path.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    (char) =>
      `\\u${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`,
  );
const unsaved = new Set<string>();
const draftKey = (view: Viewer): string => `${view.cid}\n${filePath(view)}`;

let askingDiscard = false;
const dropDraft = (view: Viewer): void => {
  unsaved.delete(draftKey(view));
  view.markdownRender?.abort();
  view.code?.controller.abort();
  view.code = undefined;
  Object.assign(view, { editing: false, draft: "", saveError: "" });
};

/** Unsaved text asks first and returns false; Discard drops it, then `retry`. */
function closeEditor(view: Viewer | undefined, retry: () => void): boolean {
  if (!view?.editing) return true;
  if (view.draft !== (view.editBase === null ? "" : view.previewText)) {
    if (askingDiscard) return false;
    askingDiscard = true;
    void askToConfirm({
      title: `Discard your unsaved changes to ${visiblePath(view.file!)}?`,
      keep: "Keep editing",
      confirm: "Discard",
    }).then((discard) => {
      askingDiscard = false;
      if (!discard || !view.editing) return;
      dropDraft(view);
      retry();
    });
    return false;
  }
  dropDraft(view);
  return true;
}

/** Whether a file, or with no arguments any file, has unsaved edits. */
export function hasUnsaved(...file: [] | [cid: string, path: string]): boolean {
  return file.length ? unsaved.has(file.join("\n")) : unsaved.size > 0;
}

export function guardViewerClose(
  element: HTMLElement,
  retry: () => void,
): boolean {
  const view = viewers.get(element);
  return closeEditor(view, () => {
    view?.repaint();
    retry();
  });
}

const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|svg)$/i;

/** Images open in the image tab, never in an Explorer view. */
export const isImagePath = (path: string): boolean => IMAGE_FILE.test(path);

function imageFile(view: Viewer, relative: string): SessionFile {
  const path = absolutePath(view.root, relative);
  return {
    key: path,
    storage: "path",
    path,
    name: relative.split("/").at(-1)!,
    media_type: "application/octet-stream",
    preview: "image",
    references: 1,
    sources: [],
    download_url: endpoint(
      view.cid,
      "GET /api/conversations/{cid}/tree/raw",
      pinned(view, { path }),
    ),
    image_url: backendFor(view.cid).url(
      apiPath("GET /api/conversations/{cid}/path-image", {
        params: { cid: view.cid },
        query: { path },
      }),
    ),
  };
}

/** Back/forward walk the images listed in the same folder, in listed order. */
function openImageFile(view: Viewer, path: string): void {
  const folder = path.slice(0, path.lastIndexOf("/") + 1);
  const listed = (view.file ? view.filePaths : view.listedPaths()).filter(
    (item) =>
      isImagePath(item) &&
      item.startsWith(folder) &&
      !item.slice(folder.length).includes("/"),
  );
  const paths = listed.includes(path) ? listed : [path];
  const gallery = paths.map((item) => imageFile(view, item));
  openImage(view.cid, gallery[paths.indexOf(path)]!, gallery, true, { folder });
}

export async function openFile(view: Viewer, path: string): Promise<void> {
  if (isImagePath(path)) return openImageFile(view, path);
  if (phone.matches) return loadFile(view, path);
  view.previewRequest?.abort();
  const controller = new AbortController();
  view.previewRequest = controller;
  view.notice = "Loading file…";
  view.repaint();
  try {
    const preview = await read<ExplorerPreview>(
      view.cid,
      endpoint(view.cid, "GET /api/conversations/{cid}/tree/file", { path }),
      controller.signal,
    );
    if (controller.signal.aborted || view.disposed) return;
    const paths = view.file ? view.filePaths : view.listedPaths();
    const opened = openFileTab(
      "explorer",
      JSON.stringify([preview.root, preview.path]),
      { cid: view.cid, preview, paths },
    );
    view.notice = opened ? "" : "Close a file tab before opening another.";
  } catch (error) {
    if (!controller.signal.aborted)
      view.notice =
        error instanceof Error ? error.message : "Could not open file.";
  } finally {
    if (!controller.signal.aborted) view.repaint();
  }
}

async function loadFile(
  view: Viewer,
  path: string,
  more = false,
): Promise<void> {
  if (!more && !closeEditor(view, () => void loadFile(view, path, more)))
    return;
  if (!more) {
    keepUnsentSelection(view.element);
    if (!view.file) view.filePaths = view.listedPaths();
    view.notice = "";
    view.file = path;
    view.preview = undefined;
    view.previewText = "";
    view.editingMarkdown = false;
    view.formattedPreview = false;
    view.htmlFrameFailed = false;
  }
  await loadPreview(view, path, more ? "source" : "initial");
}

async function loadPreview(
  view: Viewer,
  path: string,
  stage: "source" | "initial" | "remaining" | "switch",
): Promise<void> {
  view.previewRequest?.abort();
  const controller = new AbortController();
  view.previewRequest = controller;
  view.previewError = "";
  view.formattedLoading =
    stage === "source" || !previewFormat(path)
      ? undefined
      : stage === "switch"
        ? "switch"
        : "open";
  view.previewLoading = true;
  view.repaint();
  try {
    if (stage === "source" || stage === "initial")
      await readFileChunk(view, path, controller.signal);
    if (view.formattedLoading)
      await completeFormattedPreview(view, path, controller.signal);
    else if (!previewFormat(path) && stage !== "source") {
      while (
        !controller.signal.aborted &&
        view.preview?.kind === "text" &&
        view.preview.size <= MAX_PREVIEW &&
        view.preview.next !== null
      )
        await readFileChunk(view, path, controller.signal);
    }
  } catch (error) {
    if (!controller.signal.aborted)
      view.previewError =
        error instanceof Error ? error.message : "Could not open file.";
  } finally {
    if (!controller.signal.aborted) {
      view.previewLoading = false;
      view.formattedLoading = undefined;
      view.repaint();
    }
  }
}

/** `query` plus the environment the open file came from, when it was named. */
function pinned(
  view: Viewer,
  query: Record<string, string>,
): Record<string, string> {
  const environment = view.preview?.machine ?? view.tabSeed?.machine;
  return environment ? { ...query, machine: environment } : query;
}

async function readFileChunk(view: Viewer, path: string, signal: AbortSignal) {
  const query = pinned(view, { path: filePath(view, path) });
  const previous = view.preview;
  if (previous && previous.next !== null) {
    query.offset = String(previous.next);
    query.version = previous.version;
  }
  const preview = await read<ExplorerPreview>(
    view.cid,
    endpoint(view.cid, "GET /api/conversations/{cid}/tree/file", query),
    signal,
  );
  if (signal.aborted || view.disposed) return;
  if (view.tabId && preview.root !== view.root)
    throw new Error("Working folder changed. Reopen the file from Explorer.");
  if (
    preview.next !== null &&
    (preview.next <= Number(query.offset ?? 0) || preview.next >= preview.size)
  )
    throw new Error("Couldn’t load the complete file for preview.");
  view.preview = pdfAsFile(preview);
  view.previewText += view.preview.text ?? "";
}

async function completeFormattedPreview(
  view: Viewer,
  path: string,
  signal: AbortSignal,
) {
  while (!signal.aborted && !view.disposed) {
    const item = view.preview;
    if (item?.kind !== "text") return;
    if (item.size > MAX_PREVIEW) {
      view.formattedPreview = previewFormat(path) === "Markdown";
      return;
    }
    if (item.next === null) {
      view.formattedPreview = true;
      return;
    }
    await readFileChunk(view, path, signal);
  }
}

function continueFormattedPreview(view: Viewer, path: string) {
  view.formattedLoading = undefined;
  const item = view.preview;
  if (item?.kind !== "text") return;
  if (item.size > MAX_PREVIEW) {
    view.formattedPreview = previewFormat(path) === "Markdown";
    return;
  }
  if (!previewFormat(path)) {
    if (item.next !== null) void loadPreview(view, path, "remaining");
    return;
  }
  if (item.next === null) view.formattedPreview = true;
  else void loadPreview(view, path, "remaining");
}

function createFile(view: Viewer) {
  Object.assign(view, {
    editing: Symbol(),
    draft: "",
    editBase: null,
    saveError: "",
    conflict: false,
    notice: "",
    formattedPreview: previewFormat(view.file!) === "Markdown",
    editingMarkdown: previewFormat(view.file!) === "Markdown",
  });
  view.repaint();
}

async function saveFile(view: Viewer, overwrite = false): Promise<void> {
  if (view.saving || !view.editing) return;
  const { editing, preview } = view;
  const path = filePath(view);
  const query = pinned(view, {
    path,
    canonicalPath: preview!.canonicalPath,
  });
  if (view.editBase) query.version = view.editBase;
  if (overwrite) query.overwrite = "true";
  const text = view.draft;
  Object.assign(view, { saving: true, saveError: "", conflict: false });
  view.repaint();
  try {
    const { response, data } = await backendFor(view.cid).apiJson<
      ExplorerPreview & { detail?: unknown }
    >(endpoint(view.cid, "PUT /api/conversations/{cid}/tree/file", query), {
      method: "PUT",
      headers: { "content-type": "text/plain;charset=utf-8" },
      body: text,
    });
    if (!response.ok) {
      if (view.editing !== editing) return;
      view.conflict =
        response.status === 409 &&
        [
          "The file changed on disk since you opened it.",
          "A file with this name already exists.",
        ].includes(String(data.detail));
      view.saveError =
        response.status === 405
          ? "This backend can’t save files yet. Update it, then try again."
          : typeof data.detail === "string"
            ? data.detail
            : "Could not save the file; try again.";
      return;
    }
    // A discarded draft's PUT can finish after Cancel or another Edit.
    // Refresh only its own preview, never a later editor's draft or base.
    if (view.preview === preview && view.file && filePath(view) === path) {
      // PUT returns only the first chunk. Keep the saved document paired with its new version.
      if (data.next !== null && data.kind === "text")
        Object.assign(data, { next: null, text });
      view.preview = data;
      view.previewText = data.text ?? "";
      if (!view.editing) {
        view.markdownRender?.abort();
        view.code?.controller.abort();
        view.code = undefined;
      }
      if (view.editing === editing) {
        view.editBase = data.version;
        if (view.draft === text) {
          unsaved.delete(draftKey(view));
          if (preview && previewFormat(path) === "Markdown") {
            keepUnsentSelection(view.element as CommentPane);
            const key = commentKey(view.cid, fileCommentId(path, true));
            const notes = key && comments.get(key);
            if (notes) {
              for (const note of notes.values())
                if (note.version === draftVersion(preview.version))
                  note.version = data.version;
              notifyCommentChange(view.element as CommentPane);
            }
          }
          view.editing = false;
          view.notice = "Saved.";
        }
      }
      view.repaint();
    }
    const told = await sendOperatorMessage(view.cid, {
      content: `I edited ${path}`,
    }).catch(() => null);
    if (!told?.ok && view.preview === data && !view.editing)
      view.notice = "Saved, but the agent wasn’t told. Tell it yourself.";
  } catch {
    if (view.editing === editing)
      view.saveError = "Could not save the file; try again.";
  } finally {
    view.saving = false;
    view.repaint();
  }
}

function changeDraft(view: Viewer, text: string, signal: AbortSignal) {
  if (signal.aborted) return;
  const wasEditing = view.editing;
  if (!wasEditing) {
    view.editing = Symbol();
    view.editBase = view.preview!.version;
    view.notice = "";
    view.saveError = "";
    view.conflict = false;
  }
  view.draft = text;
  if (view.editBase !== null && !view.saving && text === view.previewText) {
    unsaved.delete(draftKey(view));
    view.editing = false;
    view.saveError = "";
    view.conflict = false;
  } else unsaved.add(draftKey(view));
  if (!wasEditing || !view.editing)
    queueMicrotask(() => {
      if (signal.aborted) return;
      keepUnsentSelection(view.element);
      view.repaint();
    });
}

function saveError(view: Viewer): TemplateResult {
  return html`<p class="explorer-status" role="alert">
    ${view.saveError}
    ${view.conflict
      ? html`<button class="btn sm" @click=${() => saveFile(view, true)}>
          Overwrite
        </button>`
      : nothing}
  </p>`;
}

export function backToFiles(view: Viewer, folder?: string): void {
  if (view.tabId) openPane("explorer", { focusTarget: "body" });
  else {
    if (!closeEditor(view, () => backToFiles(view, folder))) return;
    keepUnsentSelection(view.element);
    view.previewRequest?.abort();
    view.file = null;
    view.repaint();
  }
  if (folder !== undefined) view.revealFolder?.(folder);
}

/** PDFs written only in ASCII still preview as PDFs, not as text. */
const pdfAsFile = (preview: ExplorerPreview): ExplorerPreview =>
  preview.kind === "text" && /\.pdf$/i.test(preview.path)
    ? { ...preview, kind: "binary", text: undefined, next: null }
    : preview;

/** A binary file the Files renderers can show, identified by extension as in Files. */
function binaryFile(view: Viewer): SessionFile | null {
  const item = view.preview;
  if (item?.kind !== "binary") return null;
  const name = item.path.split("/").at(-1)!;
  const kind = /\.pdf$/i.test(name)
    ? "pdf"
    : /\.(?:docx|xlsx|xls|ods|pptx)$/i.test(name)
      ? "document"
      : /\.(?:mp3|m4a|wav|ogg|oga|opus|flac)$/i.test(name)
        ? "audio"
        : /\.(?:mp4|m4v|webm|ogv|mov)$/i.test(name)
          ? "video"
          : null;
  if (!kind) return null;
  const path = absolutePath(item.root, item.path);
  return {
    key: `${path}\n${item.version}`,
    storage: "path",
    name,
    size: item.size,
    media_type: "application/octet-stream",
    preview: kind,
    references: 1,
    sources: [],
    download_url: endpoint(
      view.cid,
      "GET /api/conversations/{cid}/tree/raw",
      pinned(view, { path }),
    ),
    ...(kind === "audio" || kind === "video"
      ? {
          media_url: endpoint(
            view.cid,
            "GET /api/conversations/{cid}/tree/raw",
            pinned(view, { path, media: "1" }),
          ),
        }
      : {}),
  };
}

function readOnlyReason(item: ExplorerPreview) {
  if (
    !can("message") ||
    (previewFormat(item.path) === "Markdown" && !can("operate"))
  )
    return "This view has read-only access.";
  if (!item.canonicalPath)
    return "This server doesn’t identify the save destination.";
  if (item.size > MAX_PREVIEW)
    return "Read only. Editing is limited to 256 KB.";
  return item.next !== null ? "Load the whole file to edit it." : null;
}

function preview(view: Viewer): TemplateResult {
  const binary = binaryFile(view);
  const item = view.preview;
  const format = previewFormat(view.file!);
  const switching = view.formattedLoading === "switch";
  const showingHtml = view.formattedPreview && format === "HTML";
  const markdown = view.formattedPreview && format === "Markdown";
  const destination = visiblePath(item?.canonicalPath || filePath(view));
  const slash = destination.lastIndexOf("/") + 1;
  const aliased =
    !!item?.canonicalPath && item.canonicalPath !== filePath(view);
  const text =
    !view.formattedLoading &&
    (item?.kind === "text" || (view.editing && item?.kind === "missing"));
  const code = text && !markdown;
  const readingMarkdown = markdown && !view.editingMarkdown;
  const reason = text && readOnlyReason(item);
  const writable = text && !showingHtml && !reason && !!item.canonicalPath;
  const showPath = !!view.editing || (writable && aliased);
  const modes =
    view.formattedLoading !== "open" &&
    !view.editing &&
    item?.kind === "text" &&
    format === "HTML";
  return html`<div
      class="explorer-filebar"
      data-theme-protected="file-destination"
    >
      <button
        class="icon-btn explorer-back"
        aria-label="Back to files"
        title="Back to files"
        @click=${() => backToFiles(view)}
      >
        ${unsafeHTML(BACK_ICON)}
      </button>
      <button
        class="explorer-filename ${showPath
          ? "editing"
          : ""} ${view.pathExpanded ? "expanded" : ""}"
        title=${destination}
        aria-label=${`${showPath && aliased ? "Saves to " : ""}${destination}`}
        aria-expanded=${String(view.pathExpanded)}
        @click=${() => {
          view.pathExpanded = !view.pathExpanded;
          view.repaint();
        }}
      >
        ${showPath && aliased
          ? html`<span class="explorer-saves-to">Saves to</span>`
          : nothing}
        <bdi dir="ltr"
          >${slash > 1
            ? html`<span class="explorer-folder"
                  >${destination.slice(0, slash)}</span
                ><span class="explorer-name"
                  ><bdi dir="ltr">${destination.slice(slash)}</bdi></span
                >`
            : html`<span class="explorer-name"
                ><bdi dir="ltr">${destination}</bdi></span
              >`}</bdi
        >
      </button>
      ${modes
        ? fileViewModes(
            `${format} view`,
            view.formattedPreview || switching,
            item.size > MAX_PREVIEW ||
              !!view.previewError ||
              !!view.htmlFrameFailed,
            (preview) => {
              if (switching) {
                if (!preview) {
                  view.previewRequest?.abort();
                  view.previewLoading = false;
                  view.formattedLoading = undefined;
                  view.repaint();
                }
                return;
              }
              if (preview === view.formattedPreview) return;
              keepUnsentSelection(view.element);
              if (preview && item.next !== null) {
                void loadPreview(view, view.file!, "switch");
                return;
              }
              view.formattedPreview = preview;
              view.repaint();
            },
          )
        : nothing}
      ${code && !showingHtml
        ? html`<button
            class="btn sm quiet"
            title="Find (Ctrl+F or Cmd+F)"
            @click=${() => view.code?.editor?.find()}
          >
            Find
          </button>`
        : nothing}
      ${view.editing && format !== "Markdown"
        ? html`<button
            class="btn sm"
            @click=${() => {
              if (closeEditor(view, () => view.repaint())) view.repaint();
            }}
          >
            Cancel
          </button>`
        : nothing}
      ${view.editing || (writable && !readingMarkdown)
        ? html`<button
            class="btn sm primary"
            title="Save (Ctrl+S or Cmd+S)"
            ?disabled=${view.saving || !view.editing}
            @click=${() => saveFile(view)}
          >
            ${view.saving ? "Saving…" : "Save"}
          </button>`
        : nothing}
      ${item?.kind === "missing" || view.editing
        ? nothing
        : html`<a
            class="explorer-download"
            href=${endpoint(
              view.cid,
              "GET /api/conversations/{cid}/tree/raw",
              pinned(view, { path: filePath(view) }),
            )}
            download
            aria-label="Download file"
            title="Download file"
            >${unsafeHTML(FILE_DOWNLOAD_ICON)}</a
          >`}
    </div>
    ${code && !showingHtml && view.revealFolder ? breadcrumbs(view) : nothing}
    ${modes && (item.size > MAX_PREVIEW || view.htmlFrameFailed)
      ? html`<p class="html-file-note" role="status">
          ${item.size > MAX_PREVIEW ? PREVIEW_TOO_LARGE : HTML_PREVIEW_FAILED}
        </p>`
      : nothing}
    ${view.formattedLoading
      ? html`<p class="explorer-status" role="status">Loading preview…</p>`
      : nothing}
    ${view.saveError ? saveError(view) : nothing}
    ${reason && !showingHtml && !view.previewLoading && item.canonicalPath
      ? html`<p class="explorer-status">${reason}</p>`
      : nothing}
    ${code && !view.previewLoading && (!showingHtml || view.code)
      ? keyed(
          JSON.stringify([view.file, !!reason, !!item.canonicalPath]),
          html`<div class="explorer-code explorer-source-only" aria-busy="true">
            Loading editor…
          </div>`,
        )
      : nothing}
    ${item && !item.canonicalPath && !item.folderMissing
      ? html`<p class="explorer-status" role="alert">
          Update this backend before editing files; it doesn’t identify the save
          destination.
        </p>`
      : nothing}
    ${item?.folderMissing && !view.editing
      ? html`<p class="explorer-status">No file at this path.</p>`
      : nothing}
    ${item?.kind === "missing" && item.canonicalPath && !view.editing
      ? html`<p class="explorer-status">This file doesn’t exist yet.</p>
          ${can("message")
            ? html`<button
                class="btn sm primary explorer-more"
                @click=${() => createFile(view)}
              >
                Create file
              </button>`
            : nothing}`
      : nothing}
    ${view.previewError
      ? html`<p class="explorer-status" role="alert">
          ${view.previewError}
          <button
            class="btn sm"
            @click=${() => void loadFile(view, view.file!)}
          >
            Retry
          </button>
        </p>`
      : nothing}
    ${binary
      ? html`<article
            class="files-detail explorer-binary"
            aria-label=${binary.name}
          >
            ${previewTemplate(view.cid, binary, true)}
          </article>
          <div class="report-comments"></div>
          <div class="report-bar"></div>`
      : item?.kind === "binary"
        ? html`<p class="explorer-status">
            This file cannot be shown as text. Download it to open it.
          </p>`
        : nothing}
    ${view.previewLoading && !view.formattedLoading
      ? html`<p class="explorer-status explorer-source-only" role="status">
          Loading file…
        </p>`
      : nothing}
    ${item?.kind === "text" &&
    item.next !== null &&
    !view.editing &&
    !view.formattedLoading
      ? html`<p class="explorer-status explorer-source-only">
            Showing ${view.previewText.length.toLocaleString()} characters of
            ${(item.size / 1024).toFixed(0)} KB.
          </p>
          ${view.previewText.length < MAX_PREVIEW
            ? html`<button
                class="btn sm explorer-more explorer-source-only"
                ?disabled=${view.previewLoading}
                @click=${() => void loadFile(view, view.file!, true)}
              >
                Load more
              </button>`
            : html`<p class="explorer-status explorer-source-only">
                Download the file to read the rest.
              </p>`}`
      : nothing}
    ${showingHtml
      ? html`<p class="html-file-note">${HTML_OFFLINE_NOTE}</p>
          <div class="explorer-html-preview"></div>`
      : nothing}
    ${text &&
    format === "Markdown" &&
    (markdown || view.markdownRender) &&
    !view.previewLoading
      ? keyed(
          view.file,
          html`<div class="explorer-markdown" ?hidden=${!markdown}></div>`,
        )
      : nothing}
    ${item?.kind === "text" &&
    (!view.editing || markdown) &&
    !view.formattedLoading &&
    !showingHtml
      ? html`<div class="report-comments"></div>`
      : nothing}
    ${text && !showingHtml
      ? html`<div class="doc-review-actions">
          ${!view.editing || markdown
            ? html`<div class="report-bar"></div>`
            : nothing}
          ${format === "Markdown" &&
          (view.editingMarkdown || (writable && !view.previewLoading))
            ? documentEdit(
                !!view.editingMarkdown,
                () => {
                  keepUnsentSelection(view.element);
                  if (!markdown)
                    view.markdownEditor?.replace(
                      view.editing ? view.draft : view.previewText,
                    );
                  view.editingMarkdown = !view.editingMarkdown;
                  view.formattedPreview = true;
                  view.repaint();
                },
                false,
                {
                  source: !markdown,
                  toggle() {
                    keepUnsentSelection(view.element);
                    const offset = markdown
                      ? view.markdownEditor?.sourceOffset()
                      : view.code?.editor?.offset();
                    view.formattedPreview = !markdown;
                    view.repaint();
                    if (markdown && view.code)
                      view.code.focusOffset = offset ?? 0;
                    if (!markdown)
                      view.markdownEditor?.resumeFormatted(
                        view.editing ? view.draft : view.previewText,
                        offset,
                      );
                  },
                },
              )
            : nothing}
        </div>`
      : nothing}`;
}

// Rendered and literal Markdown have different text offsets, even when a
// selected quote occurs in both. Guard both drafts when leaving the file.
function fileCommentId(path: string, markdownPreview: boolean) {
  return markdownPreview ? `explorer:markdown:${path}` : `explorer:${path}`;
}
export function fileCommentKeys(cid: string, path: string) {
  return [false, true].map((mode) =>
    commentKey(cid, fileCommentId(path, mode)),
  );
}
function viewerCommentKeys(view: Viewer) {
  const item = view.preview;
  return item
    ? fileCommentKeys(view.cid, absolutePath(item.root, item.path))
    : [];
}
function draftVersion(base: string | null) {
  return base ? `unsaved draft based on ${base}` : "unsaved new file";
}
function syncComments(view: Viewer): void {
  const { element, preview: item } = view;
  const markdownPreview = !!element.querySelector(
    ".explorer-markdown:not([hidden])",
  );
  if (
    !item ||
    (view.editing && !markdownPreview) ||
    !element.querySelector(".report-doc")
  )
    return bindFileComments(element, view.cid, null);
  const path = absolutePath(item.root, item.path);
  bindFileComments(element, view.cid, {
    noun: "file",
    id: fileCommentId(path, markdownPreview),
    alternateId:
      previewFormat(item.path) === "Markdown"
        ? fileCommentId(path, !markdownPreview)
        : undefined,
    markdownPreview,
    title: item.path.split("/").at(-1)!,
    path,
    version: view.editing ? draftVersion(item.version) : item.version,
  });
}

function breadcrumbs(view: Viewer) {
  const parts = view.file!.split("/");
  parts.pop();
  return html`<nav class="code-path" aria-label="Containing folders">
    ${[view.root.split("/").at(-1) || "Working folder", ...parts].map(
      (name, i) =>
        html`<button
          class="btn sm quiet"
          @click=${() => backToFiles(view, parts.slice(0, i).join("/"))}
        >
          ${visiblePath(name)}
        </button>`,
    )}
  </nav>`;
}

function syncCode(view: Viewer) {
  const host = view.element.querySelector<HTMLElement>(".explorer-code");
  if (view.code?.host === host) return;
  view.code?.controller.abort();
  view.code = undefined;
  const item = view.preview;
  if (!host || !item) return;
  const controller = new AbortController();
  view.code = { host, controller };
  const path = view.element.querySelector<HTMLElement>(".code-path");
  if (path) path.scrollLeft = path.scrollWidth;
  const { signal } = controller;
  void import("../code-editor/index.js")
    .then(({ mountCode }) => {
      if (signal.aborted) return;
      const editor = mountCode(host, {
        path: item.path,
        text: view.editing ? view.draft : view.previewText,
        readonly: !!readOnlyReason(item),
        signal,
        phone,
        diff: () => openFileChanges(view.cid, filePath(view)),
        save: () => void saveFile(view),
        change(text) {
          if (!view.markdownEditor && previewFormat(item.path) === "Markdown")
            view.markdownRender?.abort();
          changeDraft(view, text, signal);
        },
      });
      view.code!.editor = editor;
      host.removeAttribute("aria-busy");
      if (item.kind === "missing" || view.code!.focusOffset !== undefined)
        editor.focus(view.code!.focusOffset);
      syncComments(view);
    })
    .catch(() => {
      if (signal.aborted) return;
      host.removeAttribute("aria-busy");
      host.textContent =
        "Could not load the code editor. Reopen this file to try again.";
    });
}

function syncHtmlPreview(view: Viewer): void {
  const container = view.element.querySelector<HTMLElement>(
    ".explorer-html-preview",
  );
  if (!container || container.dataset.loading) return;
  const text = view.previewText;
  const name = view.file!;
  container.dataset.loading = "true";
  container.setAttribute("role", "status");
  container.textContent = "Loading preview…";
  const ownsView = () =>
    !view.disposed &&
    view.element.contains(container) &&
    view.file === name &&
    view.previewText === text;
  void import("../document-preview.js")
    .then(async ({ htmlFileFrame }) => {
      if (!ownsView()) return;
      const frame = await htmlFileFrame(text, name);
      if (!ownsView()) return;
      container.replaceChildren(frame);
      container.removeAttribute("role");
    })
    .catch(() => {
      if (!ownsView()) return;
      view.formattedPreview = false;
      view.htmlFrameFailed = true;
      view.repaint();
    });
}

function syncMarkdown(view: Viewer): void {
  const container =
    view.element.querySelector<HTMLElement>(".explorer-markdown");
  const editing =
    !!view.editingMarkdown && !!view.preview && !readOnlyReason(view.preview);
  container?.classList.toggle("explorer-markdown-editor", editing);
  if (container?.firstChild && !view.markdownRender?.signal.aborted) {
    view.markdownEditor?.dom.classList.toggle("report-doc", !container.hidden);
    view.markdownEditor?.setEditing(editing);
    return;
  }
  if (container?.hidden) return;
  view.markdownRender?.abort();
  if (!container || !view.preview) return;
  const controller = new AbortController();
  view.markdownRender = controller;
  container.replaceChildren();
  const { root, path } = view.preview;
  const options = {
    title: path.split("/").at(-1)!,
    agentId: view.cid,
    signal: controller.signal,
    documentPath: absolutePath(root, path),
    doubleClickImages: true,
  };
  const text = view.editing ? view.draft : view.previewText;
  container.textContent = "Loading Markdown…";
  void import("../markdown-editor/index.js")
    .then(({ mountEditor }) => {
      if (controller.signal.aborted) return;
      view.markdownEditor = mountEditor(
        container,
        { ...options, externalSource: true, reading: true },
        text,
        (text) => changeDraft(view, text, controller.signal),
        () => void saveFile(view),
      );
      controller.signal.addEventListener(
        "abort",
        () => {
          view.markdownEditor = undefined;
        },
        { once: true },
      );
      syncMarkdown(view);
      syncComments(view);
    })
    .catch(() => {
      if (controller.signal.aborted) return;
      view.formattedPreview = false;
      controller.abort();
      view.saveError =
        "Couldn’t open the formatted editor. You can still edit the Markdown source.";
      view.repaint();
    });
}

export function renderExplorer(
  view: Viewer,
  browse?: () => TemplateResult,
): void {
  if (view.disposed) return;
  render(
    html`<section
      class="explorer ${view.file && view.formattedPreview
        ? "explorer-preview-mode"
        : ""}"
      aria-label=${view.tabId ? visiblePath(view.file!) : "Working folder"}
    >
      ${view.notice
        ? html`<p class="explorer-status" role="status">${view.notice}</p>`
        : nothing}
      ${view.file ? preview(view) : browse?.()}
    </section>`,
    view.element,
  );
  syncMarkdown(view);
  syncCode(view);
  syncComments(view);
  if (view.element.querySelector(".explorer-binary"))
    mountViewers(view.element);
  else releaseViewers(view.element);
  syncHtmlPreview(view);
}

export function viewerAt(element: HTMLElement): Viewer | undefined {
  return viewers.get(element);
}

export function copyPath(
  view: Viewer,
  path: string,
  root?: string | null,
): void {
  const element = view.element;
  const copiedPath = root ? absolutePath(root, path) : path;
  const focused = document.activeElement;
  void copyText(copiedPath).then((ok) => {
    if (view.disposed || !element.isConnected) return;
    view.notice = ok ? "Path copied." : "Could not copy path.";
    view.repaint();
    if (
      focused instanceof HTMLElement &&
      element.contains(focused) &&
      document.activeElement === document.body
    )
      focused.focus({ preventScroll: true });
  });
}

export function navigateFile(view: Viewer, command: PaneNavigation): boolean {
  if (!view.file) return false;
  if (command === "copy") {
    copyPath(view, view.file, view.preview?.root);
    return true;
  }
  const section = command === "previous-section" || command === "next-section";
  if (!section) return false;
  const index = view.filePaths.indexOf(view.file);
  const path = view.filePaths[index + (command === "next-section" ? 1 : -1)];
  if (index >= 0 && path) {
    void openFile(view, path);
    if (view.file === path) view.element.focus({ preventScroll: true });
  }
  return true;
}

function stopViewer(view: Viewer): void {
  view.previewRequest?.abort();
  view.markdownRender?.abort();
  view.previewLoading = false;
  releaseViewers(view.element);
}

export const viewerCache: Pick<
  PaneCacheDef,
  "version" | "generation" | "resume" | "dispose"
> = {
  dispose(element) {
    viewers.get(element)?.code?.controller.abort();
  },
  version: 1,
  generation: () => "staged-comments",
  resume(element) {
    const view = viewers.get(element);
    if (view) {
      view.disposed = false;
      if (
        view.formattedLoading &&
        view.file &&
        view.previewRequest?.signal.aborted
      ) {
        if (view.preview) continueFormattedPreview(view, view.file);
        else void loadFile(view, view.file);
      }
      view.repaint();
    }
  },
};

export function viewerFor(
  element: HTMLElement,
  cid: string,
  options: {
    root: () => string;
    tabId?: string;
    repaint?: () => void;
    listedPaths?: () => string[];
    revealFolder?: (path: string) => void;
  },
): Viewer {
  loadExplorerStyle();
  const prior = viewers.get(element);
  if (prior && prior.cid === cid && !prior.disposed) return prior;
  if (!boxComments.has(element)) {
    boxComments.add(element);
    installBoxComments(element);
    element.addEventListener("keydown", (event) => {
      const current = viewers.get(element);
      if (
        current?.editing &&
        current.formattedPreview &&
        !current.editingMarkdown &&
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "s"
      ) {
        event.preventDefault();
        void saveFile(current);
      }
    });
    // Keep the file open if the other reading mode still has comments.
    element.addEventListener("comments-submitting", (event) => {
      const current = viewers.get(element);
      if (current && viewerCommentKeys(current).some(pendingFor))
        event.stopPropagation();
    });
  }
  if (prior) {
    stopViewer(prior);
    prior.code?.controller.abort();
    prior.disposed = true;
  }
  const view: Viewer = {
    cid,
    element,
    get root() {
      return options.root();
    },
    tabId: options.tabId,
    repaint: options.repaint ?? (() => renderExplorer(view)),
    listedPaths: options.listedPaths ?? (() => []),
    revealFolder: options.revealFolder,
    file: null,
    filePaths: [],
    notice: "",
    previewText: "",
    formattedPreview: false,
    previewError: "",
    previewLoading: false,
    editing: false,
    draft: "",
    editBase: null,
    saving: false,
    saveError: "",
    conflict: false,
    pathExpanded: false,
    disposed: false,
  };
  viewers.set(element, view);
  return view;
}

export function leaveViewer(element: HTMLElement): void {
  const view = viewers.get(element);
  if (!view) return;
  stopViewer(view);
  view.disposed = true;
  for (const key of viewerCommentKeys(view))
    if (key && !pendingFor(key)) dropComments(key);
  if (commentMount.current === element) commentMount.current = null;
}

export function seedTab(
  view: Viewer,
  path: string,
  paths: string[],
  preview: ExplorerPreview,
): void {
  view.file = path;
  view.filePaths = paths;
  if (view.tabSeed !== preview) {
    view.tabSeed = preview;
    view.preview = pdfAsFile(preview);
    view.editingMarkdown = !!view.editing;
    view.previewText = view.preview.text ?? "";
    view.previewError = "";
    view.formattedPreview = false;
    view.htmlFrameFailed = false;
    continueFormattedPreview(view, path);
  }
  view.repaint();
}
