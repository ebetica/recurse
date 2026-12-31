// Register the Explorer pane and handle working-folder links in replies.
import { lineIcon } from "recurse/ui";
import type { Pane, PluginWeb } from "recurse/plugin";
import { tab } from "./tab";
import {
  watchScreen,
  keepBrowser,
  leaveBrowser,
  navigateBrowser,
  renderBrowser,
} from "./browser.js";
import {
  absolutePath,
  connect,
  endpoint,
  read,
  page,
  openTab,
  type ExplorerPreview,
} from "./io";
import {
  draftPreview,
  guardViewerClose,
  protectEdits,
  isImagePath,
  openPicture,
  resumeViewer,
} from "./viewer";

export function explorer(page: PluginWeb) {
  connect(page);
  protectEdits();
  watchScreen(page.signal);
  page.wrap("page.panes", (next) => () => [...next(), pane]);
  page.wrap("message.link", (next) => (link) => {
    if (link.action === "open") {
      const { fileOwner, filePath, fileEnvironment } = link.anchor.dataset;
      if (fileOwner && filePath !== undefined) {
        link.preventDefault();
        void openFilePath(fileOwner, filePath, fileEnvironment);
        return;
      }
    }
    next(link);
  });
}

const pane: Pane = {
  id: "explorer",
  tab,
  order: 5,
  title: "Explorer",
  icon: lineIcon(
    "M10 19H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v1 M20 16a4 4 0 1 0-8 0a4 4 0 1 0 8 0 M19 19l3 3",
  ),
  available: (ctx) => ctx.agentId !== "__draft__" && ctx.listed,
  navigate: navigateBrowser,
  keep: keepBrowser,
  refresh: resumeViewer,
  leave: leaveBrowser,
  guardClose: guardViewerClose,
  render: renderBrowser,
};

function requestUiStatus(message: string) {
  window.dispatchEvent(
    new CustomEvent("recurse:ui-status", { detail: { message } }),
  );
}

/** Open a file path from a reply in the shared viewer, at any location. */
async function openFilePath(
  cid: string,
  path: string,
  environment = "",
): Promise<void> {
  try {
    const preview =
      draftPreview(cid, path, environment || undefined) ??
      (await read<ExplorerPreview>(
        cid,
        endpoint(
          cid,
          "GET /api/conversations/{cid}/tree/file",
          environment ? { path, machine: environment } : { path },
        ),
        AbortSignal.timeout(30_000),
      ));
    if (!preview.path) throw new Error("This path is a folder.");
    if (page.signal.aborted || page.agent()?.id !== cid) return;
    if (isImagePath(preview.path) && preview.kind !== "missing")
      return openPicture(
        cid,
        absolutePath(preview.root, preview.path),
        preview.machine,
      );
    if (!openTab(cid, preview, [preview.path]))
      requestUiStatus(
        "File not opened. Close a file tab or finish the current comments first.",
      );
  } catch (error) {
    requestUiStatus(
      error instanceof Error ? error.message : "Could not open the file.",
    );
  }
}
