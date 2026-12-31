// Restorable tabs are keyed by file identity; only a registered source can turn one into a URL.
import { html, render } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { viewFile } from "./file-view.js";
import { openFileTab } from "./panes.js";
import {
  decodeFileTabKey,
  registerFileTabSource,
  storedKeys,
  tabOwners,
} from "./panes/index.js";
import { ATTACHMENT_FILE_ICON, FILE_DOWNLOAD_ICON } from "./icons.js";
import { scrollDocumentFragment } from "./document-scroll.js";
import { comments } from "./document-comments.js";
import { requestUiStatus } from "./ui-events.js";

interface Target {
  agent: string;
  path: string;
  invalidPath?: string;
  url: string;
  comment: { id: string; version: string; path: string };
  resolveRelative?(path: string): string | null;
  openRelative?(path: string, hash: string): boolean;
}

export function documentTabs(
  name: string,
  lifetime: AbortSignal,
  resolve: (
    decode: (parts: number, maxLength: number) => string[] | null,
  ) => Target | null,
) {
  const owner = tabOwners.get(lifetime);
  if (!owner || lifetime.aborted)
    throw new Error("Use the signal from the page.");
  const source = storedKeys(owner)?.tabs?.includes(name)
    ? name
    : `plugin.${owner}.${name}`;
  registerFileTabSource(
    source,
    (key, id) => {
      const target = resolve((parts, max) => decodeFileTabKey(key, parts, max));
      if (!target) return null;
      const {
        url,
        comment: { id: commentId },
      } = target;
      let fragment = "";
      let controller: AbortController | undefined;
      let shown: HTMLElement | undefined;

      let notes: ReturnType<typeof comments> | undefined;
      const draw = () => notes?.draw({ anchor: commentId });
      function release() {
        controller?.abort();
        shown = undefined;
        notes = undefined;
      }
      return {
        id,
        plugin: lifetime,
        title: target.path.split("/").at(-1)!,
        icon: ATTACHMENT_FILE_ICON,
        prepare(value) {
          fragment = typeof value === "string" ? value : "";
          if (shown?.isConnected) scrollDocumentFragment(shown, fragment);
        },
        available: (ctx) => ctx.agentId === target.agent,
        render(element, ctx) {
          if (ctx.agentId !== target.agent) {
            element.textContent = "File unavailable.";
            return;
          }
          if (shown === element) {
            notes?.attach();
            draw();
            return;
          }
          controller?.abort();
          controller = new AbortController();
          const signal = AbortSignal.any([controller.signal, lifetime]);
          shown = element;
          element.classList.add("files-view");
          const invalid = target.path.split("/").includes("..");
          const doc = {
            id: commentId,
            title: target.path,
            version: target.comment.version,
            noun: "file" as const,
            path: target.comment.path,
          };
          notes = comments(element, {
            signal,
            view: () => ({
              agent: target.agent,
              id: commentId,
              document: invalid ? null : doc,
            }),
          });
          if (invalid) {
            render(
              html`<div class="report-doc">
                  ${target.invalidPath ??
                  "File not found. Check the link or choose another file."}
                </div>
                <div class="report-comments"></div>
                <div class="report-bar"></div>`,
              element,
            );
            return;
          }
          render(
            html`<div class="files-detail">
                <div class="files-detail-bar">
                  <span class="files-name">${target.path}</span>
                  <a
                    class="icon-btn lg"
                    href=${url}
                    target="_blank"
                    rel="noopener noreferrer"
                    download
                    aria-label="Download"
                    title="Download"
                    >${unsafeHTML(FILE_DOWNLOAD_ICON)}</a
                  >
                </div>
                <div class="file-slot"></div>
              </div>
              <div class="report-comments"></div>
              <div class="report-bar"></div>`,
            element,
          );
          const body = element.querySelector<HTMLElement>(".file-slot")!;
          element.addEventListener("recurse:pdf-pages", () => draw(), {
            signal,
          });
          void viewFile(
            body,
            { agent: target.agent, name: target.path, url },
            signal,
            {
              artifactId: commentId,
              resolveRelative: target.resolveRelative,
              openRelative: target.openRelative,
              ready() {
                draw();
                scrollDocumentFragment(body, fragment);
              },
            },
          ).catch(() => {});
        },
        leave: release,
        release,
      };
    },
    lifetime,
  );
  return (key: string, fragment = "") => {
    if (lifetime.aborted) return false;
    const opened = openFileTab(source, key, fragment);
    if (!opened)
      requestUiStatus(
        "File not opened. Close a file tab or finish the current comments first.",
      );
    // A refused tab still handled the link; don't let the browser open it instead.
    return true;
  };
}
