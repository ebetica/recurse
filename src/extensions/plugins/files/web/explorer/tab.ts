// File-tab keys, availability probes and prepared previews for Explorer.
import { html, render } from "lit";
import type { Pane } from "recurse/plugin";
import {
  opening,
  page,
  type PaneContext,
  type PaneNavigation,
  type ExplorerPreview,
} from "./io";
import { lineIcon } from "recurse/ui";
import {
  focusBrowser,
  inlineFileIsOpen,
  MAX_ROWS,
  revealFolder,
} from "./browser.js";
import { absolutePath, endpoint, read } from "./io.js";
import {
  backToFiles,
  draftPreview,
  keepComments,
  guardViewerClose,
  hasUnsaved,
  isImagePath,
  leaveViewer,
  navigateFile,
  phone,
  seedTab,
  viewerAt,
  resumeViewer,
  viewerFor,
  visiblePath,
} from "./viewer.js";

function navigate(element: HTMLElement, command: PaneNavigation): boolean {
  const view = viewerAt(element);
  if (!view || view.disposed || phone.matches) return false;
  if (command === "filter" || command === "back") {
    backToFiles(view);
    focusBrowser(command, view.file);
    return true;
  }
  return navigateFile(view, command);
}

export const tab: NonNullable<Pane["tab"]> = (key) => {
  let parts: unknown;
  try {
    parts = JSON.parse(key);
  } catch {
    return null;
  }
  if (
    !Array.isArray(parts) ||
    (parts.length !== 2 && parts.length !== 3) ||
    parts.some(
      (part) => typeof part !== "string" || !part || /[\x00-\x1f]/.test(part),
    ) ||
    JSON.stringify(parts) !== key
  )
    return null;
  const [root, path, machine] = parts as [string, string, string?];
  const file = absolutePath(root, path);
  if (
    (machine !== undefined && !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(machine)) ||
    !/^(\/|[A-Za-z]:[\\/])/.test(root) ||
    path.startsWith("/") ||
    path.split("/").some((part) => !part || part === "." || part === "..") ||
    path.includes("\\")
  )
    return null;
  type Prepared = {
    cid: string;
    controller: AbortController;
    preview?: ExplorerPreview;
    exists?: boolean;
  };
  let prepared: Prepared | undefined;
  let paths = [path];
  const showingStatus = new WeakSet<HTMLElement>();
  const release = (): void => {
    prepared?.controller.abort();
    prepared = undefined;
  };
  const prepare = (cid: string) => {
    const seed = opening;
    if (
      seed?.cid !== cid ||
      seed.preview.root !== root ||
      seed.preview.path !== path ||
      seed.preview.machine !== machine ||
      prepared?.preview === seed.preview
    )
      return;
    release();
    paths = seed.paths.slice(0, MAX_ROWS);
    prepared = {
      cid,
      controller: new AbortController(),
      preview: seed.preview,
      exists: true,
    };
  };
  const paintTab = (element: HTMLElement, ctx: PaneContext): void => {
    prepare(ctx.agentId);
    const current = prepared?.cid === ctx.agentId ? prepared : undefined;
    if (!current?.exists || !current.preview) {
      showingStatus.add(element);
      render(
        html`<p class="explorer-status" role="status">
          ${current?.exists === false ? "File unavailable." : "Loading file…"}
        </p>`,
        element,
      );
      return;
    }
    showingStatus.delete(element);
    const preview = current.preview;
    const view = viewerFor(element, ctx.agentId, {
      root: () => root,
      signal: ctx.signal,
      tabId: element.dataset.pane,
      revealFolder: (path) => revealFolder(ctx.agentId, root, path),
    });
    seedTab(view, path, paths, preview);
  };
  return {
    title: visiblePath(path.split("/").at(-1)!),
    icon: lineIcon("M14 3H6v18h12V7z M14 3v4h4"),
    navigate,
    keep({ agentId }) {
      return keepComments(agentId, file) || hasUnsaved(agentId, file, machine)
        ? agentId
        : null;
    },
    leave(element) {
      leaveViewer(element);
      release();
    },
    guardClose: guardViewerClose,
    visit(agentId) {
      if (prepared && prepared.cid !== agentId) release();
    },
    available(ctx) {
      if (ctx.agentId === "__draft__" || !ctx.listed) return false;
      prepare(ctx.agentId);
      if (!machine && inlineFileIsOpen(ctx.agentId, path, root)) return false;
      if (!prepared || prepared.cid !== ctx.agentId) {
        release();
        const attempt: Prepared = {
          cid: ctx.agentId,
          controller: new AbortController(),
        };
        prepared = attempt;
        attempt.preview = draftPreview(ctx.agentId, file, machine);
        if (attempt.preview) return (attempt.exists = true);
        const url = endpoint(
          ctx.agentId,
          "GET /api/conversations/{cid}/tree/file",
          machine ? { path: file, machine } : { path: file },
        );
        void read<ExplorerPreview>(ctx.agentId, url, attempt.controller.signal)
          .then((preview) => {
            if (prepared !== attempt || attempt.controller.signal.aborted)
              return;
            attempt.preview = preview;
            attempt.exists =
              preview.root === root &&
              preview.path === path &&
              preview.machine === machine &&
              preview.kind !== "missing" &&
              // Images open in the image viewer; a saved image tab stays closed.
              !isImagePath(path);
          })
          .catch(() => {
            if (prepared === attempt) attempt.exists = false;
          })
          .finally(() => {
            if (prepared === attempt && !attempt.controller.signal.aborted)
              page.pane("explorer").refresh();
          });
      }
      return prepared.exists;
    },
    render: paintTab,
    refresh(element, ctx) {
      resumeViewer(element, ctx);
      // Keep a retained viewer's source, comments and preview mode on reopen.
      if (
        showingStatus.has(element) ||
        (prepared?.cid === ctx.agentId && prepared.exists === false)
      )
        paintTab(element, ctx);
    },
  };
};
