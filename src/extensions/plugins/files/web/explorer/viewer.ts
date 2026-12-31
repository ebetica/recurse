// One file viewer per pane body, shared by inline Explorer and file tabs.
// Draft text stays in memory and the save request; the agent sees only the path.
// Reading modes keep separate comment anchors. Preview sends the formatted
// quote and file version, not line numbers from the rendered document.
import { html, nothing, render, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { BACK_ICON, FILE_DOWNLOAD_ICON } from "recurse/ui";
import {
  documentEdit,
  loadMarkdown,
  type mountEditor,
} from "recurse/document-view";
import { parseConversationId } from "recurse/api";
import { comments, commentKey } from "recurse/comments";
import {
  absolutePath,
  backendFor,
  endpoint,
  read,
  page,
  openTab,
  type ExplorerPreview,
  type PaneContext,
  type PaneNavigation,
} from "./io";
import {
  fileViewModes,
  HTML_OFFLINE_NOTE,
  HTML_PREVIEW_FAILED,
  isHtmlFile,
  PREVIEW_TOO_LARGE,
} from "./html";

const keyed = (key: string | null, template: TemplateResult) =>
  repeat(
    [key],
    (value) => value,
    () => template,
  );
type CommentView = ReturnType<Parameters<typeof comments>[1]["view"]>;
interface Source {
  preview?: ExplorerPreview;
  text: string;
  formatted: boolean;
  editingMarkdown?: boolean;
}
interface Edit {
  cid: string;
  path: string;
  machine?: string;
  source: Source;
  viewer?: Viewer;
  draft: string;
  saving: boolean;
  saveError: string;
  conflict: boolean;
}
export interface Viewer {
  cid: string;
  element: HTMLElement;
  notes: ReturnType<typeof comments>;
  info: CommentView;
  readonly root: string;
  file: string | null;
  tabId?: string;
  filePaths: string[];
  notice: string;
  source: Source;
  edit?: Edit;
  formattedLoading?: "open" | "switch";
  htmlFrameFailed?: boolean;
  previewMount?: { host: HTMLElement; controller: AbortController };
  markdownRender?: AbortController;
  markdownEditor?: ReturnType<typeof mountEditor>;
  code?: {
    host: HTMLElement;
    controller: AbortController;
    editor?: Awaited<ReturnType<typeof page.view>>;
    focusOffset?: number;
  };
  revealFolder?: (path: string) => void;
  tabSeed?: ExplorerPreview;
  previewError: string;
  previewLoading: boolean;
  previewRequest?: AbortController;
  pathExpanded: boolean;
  disposed: boolean;
  repaint: () => void;
  listedPaths: () => string[];
}
const viewers = new WeakMap<HTMLElement, Viewer>();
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
const edits = new Set<Edit>();
const unsaved = (edit: Edit) => edit.saving || edit.draft !== edit.source.text;

let resume: (() => void) | undefined;
export function protectEdits() {
  const { signal } = page;
  for (const event of [
    "beforeunload",
    "recurse:update-ready",
    "recurse:auth-expired",
  ])
    window.addEventListener(
      event,
      (event) => {
        if (hasUnsaved()) event.preventDefault();
      },
      { signal },
    );
  window.addEventListener("recurse:tree-authoritative", retryStop, { signal });
  page.guardStop((retry) => {
    if (!hasUnsaved()) return true;
    resume = retry;
    return false;
  });
  signal.addEventListener("abort", () => {
    resume = undefined;
    edits.clear();
    pending.clear();
  });
}

function saved(edit: Edit) {
  edits.delete(edit);
  retryStop();
}
function retryStop() {
  if (resume && !hasUnsaved()) {
    queueMicrotask(resume);
    resume = undefined;
  }
}
function finish(edit: Edit) {
  saved(edit);
  if (edit.viewer) edit.viewer.edit = undefined;
}

function findEdit(cid: string, path: string, machine?: string, free = false) {
  for (const edit of edits)
    if (
      (!free || !edit.viewer) &&
      edit.cid === cid &&
      edit.path === path &&
      edit.machine === machine
    )
      return edit;
  return undefined;
}

export function draftPreview(cid: string, path: string, machine?: string) {
  const source = findEdit(cid, path, machine)?.source;
  // The final GET chunk owns the version, not the complete text.
  return source?.preview && { ...source.preview, text: source.text };
}

function restoreDraft(view: Viewer, machine?: string) {
  const edit = findEdit(view.cid, filePath(view), machine, true);
  if (!edit) return false;
  edit.viewer = view;
  view.edit = edit;
  view.source = edit.source;
  return true;
}

let askingDiscard = false;
const dropDraft = (view: Viewer): void => {
  if (view.edit) finish(view.edit);
  view.markdownRender?.abort();
  view.code?.controller.abort();
  view.code = undefined;
};

/** Unsaved text asks first and returns false; Discard drops it, then `retry`. */
function closeEditor(view: Viewer | undefined, retry: () => void): boolean {
  if (!view?.edit || page.agent(view.cid)?.removed) return true;
  const { edit } = view;
  if (unsaved(edit)) {
    if (askingDiscard) return false;
    askingDiscard = true;
    void page
      .confirm({
        title: `Discard your unsaved changes to ${visiblePath(view.file!)}?`,
        keep: "Keep editing",
        confirm: "Discard",
      })
      .then((discard) => {
        askingDiscard = false;
        if (!discard || view.edit !== edit) return;
        dropDraft(view);
        retry();
      });
    return false;
  }
  dropDraft(view);
  return true;
}

/** Whether a file, or with no arguments any file, has unsaved edits. */
export function hasUnsaved(
  ...file: [] | [cid: string, path: string, machine: string | undefined]
): boolean {
  return file.length
    ? !!findEdit(...file) && !page.agent(file[0])?.removed
    : [...edits].some((edit) => !page.agent(edit.cid)?.removed);
}

export function guardViewerClose(
  element: HTMLElement,
  retry: () => void,
  updating?: boolean,
): boolean {
  if (updating) return true;
  const view = viewers.get(element);
  return closeEditor(view, () => {
    view?.repaint();
    retry();
  });
}

const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|svg)$/i;

/** Images open in the image tab, never in an Explorer view. */
export const isImagePath = (path: string): boolean => IMAGE_FILE.test(path);

function imageFile(cid: string, path: string, machine?: string) {
  return {
    path,
    name: path.split("/").at(-1)!,
    url: endpoint(cid, "GET /api/conversations/{cid}/path-image", {
      path,
      v: String(Date.now()),
      ...(machine ? { machine } : {}),
    }),
  };
}

export function openPicture(cid: string, path: string, machine?: string) {
  page.openImage(cid, imageFile(cid, path, machine));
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
  const gallery = paths.map((item) =>
    imageFile(
      view.cid,
      absolutePath(view.root, item),
      view.source.preview?.machine ?? view.tabSeed?.machine,
    ),
  );
  page.openImage(view.cid, gallery[paths.indexOf(path)]!, {
    gallery,
    opener: (image) =>
      document.querySelector<HTMLElement>(
        `.pane-body[data-pane="explorer"] :is(.explorer-row,.explorer-result)[data-path="${CSS.escape(folder + image.name)}"]`,
      ),
  });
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
    const preview =
      draftPreview(view.cid, filePath(view, path)) ??
      (await read<ExplorerPreview>(
        view.cid,
        endpoint(view.cid, "GET /api/conversations/{cid}/tree/file", { path }),
        controller.signal,
      ));
    if (controller.signal.aborted || view.disposed) return;
    const paths = view.file ? view.filePaths : view.listedPaths();
    const opened = openTab(view.cid, preview, paths);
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
    view.notes.stage();
    if (!view.file) view.filePaths = view.listedPaths();
    view.notice = "";
    view.file = path;
    view.source = { text: "", formatted: false };
    view.htmlFrameFailed = false;
    if (restoreDraft(view)) {
      view.previewRequest?.abort();
      view.previewLoading = false;
      view.formattedLoading = undefined;
      view.previewError = "";
      return view.repaint();
    }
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
        view.source.preview?.kind === "text" &&
        view.source.preview.size <= MAX_PREVIEW &&
        view.source.preview.next !== null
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
  const environment = view.source.preview?.machine ?? view.tabSeed?.machine;
  return environment ? { ...query, machine: environment } : query;
}

async function readFileChunk(view: Viewer, path: string, signal: AbortSignal) {
  const query = pinned(view, { path: filePath(view, path) });
  const previous = view.source.preview;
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
  view.source.preview = pdfAsFile(preview);
  view.source.text += view.source.preview.text ?? "";
}

async function completeFormattedPreview(
  view: Viewer,
  path: string,
  signal: AbortSignal,
) {
  while (!signal.aborted && !view.disposed) {
    const item = view.source.preview;
    if (item?.kind !== "text") return;
    if (item.size > MAX_PREVIEW) {
      view.source.formatted = previewFormat(path) === "Markdown";
      return;
    }
    if (item.next === null) {
      view.source.formatted = true;
      return;
    }
    await readFileChunk(view, path, signal);
  }
}

function continueFormattedPreview(view: Viewer, path: string) {
  view.formattedLoading = undefined;
  const item = view.source.preview;
  if (item?.kind !== "text") return;
  if (item.size > MAX_PREVIEW) {
    view.source.formatted = previewFormat(path) === "Markdown";
    return;
  }
  if (!previewFormat(path)) {
    if (item.next !== null) void loadPreview(view, path, "remaining");
    return;
  }
  if (item.next === null) view.source.formatted = true;
  else void loadPreview(view, path, "remaining");
}

function startEdit(view: Viewer): Edit {
  const { source, cid } = view;
  view.notice = "";
  return (view.edit = {
    cid,
    path: filePath(view),
    machine: source.preview!.machine,
    source,
    viewer: view,
    draft: source.text,
    saving: false,
    saveError: "",
    conflict: false,
  });
}

function createFile(view: Viewer) {
  startEdit(view);
  view.source.formatted = view.source.editingMarkdown =
    previewFormat(view.file!) === "Markdown";
  view.repaint();
}

async function saveFile(view: Viewer, overwrite = false): Promise<void> {
  const { edit } = view;
  if (!edit || edit.saving) return;
  const { cid, path, machine, source, draft: text } = edit;
  const preview = source.preview!;
  const query: Record<string, string> = {
    path,
    canonicalPath: preview.canonicalPath,
  };
  if (machine) query.machine = machine;
  if (preview.kind !== "missing") query.version = preview.version;
  if (overwrite) query.overwrite = "true";
  edits.add(edit);
  edit.saving = true;
  edit.saveError = "";
  edit.conflict = false;
  view.repaint();
  try {
    const response = await backendFor(cid).call(
      "PUT /api/conversations/{cid}/tree/file",
      {
        params: { cid: parseConversationId(cid).cid },
        query,
        init: {
          headers: { "content-type": "text/plain;charset=utf-8" },
          body: text,
        },
      },
      { timeoutMs: 60_000 },
    );
    const data: ExplorerPreview & { detail?: unknown } = await response.json();
    if (!response.ok) {
      edit.conflict =
        response.status === 409 &&
        [
          "The file changed on disk since you opened it.",
          "A file with this name already exists.",
        ].includes(String(data.detail));
      edit.saveError =
        response.status === 405
          ? "This backend can’t save files yet. Update it, then try again."
          : typeof data.detail === "string"
            ? data.detail
            : "Could not save the file; try again.";
      return;
    }
    const current = edit.viewer;
    // A discarded PUT may have written the file. Refresh only its unchanged reader.
    const reader =
      current &&
      !current.edit &&
      !current.disposed &&
      current.source === source &&
      source.preview === preview;
    if (edits.has(edit) || reader) {
      // PUT returns only the first chunk. Keep the saved document paired with its new version.
      if (data.next !== null && data.kind === "text")
        Object.assign(data, { next: null, text });
      source.preview = data;
      source.text = data.text ?? "";
      if (reader) {
        dropDraft(current);
        current.repaint();
      } else if (edit.draft === text) {
        if (current) current.notice = "Saved.";
        if (current && previewFormat(path) === "Markdown")
          current.notes.stage();
      }
    }
    void page.send(cid, `I edited ${path}`).then((told) => {
      if (told || current?.source.preview !== data || current.edit) return;
      current.notice = "Saved, but the agent wasn’t told. Tell it yourself.";
      current.repaint();
    });
  } catch {
    edit.saveError = "Could not save the file; try again.";
  } finally {
    edit.saving = false;
    if (edits.has(edit)) {
      if (!unsaved(edit)) finishClean(edit);
      edit.viewer?.repaint();
    }
  }
}

function finishClean(edit: Edit) {
  if (edit.viewer && edit.source.preview?.kind === "missing") saved(edit);
  else finish(edit);
}

function changeDraft(view: Viewer, text: string, signal: AbortSignal) {
  if (signal.aborted) return;
  const prior = view.edit;
  const edit = prior ?? startEdit(view);
  edit.draft = text;
  if (unsaved(edit)) edits.add(edit);
  else finishClean(edit);
  if (prior !== view.edit)
    queueMicrotask(() => {
      if (signal.aborted) return;
      view.notes.stage();
      view.repaint();
    });
}

function saveError(view: Viewer): TemplateResult {
  return html`<p class="explorer-status" role="alert">
    ${view.edit?.saveError}
    ${view.edit?.conflict
      ? html`<button class="btn sm" @click=${() => saveFile(view, true)}>
          Overwrite
        </button>`
      : nothing}
  </p>`;
}

export function backToFiles(view: Viewer, folder?: string): void {
  if (view.tabId) page.pane("explorer").open();
  else {
    if (!closeEditor(view, () => backToFiles(view, folder))) return;
    view.notes.stage();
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

function rawUrl(view: Viewer, media = false) {
  return endpoint(
    view.cid,
    "GET /api/conversations/{cid}/tree/raw",
    pinned(view, { path: filePath(view), ...(media ? { media: "1" } : {}) }),
  );
}

const currentText = (view: Viewer) => view.edit?.draft ?? view.source.text;

function shownFile(view: Viewer, item: ExplorerPreview, media = false) {
  return {
    agent: view.cid,
    name: item.path,
    size: item.size,
    url: rawUrl(view, media),
    get text() {
      return item.kind === "binary" ? undefined : currentText(view);
    },
  };
}

function readOnlyReason(item: ExplorerPreview) {
  if (
    !page.access().canMessage ||
    (previewFormat(item.path) === "Markdown" && !page.access().canOperate)
  )
    return "This view has read-only access.";
  if (!item.canonicalPath)
    return "This server doesn’t identify the save destination.";
  if (item.size > MAX_PREVIEW)
    return "Read only. Editing is limited to 256 KB.";
  return item.next !== null ? "Load the whole file to edit it." : null;
}

function preview(view: Viewer): TemplateResult {
  const item = view.source.preview;
  const format = previewFormat(view.file!);
  const switching = view.formattedLoading === "switch";
  const showingHtml = view.source.formatted && format === "HTML";
  const markdown = view.source.formatted && format === "Markdown";
  const destination = visiblePath(item?.canonicalPath || filePath(view));
  const slash = destination.lastIndexOf("/") + 1;
  const aliased =
    !!item?.canonicalPath && item.canonicalPath !== filePath(view);
  const text =
    !view.formattedLoading &&
    (item?.kind === "text" || (view.edit && item?.kind === "missing"));
  const code = text && !markdown;
  const readingMarkdown = markdown && !view.source.editingMarkdown;
  const reason = text && readOnlyReason(item);
  const writable = text && !showingHtml && !reason && !!item.canonicalPath;
  const showPath = !!view.edit || (writable && aliased);
  const modes =
    view.formattedLoading !== "open" &&
    !view.edit &&
    item?.kind === "text" &&
    format === "HTML";
  return html`<div
      class="explorer-filebar"
      data-document-header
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
            view.source.formatted || switching,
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
              if (preview === view.source.formatted) return;
              view.notes.stage();
              if (preview && item.next !== null) {
                void loadPreview(view, view.file!, "switch");
                return;
              }
              view.source.formatted = preview;
              view.repaint();
            },
          )
        : nothing}
      ${code && !showingHtml
        ? html`<button
            class="btn sm quiet"
            title="Find (Ctrl+F or Cmd+F)"
            @click=${() => view.code?.editor?.find?.()}
          >
            Find
          </button>`
        : nothing}
      ${view.edit && format !== "Markdown"
        ? html`<button
            class="btn sm"
            @click=${() => {
              if (closeEditor(view, () => view.repaint())) view.repaint();
            }}
          >
            Cancel
          </button>`
        : nothing}
      ${view.edit || (writable && !readingMarkdown)
        ? html`<button
            class="btn sm primary"
            title="Save (Ctrl+S or Cmd+S)"
            ?disabled=${view.edit?.saving || !view.edit}
            @click=${() => saveFile(view)}
          >
            ${view.edit?.saving ? "Saving…" : "Save"}
          </button>`
        : nothing}
      ${item?.kind === "missing" || view.edit
        ? nothing
        : html`<a
            class="explorer-download"
            href=${rawUrl(view)}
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
    ${view.edit?.saveError ? saveError(view) : nothing}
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
    ${item?.folderMissing && !view.edit
      ? html`<p class="explorer-status">No file at this path.</p>`
      : nothing}
    ${item?.kind === "missing" && item.canonicalPath && !view.edit
      ? html`<p class="explorer-status">This file doesn’t exist yet.</p>
          ${page.access().canMessage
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
    ${item?.kind === "binary"
      ? keyed(
          JSON.stringify([item.path, item.version]),
          html`<article
              class="files-detail explorer-binary"
              data-inline-images
              aria-label=${item.path.split("/").at(-1)!}
            >
              <div class="explorer-binary-body"></div>
            </article>
            <div class="report-comments"></div>
            <div class="report-bar"></div>`,
        )
      : nothing}
    ${view.previewLoading && !view.formattedLoading
      ? html`<p class="explorer-status explorer-source-only" role="status">
          Loading file…
        </p>`
      : nothing}
    ${item?.kind === "text" &&
    item.next !== null &&
    !view.edit &&
    !view.formattedLoading
      ? html`<p class="explorer-status explorer-source-only">
            Showing ${view.source.text.length.toLocaleString()} characters of
            ${(item.size / 1024).toFixed(0)} KB.
          </p>
          ${view.source.text.length < MAX_PREVIEW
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
    (!view.edit || markdown) &&
    !view.formattedLoading &&
    !showingHtml
      ? html`<div class="report-comments"></div>`
      : nothing}
    ${text && !showingHtml
      ? html`<div class="doc-review-actions">
          ${!view.edit || markdown
            ? html`<div class="report-bar"></div>`
            : nothing}
          ${format === "Markdown" &&
          (view.source.editingMarkdown || (writable && !view.previewLoading))
            ? documentEdit(
                !!view.source.editingMarkdown,
                () => {
                  view.notes.stage();
                  if (!markdown)
                    view.markdownEditor?.replace(currentText(view));
                  view.source.editingMarkdown = !view.source.editingMarkdown;
                  view.source.formatted = true;
                  view.repaint();
                },
                false,
                {
                  source: !markdown,
                  toggle() {
                    view.notes.stage();
                    const offset = markdown
                      ? view.markdownEditor?.sourceOffset()
                      : view.code?.editor?.offset?.();
                    view.source.formatted = !markdown;
                    view.repaint();
                    if (markdown && view.code)
                      view.code.focusOffset = offset ?? 0;
                    if (!markdown)
                      view.markdownEditor?.resumeFormatted(
                        currentText(view),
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
const pending = new Set<string>();
function rememberComments(view: Viewer) {
  const key = commentKey(view.cid, view.info.id);
  if (!key) return;
  if (view.notes.pending().count) pending.add(key);
  else pending.delete(key);
}
export function keepComments(cid: string, path?: string) {
  if (path)
    return [false, true].some((mode) =>
      pending.has(commentKey(cid, fileCommentId(path, mode))!),
    );
  return [...pending].some((key) => key.startsWith(cid + "\n"));
}
function draftVersion(base: string | null) {
  return base ? `unsaved draft based on ${base}` : "unsaved new file";
}
function syncComments(view: Viewer): void {
  const {
    element,
    source: { preview: item },
  } = view;
  rememberComments(view);
  const markdownPreview = !!element.querySelector(
    ".explorer-markdown:not([hidden])",
  );
  if (
    !item ||
    (view.edit && !markdownPreview) ||
    !element.querySelector(".report-doc")
  ) {
    if (view.info.id) view.notes.detach();
    view.info.id = null;
    view.info.document = null;
    return;
  }
  const path = absolutePath(item.root, item.path);
  view.info.id = fileCommentId(path, markdownPreview);
  view.info.document = {
    noun: "file",
    id: view.info.id,
    alternateId:
      previewFormat(item.path) === "Markdown"
        ? fileCommentId(path, !markdownPreview)
        : undefined,
    markdownPreview,
    title: item.path.split("/").at(-1)!,
    path,
    version: view.edit ? draftVersion(item.version) : item.version,
  };
  view.notes.attach();
  view.notes.draw({ anchor: view.info.id });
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
  const item = view.source.preview;
  if (!host || !item) return;
  const controller = new AbortController();
  view.code = { host, controller };
  const path = view.element.querySelector<HTMLElement>(".code-path");
  if (path) path.scrollLeft = path.scrollWidth;
  const { signal } = controller;
  void page
    .view(
      host,
      {
        ...shownFile(view, item),
        edit: {
          readonly: !!readOnlyReason(item),
          diff: () => page.showChanges(view.cid, filePath(view)),
          save: () => void saveFile(view),
          change(text) {
            if (!view.markdownEditor && previewFormat(item.path) === "Markdown")
              view.markdownRender?.abort();
            changeDraft(view, text, signal);
          },
        },
      },
      signal,
      {
        ready(editor) {
          view.code!.editor = editor;
          host.removeAttribute("aria-busy");
          if (item.kind === "missing" || view.code!.focusOffset !== undefined)
            editor.focus?.(view.code!.focusOffset);
          syncComments(view);
        },
      },
    )
    .catch(() => {
      if (signal.aborted) return;
      host.removeAttribute("aria-busy");
      host.textContent =
        "Could not load the code editor. Reopen this file to try again.";
    });
}

function syncPreview(view: Viewer): void {
  const host = view.element.querySelector<HTMLElement>(
    ".explorer-html-preview, .explorer-binary-body",
  );
  if (host === view.previewMount?.host) return;
  view.previewMount?.controller.abort();
  view.previewMount = undefined;
  const item = view.source.preview;
  if (!host || !item) return;
  const controller = new AbortController();
  const { signal } = controller;
  view.previewMount = { host, controller };
  const binary = item.kind === "binary";
  const media =
    /\.(?:mp3|m4a|wav|ogg|oga|opus|flac|mp4|m4v|webm|ogv|mov)$/i.test(
      item.path,
    );
  const unsupported =
    binary && !media && !/\.(?:pdf|docx|xlsx|xls|ods|pptx)$/i.test(item.path);
  void page
    .view(host, shownFile(view, item, media), signal, {
      ready: () => syncComments(view),
      draw: unsupported
        ? (body) => {
            render(
              html`<p class="explorer-status">
                This file cannot be shown as text. Download it to open it.
              </p>`,
              body,
            );
          }
        : undefined,
    })
    .catch((error) => {
      if (signal.aborted) return;
      if (binary) {
        host.textContent = error.message || "Couldn’t display this file.";
        return;
      }
      view.source.formatted = false;
      view.htmlFrameFailed = true;
      view.repaint();
    });
}

function syncMarkdown(view: Viewer): void {
  const container =
    view.element.querySelector<HTMLElement>(".explorer-markdown");
  const { preview: item, editingMarkdown } = view.source;
  const editing = !!editingMarkdown && !!item && !readOnlyReason(item);
  container?.classList.toggle("explorer-markdown-editor", editing);
  if (container?.firstChild && !view.markdownRender?.signal.aborted) {
    view.markdownEditor?.dom.classList.toggle("report-doc", !container.hidden);
    view.markdownEditor?.setEditing(editing);
    return;
  }
  if (container?.hidden) return;
  view.markdownRender?.abort();
  if (!container || !item) return;
  const controller = new AbortController();
  view.markdownRender = controller;
  container.replaceChildren();
  const { root, path } = item;
  const options = {
    title: path.split("/").at(-1)!,
    agentId: view.cid,
    documentPath: absolutePath(root, path),
    machine: item.machine,
    doubleClickImages: true,
  };
  void page
    .view(container, shownFile(view, item), controller.signal, {
      async draw(container, signal) {
        container.textContent = "Loading Markdown…";
        const { mountEditor } = await loadMarkdown();
        if (signal.aborted) return;
        view.markdownEditor = mountEditor(
          container,
          { ...options, signal, externalSource: true, reading: true },
          currentText(view),
          (text) => changeDraft(view, text, signal),
          () => void saveFile(view),
        );
        signal.addEventListener(
          "abort",
          () => {
            view.markdownEditor = undefined;
          },
          { once: true },
        );
      },
      ready() {
        syncMarkdown(view);
        syncComments(view);
      },
    })
    .catch(() => {
      if (controller.signal.aborted) return;
      view.source.formatted = false;
      controller.abort();
      view.notice =
        "Couldn’t open the formatted editor. You can still edit the Markdown source.";
      view.repaint();
    });
}

export function renderExplorer(
  view: Viewer,
  browse?: () => TemplateResult,
): void {
  if (view.disposed) return;
  if (view.file && !view.info.id) view.notes.attach();
  render(
    html`<section
      class="explorer ${view.file && view.source.formatted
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
  syncPreview(view);
  syncComments(view);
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
  void page.copyText(copiedPath).then((ok) => {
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
    copyPath(view, view.file, view.source.preview?.root);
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
  view.previewMount?.controller.abort();
  view.previewMount = undefined;
}

function disposeViewer(view: Viewer) {
  if (view.edit) view.edit.viewer = undefined;
  view.edit = undefined;
  view.code?.controller.abort();
}

export function resumeViewer(element: HTMLElement, ctx: PaneContext) {
  if (!ctx.resumed) return;
  const view = viewers.get(element);
  if (view) {
    view.disposed = false;
    if (
      view.formattedLoading &&
      view.file &&
      view.previewRequest?.signal.aborted
    ) {
      if (view.source.preview) continueFormattedPreview(view, view.file);
      else void loadFile(view, view.file);
    }
    view.repaint();
  }
}

export function viewerFor(
  element: HTMLElement,
  cid: string,
  options: {
    signal: AbortSignal;
    root: () => string;
    tabId?: string;
    repaint?: () => void;
    listedPaths?: () => string[];
    revealFolder?: (path: string) => void;
  },
): Viewer {
  const prior = viewers.get(element);
  if (prior && prior.cid === cid && !prior.disposed) return prior;
  if (!prior) {
    element.addEventListener("keydown", (event) => {
      const current = viewers.get(element);
      if (
        current?.edit &&
        current.source.formatted &&
        !current.source.editingMarkdown &&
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
      if (!current) return;
      rememberComments(current);
      const path = current.info.document?.path;
      if (path && keepComments(current.cid, path)) event.stopPropagation();
    });
  }
  if (prior) {
    stopViewer(prior);
    disposeViewer(prior);
    prior.disposed = true;
  }
  let notes: ReturnType<typeof comments> | undefined;
  const info: CommentView = { agent: cid, id: null, document: null };
  const view: Viewer = {
    cid,
    element,
    info,
    get notes() {
      return (notes ??= comments(element, {
        view: () => info,
        signal: options.signal,
      }));
    },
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
    source: { text: "", formatted: false },
    previewError: "",
    previewLoading: false,
    pathExpanded: false,
    disposed: false,
  };
  options.signal.addEventListener("abort", () => disposeViewer(view), {
    once: true,
  });
  viewers.set(element, view);
  return view;
}

export function leaveViewer(element: HTMLElement): void {
  const view = viewers.get(element);
  if (!view) return;
  stopViewer(view);
  view.disposed = true;
  if (view.info.id) view.notes.detach();
  rememberComments(view);
}

export function seedTab(
  view: Viewer,
  path: string,
  paths: string[],
  preview: ExplorerPreview,
): void {
  view.file = path;
  view.filePaths = paths;
  if (!view.edit && view.tabSeed !== preview) {
    view.tabSeed = preview;
    if (restoreDraft(view, preview.machine)) return view.repaint();
    const item = pdfAsFile(preview);
    view.source = { preview: item, text: item.text ?? "", formatted: false };
    view.previewError = "";
    view.htmlFrameFailed = false;
    continueFormattedPreview(view, path);
  }
  view.repaint();
}
