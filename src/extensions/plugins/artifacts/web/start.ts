// Install one Artifacts pane and its listeners for this version of the plugin.
import type { PluginWeb } from "recurse/plugin";
import { configureArtifactRendering } from "./artifact-state.js";
import { renderContent, watchTheme } from "./content-view.js";
import { registerDeletedAgents } from "./deleted-agents.js";
import { registerFiles } from "./file-links.js";
import { watchLists } from "./list-cache.js";
import { watchErrors } from "./page-errors.js";
import { watchView } from "./only-view.js";
import {
  artifactsPane,
  followArtifactLink,
  openArtifactLink,
  watchPane,
} from "./pane.js";
import { bind, report } from "./services.js";
import { registerThreads } from "./thread-actions.js";

export function start(page: PluginWeb) {
  bind(page);
  const { signal } = page;
  configureArtifactRendering(renderContent);
  registerDeletedAgents();
  registerFiles(signal);
  registerThreads(signal);
  watchLists(signal);
  watchPane(signal);
  watchTheme(signal);
  watchErrors(signal);
  watchView(signal);
  page.wrap("page.panes", (next) => () => [...next(), artifactsPane]);
  // A copy can finish loading after the page already replayed the initial link.
  const hash = location.hash;
  let replayed = false;
  if (page.agent() && !page.access().shared && hash)
    requestAnimationFrame(() => {
      if (!signal.aborted && !replayed && location.hash === hash)
        openArtifactLink(hash);
    });
  page.wrap("message.link", (next) => (link) => {
    if (link.action === "history") {
      replayed = true;
      openArtifactLink(link.href);
    } else if (
      link.action === "open" &&
      link.href.startsWith("#") &&
      link.anchor instanceof HTMLAnchorElement &&
      !link.anchor.dataset.fileOwner
    )
      followArtifactLink(link.anchor, link);
    next(link);
  });
  window.addEventListener(
    "message",
    (event: MessageEvent) => {
      // Invariant: Opaque origins cannot authenticate Artifacts; only the
      // focused mounted frame may relay keys through the keymap dispatcher.
      const key: unknown = event.data?.recurseArtifactKey;
      if (
        typeof key !== "string" ||
        ![
          "j",
          "k",
          "d",
          "u",
          "l",
          "Enter",
          "[",
          "]",
          "/",
          "y",
          "z",
          "o",
          "p",
          "Escape",
          "h",
          "H",
          "P",
          "G",
          "g",
          "w",
          ...report.windowKeys,
          "q",
          "i",
          ..."123456789",
        ].includes(key)
      )
        return;
      const frame = document.activeElement;
      if (
        !(frame instanceof HTMLIFrameElement) ||
        !frame.matches("#panes iframe.artifact-embed") ||
        event.source !== frame.contentWindow
      )
        return;
      report.relay(key);
    },
    { signal },
  );
}
