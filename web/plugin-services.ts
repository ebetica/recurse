// Page actions are scoped to one plugin. The page, never its viewers, owns navigation and delivery.
import type { Services } from "./plugins.js";
import { can, guest, reader, sharedArtifact } from "./access.js";
import { backendFor } from "./backends/index.js";
import {
  viewerHistoryDismiss,
  leavePluginTrail,
  replaceAddress,
  writePluginEntry,
} from "./browser-history.js";
import { sendUserMessage } from "./conversation/index.js";
import { conversationUiState as store } from "./conversation-ui-state/index.js";
import {
  closeOpenPane,
  deferPaneOpenUntilRead,
  fetchPaneData,
  openPane,
  openFileTab,
  setPaneFullscreen,
  syncPanes,
} from "./panes.js";
import { pluginPaneId, paneTabSource, storedKeys } from "./panes/index.js";
import { phoneListEntry, phoneNavigation } from "./phone-nav.js";
import { DRAFT, removedAgents, state } from "./state.js";
import { addFiles } from "./attachments.js";
import { queueUpload } from "./upload-queue.js";
import * as comments from "./document-comments.js";
import * as documentView from "./document-view.js";
import * as ui from "./plugin-ui.js";
import * as api from "./plugin-api.js";
import { openPageImage } from "./files/index.js";
import { openFileChanges } from "./diff.js";
import { viewFile } from "./file-view.js";
import { postUpload } from "./upload-request.js";

export function pageServices(
  refreshAgents: () => Promise<void>,
  windowKeys: readonly string[],
  relay: (key: string) => void,
): Services {
  Object.assign(globalThis, {
    "recurse/comments": comments,
    "recurse/document-view": documentView,
    "recurse/ui": ui,
    "recurse/api": api,
  });
  return (name, signal) => ({
    agent(id = state.selectedId ?? undefined) {
      if (!id) return null;
      const node = state.nodes[id];
      return {
        id,
        title: node?.title,
        removed: removedAgents.has(id),
        draft: id === DRAFT || (id === state.selectedId && !!state.draft),
        revision: node?.revisions?.[name],
      };
    },
    refreshAgents,
    sideChats: () =>
      state.sides.map((side) => ({
        id: side.id,
        side_of: side.side_of,
        title: side.title,
        status: side.status,
        queued: side.queued,
        replied_at: side.replied_at,
        promoting: side.promoting,
        promotion_error: side.promotion_error,
      })),
    access: () => ({
      guest: !!guest,
      reader,
      shared: sharedArtifact,
      canOperate: can("operate"),
      canMessage: can("message"),
    }),
    async send(agent, text) {
      try {
        return (await sendUserMessage(agent, { content: text })).ok;
      } catch {
        return false;
      }
    },
    view: viewFile,
    openImage: openPageImage,
    showChanges: openFileChanges,
    attach: (files) => !signal.aborted && can("message") && addFiles(files),
    upload(agent, path, file, cancel) {
      return queueUpload(() => {
        cancel.throwIfAborted();
        return postUpload(backendFor(agent), path, file, file.name, {
          stops: () => true,
          started: (stop) => cancel.addEventListener("abort", stop),
        });
      }) as Promise<{ id: string }>;
    },
    history: () => ({
      phone: phoneNavigation(),
      list: phoneListEntry(),
      write: (state, url, push) => writePluginEntry(name, state, url, push),
      address: replaceAddress,
      leave: leavePluginTrail,
      dismissOnBack: viewerHistoryDismiss,
    }),
    drafts(agent) {
      const key = storedKeys(name)?.drafts ?? `drafts.${name}`;
      return {
        read: () => store.paneState(agent, key, 1, "local"),
        save: (value) => store.setPaneState(agent, key, 1, "local", value),
        flush() {
          store.flush(agent);
          return !store.dirtyLocal.has(agent);
        },
      };
    },
    pane(local) {
      const id = pluginPaneId(name, local);
      return {
        open: () => !signal.aborted && openPane(id),
        tab: (key) =>
          !signal.aborted &&
          openFileTab(paneTabSource(name, local), key, undefined),
        close: () => {
          if (!signal.aborted) closeOpenPane(id);
        },
        defer: deferPaneOpenUntilRead,
        fullscreen: (on) => setPaneFullscreen(id, on),
        refresh: syncPanes,
        read: (agent, load) =>
          fetchPaneData(id, agent, (abort) =>
            signal.aborted ? undefined : load(abort),
          ),
        windowKeys,
        relay(key) {
          const frame = document.activeElement;
          if (
            !signal.aborted &&
            !sharedArtifact &&
            frame instanceof HTMLIFrameElement &&
            frame.closest<HTMLElement>(".pane-body")?.dataset.pane === id
          )
            relay(key);
        },
      };
    },
  });
}
