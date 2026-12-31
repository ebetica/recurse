// Every image opens in one image tab: a dock tab on desktop, a pane on phones.
// The tab is the full viewer (zoom, gallery, box comments, drawing, download);
// stepping replaces the tab's image, so a gallery never opens more tabs.
import type { PluginWeb } from "../../src/shared/plugin.js";
import { html, nothing, render } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import {
  ATTACHMENT_FILE_ICON,
  FILE_DOWNLOAD_ICON,
  NEXT_ICON,
  PEN_ICON,
  PREVIOUS_ICON,
} from "../icons.js";
import { scrollToLatest } from "../conversation/index.js";
import { conversationUiState } from "../conversation-ui-state/index.js";
import { state } from "../state.js";
import { backendFor } from "../backends/index.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { isTextEditorTarget } from "../../src/shared/keyboard_target.js";
import { apiPath } from "../../src/shared/api/index.js";
import { installBoxComments } from "../comments/box/index.js";
import {
  docImageComments,
  showDocImageComments,
  handleCommentShortcut,
  guardUnsentComment,
} from "../comments/index.js";
import {
  closeFocusedPaneFromKeyboard,
  hasCoveredFullscreenPane,
  setPaneFullscreen,
  openFileTab,
  openPane,
  replaceFileTab,
  syncPanes,
} from "../panes.js";
import { decodeFileTabKey, registerFileTabSource } from "../panes/index.js";
import { phoneNavigation } from "../phone-nav.js";
import { leavePhonePane } from "../browser-history.js";
import { requestUiStatus } from "../ui-events.js";
import type { PaneContext, PaneNavigation } from "../types.js";
import {
  closeDrawingFromKeyboard,
  drawOn,
  installImageCommentLayout,
  installReferenceImageViewer,
  panZoomedImage,
} from "../image-preview/index.js";
import {
  allFiles,
  attachmentFile,
  downloadHref,
  entry,
  imageHref,
  subscribeFilesCollection,
} from "./collection.js";
import { syncComments, type FileCommentElement } from "./comments.js";
import { versionGroups, type SessionFile } from "./model.js";
import {
  detailImage,
  iconButton,
  knownAspect,
  localImageRoute,
  previewTemplate,
  previewPending,
  releaseViewers,
  syncDrawButton,
  thumbnailHref,
} from "./preview.js";
import { coarsePointer, installSwipe } from "./swipe.js";

interface ImageViewerHooks {
  showAttachment(cid: string, id: string): Promise<void>;
}

let hooks: ImageViewerHooks;

export function configureImageViewer(options: ImageViewerHooks): void {
  hooks = options;
  installReferenceImageViewer(
    () => state.selectedId,
    (cid, image, file) => {
      const doc = docImageComments(image);
      if (doc) {
        file.key = JSON.stringify([
          doc.selId,
          doc.selectedPage,
          doc.contentInfo?.version,
          doc.docImage!.index,
          file.key,
        ]);
        file.path = undefined;
      }
      openImage(cid, file, null, true, undefined, doc);
    },
    enlargeFileImage,
  );
}

interface Shown {
  cid: string;
  file: SessionFile;
  /** Null steps through the conversation's images. */
  gallery: SessionFile[] | null;
  opener?: "chat" | "files" | ((file: SessionFile) => HTMLElement | null);
  doc?: ReturnType<typeof docImageComments>;
  stepped?: boolean;
}

interface ImageTabElement extends FileCommentElement {
  _image?: Shown;
  _closeLayout?: () => void;
}

/** The connected image tab body; at most one is open at a time. */
let tab: ImageTabElement | null = null;

/**
 * Keys name an attachment id or absolute path, so saved layouts reopen them;
 * other images get a short token that names no URL and never restores.
 */
function tabKey(cid: string, file: SessionFile): string {
  if (file.id && file.storage !== "path")
    return JSON.stringify([cid, "file", file.id]);
  if (file.path?.startsWith("/")) {
    const machine =
      file.machine ??
      localImageRoute(file.image_url ?? null)?.searchParams.get("machine");
    return JSON.stringify([
      cid,
      "path",
      file.path,
      ...(machine == null ? [] : [machine]),
    ]);
  }
  let token = tokens.get(file.key);
  if (!token)
    tokens.set(
      file.key,
      (token = Array.from(crypto.getRandomValues(new Uint32Array(2)), (n) =>
        n.toString(36),
      ).join("")),
    );
  if (tokens.size > 64) tokens.delete(tokens.keys().next().value!);
  return JSON.stringify([cid, "url", token]);
}
// Random, so a key saved before a reload never names a later image.
const tokens = new Map<string, string>();

let pathOpen = 0;
function pathFile(cid: string, path: string, machine?: string): SessionFile {
  return {
    key: path,
    storage: "path",
    path,
    name: path.split("/").at(-1)!,
    media_type: "application/octet-stream",
    preview: "image",
    references: 1,
    sources: [],
    image_url: backendFor(cid).url(
      apiPath("GET /api/conversations/{cid}/path-image", {
        params: { cid: parseConversationId(cid).cid },
        query: { path, machine, v: `open-${++pathOpen}` },
      }),
    ),
  };
}

export const openPageImage: PluginWeb["openImage"] = (cid, image, options) => {
  const convert = (item: typeof image): SessionFile => ({
    key: item.path ?? item.url,
    storage: "path",
    path: item.path,
    name: item.name,
    image_url: item.url,
    media_type: "application/octet-stream",
    preview: "image",
    references: 1,
    sources: [],
  });
  const gallery = options?.gallery;
  const opener = options?.opener;
  const published =
    !gallery &&
    image.path &&
    allFiles(entry(cid)).find(
      (file) =>
        file.storage === "path" &&
        file.path === image.path &&
        imageHref(cid, file),
    );
  openImage(
    cid,
    published ? { ...published, image_url: image.url } : convert(image),
    gallery?.map(convert) ?? null,
    true,
    opener
      ? (file) =>
          opener(
            gallery?.find((item) => (item.path ?? item.url) === file.key) ??
              image,
          )
      : published
        ? "chat"
        : undefined,
  );
};

/** Open an image; `gallery` replaces the conversation's images for stepping. */
export function openImage(
  cid: string,
  file: SessionFile,
  gallery: SessionFile[] | null = null,
  userInitiated = true,
  opener?: Shown["opener"],
  doc?: Shown["doc"],
): void {
  const seed: Shown = { cid, file, gallery, opener, doc };
  const options = {
    userInitiated,
    fullscreen: userInitiated,
    cacheForBack: true,
  };
  const key = tabKey(cid, file);
  if (tab?.isConnected && tab._image?.cid === cid) {
    const id = tab.dataset.pane!;
    if (tabKey(cid, tab._image.file) === key) {
      tab._image = seed;
      paint(tab);
    } else replaceFileTab(tab, key, seed);
    if (userInitiated) openPane(id, options);
    return;
  }
  if (!openFileTab("image", key, seed, options))
    requestUiStatus("Close a file tab before opening another image.");
}

function decoded(src: string): Promise<void> {
  if (!localImageRoute(src)) return Promise.resolve();
  const image = new Image();
  image.src = src;
  return image.decode().catch(() => {});
}

let showing = 0;
// Holding the preloads keeps their requests alive until the next step.
const preloads: HTMLImageElement[] = [];

function imageGroups(shown: Shown): SessionFile[][] {
  const { cid, file, gallery } = shown;
  const groups = gallery
    ? gallery.map((item) => [item])
    : versionGroups(allFiles(entry(cid)))
        .reverse()
        .filter(([item]) => item && imageHref(cid, item));
  return groups.some((group) => group.some((item) => item.key === file.key))
    ? groups
    : [[file]];
}

function position(shown: Shown): { groups: SessionFile[][]; index: number } {
  const groups = imageGroups(shown);
  const index = groups.findIndex((group) =>
    group.some((item) => item.key === shown.file.key),
  );
  return { groups, index };
}

/** Fetch the neighbours' originals, so stepping shows them at once. */
function preloadNeighbours(shown: Shown): void {
  const { groups, index } = position(shown);
  const images = [groups[index - 1]?.[0], groups[index + 1]?.[0]].flatMap(
    (neighbour) => {
      const src = neighbour && imageHref(shown.cid, neighbour);
      if (!src || !localImageRoute(src)) return [];
      const image = new Image();
      image.src = src;
      return [image];
    },
  );
  preloads.splice(0, preloads.length, ...images);
}

/**
 * Step the gallery once the next frame can be sized from a held thumbnail or
 * original, or after one decodes; the previous image stays up meanwhile.
 */
function stepImage(
  body: ImageTabElement,
  delta: -1 | 1,
  swiped = false,
): boolean {
  const shown = body._image;
  if (!shown) return false;
  const { groups, index } = position(shown);
  const next = groups[index + delta]?.[0];
  if (!next) return true;
  const token = ++showing;
  const show = () => {
    if (token !== showing || !body.isConnected) return;
    const focused = [".image-previous", ".image-next"].find(
      (selector) => body.querySelector(selector) === document.activeElement,
    );
    const seed = { ...shown, file: next, stepped: true, doc: undefined };
    const replaced = replaceFileTab(body, tabKey(shown.cid, next), seed);
    if (replaced && focused)
      replaced.querySelector<HTMLElement>(focused)?.focus();
    if (swiped)
      replaced
        ?.querySelector(".image-zoom-viewport")
        ?.classList.add(
          delta > 0 ? "swipe-enter-next" : "swipe-enter-previous",
        );
  };
  const image = imageHref(shown.cid, next);
  if (!image || knownAspect(image)) show();
  else {
    const thumb = thumbnailHref(image);
    void Promise.race([
      decoded(image),
      ...(thumb ? [decoded(thumb)] : []),
    ]).then(show);
  }
  return true;
}

/**
 * Closing returns focus to the last image viewed, when the opener's pane shows
 * it as a thumbnail or an Explorer row; otherwise to the opener.
 */
function followInOpener({ cid, file, opener }: Shown): void {
  if (
    state.selectedId !== cid ||
    tab?.isConnected ||
    !opener ||
    document.querySelector("dialog[open]") ||
    isTextEditorTarget(document.activeElement)
  )
    return;
  let target: HTMLElement | null = null;
  if (opener === "chat") {
    const src = imageHref(cid, file);
    if (!src) return;
    const urls = [src, thumbnailHref(src)]
      .filter(Boolean)
      .map((url) => new URL(url!, location.href).href);
    const image = [
      ...document.querySelectorAll<HTMLImageElement>(
        "#messages :is(.agent-attachment-preview,.thread-image) img",
      ),
    ].find((img) => urls.includes(img.src));
    if (image) {
      target = image.closest("button") ?? image;
      if (target === image) image.tabIndex = -1;
    }
  } else if (opener === "files") {
    target = document.querySelector<HTMLElement>(
      '.pane-body[data-pane="files"] .files-card[data-file-key="' +
        CSS.escape(file.key) +
        '"] .files-open',
    );
  } else target = opener(file);
  if (!target?.getClientRects().length) return;
  target.scrollIntoView({ block: "nearest" });
  target.focus({ preventScroll: true });
}

function closeTab(body: HTMLElement): void {
  if (!leavePhonePane(body.dataset.pane!))
    closeFocusedPaneFromKeyboard(body.dataset.pane, true);
}

function mount(body: ImageTabElement): void {
  body._closeLayout ??= installImageCommentLayout(body);
  if (body.classList.contains("image-view")) return;
  body.classList.add("image-view", "image-popout-body");
  body.tabIndex = -1;
  installBoxComments(body);
  installSwipe(
    body,
    (delta, swiped) => stepImage(body, delta, swiped),
    () => closeTab(body),
  );
  body.addEventListener("keydown", (event) =>
    handleCommentShortcut(event, body),
  );
  // On phones the pane shell closes the tab. Going Back here as well
  // would skip Chat when the image opened above another phone pane.
  body.addEventListener("comments-submitting", () => {
    if (body._image) body._image.stepped = false;
    if (!phoneNavigation()) {
      closeTab(body);
      // Another tab can restore the pending send before the delayed layout write.
      conversationUiState.flush(state.selectedId);
    }
    scrollToLatest();
  });
}

document.addEventListener(
  "keydown",
  (event) => {
    const target = event.target as Element | null;
    const body = target
      ?.closest?.(".pane-col")
      ?.querySelector<ImageTabElement>(".pane-body.image-view");
    if (
      !body ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      isTextEditorTarget(target) ||
      target!.closest(".report-comment-popover")
    )
      return;
    const viewport = body.querySelector<HTMLElement>(".image-zoom-viewport");
    if (event.key === "Escape") {
      if (body.closest(".pane-col.fullscreen") && !hasCoveredFullscreenPane())
        setPaneFullscreen(body.dataset.pane!, false);
      else closeTab(body);
    } else if (!viewport || !panZoomedImage(viewport, event.key)) {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      stepImage(body, event.key === "ArrowLeft" ? -1 : 1);
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  },
  true,
);

function paint(body: ImageTabElement): void {
  const shown = body._image;
  if (!shown) return;
  const { cid, file } = shown;
  const { groups, index } = position(shown);
  const phone = phoneNavigation();
  const arrows =
    groups.length > 1
      ? html`${iconButton(
          "Previous image",
          unsafeHTML(PREVIOUS_ICON),
          () => stepImage(body, -1),
          phone ? "image-previous" : "image-edge image-previous",
          index <= 0,
        )}${iconButton(
          "Next image",
          unsafeHTML(NEXT_ICON),
          () => stepImage(body, 1),
          phone ? "image-next" : "image-edge image-next",
          index === groups.length - 1,
        )}`
      : nothing;
  render(
    html`<header class="viewer-topbar image-popout-bar">
        <span class="files-name" title=${file.name}>${file.name}</span>
        ${groups.length > 1
          ? html`<span class="files-position"
              >${index + 1} of ${groups.length}</span
            >`
          : nothing}
        ${phone ? arrows : nothing}
        ${iconButton(
          "Download",
          unsafeHTML(FILE_DOWNLOAD_ICON),
          () => void downloadImage(cid, file),
          "",
          !downloadHref(cid, file),
        )}
        ${iconButton(
          "Draw",
          unsafeHTML(PEN_ICON),
          () => drawOn(detailImage(body), () => closeTab(body)),
          "files-draw",
        )}
      </header>
      <article
        class="files-detail"
        data-file-key=${file.key}
        aria-label=${file.name}
      >
        ${previewTemplate(cid, file, body, () => paint(body))}
        ${phone ? nothing : arrows}
      </article>
      <aside class="image-comment-sidebar" aria-label="Image comments">
        <h2 class="image-comment-heading">Comments</h2>
        <div class="report-comments"></div>
        <div class="report-bar"></div>
      </aside>`,
    body,
  );
  if (previewPending(body)) return;
  if (shown.doc) showDocImageComments(body, shown.doc);
  else
    syncComments(body, cid, file, {
      // A reply can open an older version of a grouped publication.
      files: groups.flat().filter((item) => item.preview === "image"),
      open: (item) =>
        replaceFileTab(body, tabKey(cid, item), {
          ...shown,
          doc: undefined,
          file: item,
          stepped: true,
        }),
    });
  syncDrawButton(body, body);
  preloadNeighbours(shown);
}

registerFileTabSource("image", (key, id) => {
  const parts = decodeFileTabKey(key, 3) ?? decodeFileTabKey(key, 4);
  if (!parts) return null;
  const [cid, kind, value, machine] = parts as [
    string,
    string,
    string,
    string?,
  ];
  if (
    machine !== undefined &&
    (kind !== "path" || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(machine))
  )
    return null;
  if (
    kind === "path" ? !value.startsWith("/") : kind !== "file" && kind !== "url"
  )
    return null;
  let shown: Shown | null | undefined =
    kind === "path"
      ? { cid, file: pathFile(cid, value, machine), gallery: null }
      : undefined;
  let lookup: { cancelled: boolean } | undefined;
  const release = () => {
    if (lookup) lookup.cancelled = true;
    lookup = undefined;
  };
  const pane = {
    id,
    title: kind === "path" ? value.split("/").at(-1)! : "Image",
    icon: ATTACHMENT_FILE_ICON,
    release,
    navigate(element: HTMLElement, command: PaneNavigation): boolean {
      const body = element as ImageTabElement;
      if (command === "next" || command === "previous")
        return stepImage(body, command === "next" ? 1 : -1);
      if (command !== "back") return false;
      closeTab(body);
      return true;
    },
    // An open drawing closes first, asking before it drops marks.
    guardClose: (body: HTMLElement, retry: () => void) =>
      !closeDrawingFromKeyboard() && guardUnsentComment(body, retry),
    prepare(seed: unknown) {
      const value = seed as Shown;
      if (value?.cid !== cid || tabKey(cid, value.file) !== key) return;
      release();
      shown = value;
      pane.title = value.file.name;
    },
    available(ctx: PaneContext) {
      if (ctx.agentId !== cid || !ctx.node) return false;
      if (shown !== undefined) return !!shown;
      // Only attachment ids restore by lookup; a URL never comes from a key.
      if (kind !== "file") return ((shown = null), false);
      if (!lookup) {
        const attempt = { cancelled: false };
        lookup = attempt;
        void attachmentFile(cid, value).then((file) => {
          if (attempt.cancelled) return;
          shown =
            file && imageHref(cid, file) ? { cid, file, gallery: null } : null;
          if (shown) pane.title = shown.file.name;
          syncPanes();
        });
      }
      return undefined;
    },
    // The window and keyboard listeners go with the body, on close or step.
    leave(element: HTMLElement) {
      const body = element as ImageTabElement;
      const last = body._image;
      // Let the pane restore its opener before following the last image.
      if (last?.stepped)
        queueMicrotask(() => requestAnimationFrame(() => followInOpener(last)));
      releaseViewers(body);
      body._closeLayout?.();
      body._closeLayout = undefined;
    },
    render(element: HTMLElement) {
      const body = element as ImageTabElement;
      if (!shown) return;
      mount(body);
      // A same-image reopen updates the body directly; keep its gallery.
      if (body._image && tabKey(cid, body._image.file) === key)
        shown = body._image;
      body._image = shown;
      tab = body;
      paint(body);
    },
    refresh(element: HTMLElement) {
      pane.render(element);
    },
  };
  return pane;
});

export function isImageViewer(element: HTMLElement): boolean {
  return !!(element as ImageTabElement)._image;
}

subscribeFilesCollection(() => {
  if (tab?.isConnected && tab._image?.cid === state.selectedId) paint(tab);
});

document.addEventListener("recurse:attachment-availability", () => {
  if (tab?.isConnected) syncDrawButton(tab, tab);
});

/** Open an attachment image in the image tab, or another file where it fits. */
export async function enlargeFileImage(cid: string, id: string): Promise<void> {
  const file = await attachmentFile(cid, id);
  // The user switched conversations while the lookup ran.
  if (cid !== state.selectedId) return;
  if (file && imageHref(cid, file)) openImage(cid, file, null, true, "chat");
  else await hooks.showAttachment(cid, id);
}

/** Open a path image, stepping through the conversation's images when it is published there. */
export async function openPathImage(
  cid: string,
  path: string,
  _name: string,
  id?: string,
): Promise<void> {
  const published = (file: SessionFile | null | undefined) =>
    file?.storage === "path" && file.path === path && imageHref(cid, file);
  const file = id
    ? await attachmentFile(cid, id)
    : allFiles(entry(cid)).find(published);
  // The user switched conversations while the lookup ran.
  if (cid !== state.selectedId) return;
  const original = published(file);
  if (file && original)
    return openImage(
      cid,
      {
        ...file,
        image_url:
          file.image_url ?? pathFile(cid, path, file.machine).image_url,
        thumbnail_url: thumbnailHref(original) ?? undefined,
      },
      null,
      true,
      "chat",
    );
  openImage(cid, pathFile(cid, path, file?.machine));
}

async function downloadImage(cid: string, file: SessionFile): Promise<void> {
  const href = downloadHref(cid, file);
  if (!href) return;
  if (coarsePointer.matches && navigator.share && navigator.canShare) {
    try {
      const response = await fetch(href);
      if (!response.ok) throw new Error("Image download failed");
      const blob = await response.blob();
      const original = new File([blob], file.name, {
        type: file.image_url ? blob.type : file.media_type,
      });
      const files = [original];
      if (navigator.canShare({ files })) {
        await navigator.share({ files });
        return;
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
    }
  }
  const link = document.createElement("a");
  link.href = href;
  link.download = file.name;
  link.dataset.bytes = String(file.size);
  document.body.append(link);
  link.click();
  link.remove();
}
