// Artifacts-pane content preview. This module owns turning a fetched artifact
// revision into inert DOM: the URL-stripping static policy, Markdown with
// math/mermaid/images, sandboxed HTML embeds and their saved-state bridge.
import {
  artifactFileUrl,
  artifactImagePreviewTarget,
  artifactPageUrl,
  artifactRelativePath,
  isMarkdownPath,
} from "./model.js";
import {
  ARTIFACT_APP_ALLOW,
  ARTIFACT_APP_SANDBOX,
} from "../../src/shared/artifacts/index.js";
import { nextArtifactFrameDescriptionId } from "../document-media/index.js";
import {
  imagePlaceholder,
  revealArtifactImage,
  renderDocumentMarkdown,
} from "../document-markdown.js";
import { watchReview, type DocumentChanges } from "../document-review.js";
import { registerInlineBoxFrame } from "../comments/box/index.js";
import { setNotice } from "./artifact-detail.js";
import { openArtifactFile } from "./file-links.js";
import { artifactLinkUrl } from "../deep-link.js";
import { invalidatePaneCache } from "../panes.js";
import { watchPageErrors } from "./page-errors.js";
import { attachAppState, reloadAppFrame } from "./app-state-bridge.js";
import { cancelSelectionComment } from "./selection-comments.js";
import type { ArtifactInfo } from "./model.js";
import { artifactMount, type ArtifactEl } from "./artifact-state.js";

window.addEventListener("recurse:theme-changed", () => {
  invalidatePaneCache("report");
  for (const frame of document.querySelectorAll<HTMLIFrameElement>(
    "iframe.artifact-embed-page[src]",
  ))
    reloadAppFrame(frame);
});

function refreshUrl(pane: ArtifactEl, url: string): string {
  return pane._rs.refreshKey ? `${url}&refresh=${pane._rs.refreshKey}` : url;
}

const sizedFrames = new Set<HTMLIFrameElement>();
function watchArtifactHeight(frame: HTMLIFrameElement): void {
  for (const old of sizedFrames) if (!old.isConnected) sizedFrames.delete(old);
  sizedFrames.add(frame);
  window.addEventListener("message", receiveArtifactHeight);
}
function receiveArtifactHeight(event: MessageEvent): void {
  for (const frame of sizedFrames) {
    if (!frame.isConnected) {
      sizedFrames.delete(frame);
      continue;
    }
    if (event.source !== frame.contentWindow) continue;
    if (event.data?.recurseArtifactFill === true) {
      frame.style.height = "";
      frame.classList.add("artifact-embed-fill");
      return;
    }
    const height: unknown = event.data?.recurseArtifactHeight;
    // Invariant: Opaque-origin artifact code is untrusted, including its size
    // reports.
    if (
      typeof height !== "number" ||
      !Number.isFinite(height) ||
      height < 1 ||
      height > 30000
    )
      return;
    frame.style.height = `${Math.ceil(height)}px`;
    return;
  }
}

function appendLiveEmbed(
  body: HTMLElement,
  info: ArtifactInfo,
  pane: ArtifactEl,
  signal: AbortSignal,
): void {
  // Invariant: The live preview is the app page the server built at publish:
  // its sandboxing CSP plus this iframe's sandbox give scripts an opaque origin
  // and no session reach, so the page runs as built. Everything else (network,
  // popups, fullscreen, forms) is open: published apps are trusted.
  const frame = document.createElement("iframe");
  const description = document.createElement("p");
  description.className = "sr-only";
  description.id = nextArtifactFrameDescriptionId();
  description.textContent = `Live preview for ${info.title}. Download original is available above.`;
  frame.className = "report-embed artifact-embed artifact-embed-page";
  frame.setAttribute("sandbox", ARTIFACT_APP_SANDBOX);
  frame.allow = ARTIFACT_APP_ALLOW;
  frame.title = `${info.title} live preview`;
  frame.setAttribute("aria-describedby", description.id);
  const agent = pane._rs.agentId!;
  const version = pane._rs.selectedVersion;
  frame.src =
    refreshUrl(pane, artifactPageUrl(agent, info.id, version)) +
    attachAppState(
      frame,
      agent,
      info.id,
      signal,
      () =>
        artifactMount.current === pane &&
        !pane._rs.awaitingHistory &&
        pane._rs.agentId === agent &&
        pane._rs.selId === info.id &&
        pane._rs.selectedVersion === version,
    );
  const errors = document.createElement("div");
  errors.className = "artifact-errors";
  errors.setAttribute("aria-live", "polite");
  body.append(description, errors, frame);
  watchPageErrors(pane, info, frame, errors);
  watchArtifactHeight(frame);
}

function renderFallback(
  body: HTMLElement,
  info: ArtifactInfo,
  message: string,
): void {
  const card = document.createElement("div");
  card.className = "artifact-file-card";
  const name = document.createElement("strong");
  name.textContent = info.filename;
  const note = document.createElement("p");
  note.textContent = message;
  card.append(name, note);
  body.appendChild(card);
}

export async function renderContent(
  pane: ArtifactEl,
  info: ArtifactInfo,
  content: string | null,
  changes: { changes: DocumentChanges; previous: string } | null = null,
): Promise<boolean> {
  cancelSelectionComment(pane);
  pane._rs.contentAbort?.abort();
  const controller = new AbortController();
  pane._rs.contentAbort = controller;
  const body = pane.querySelector<HTMLElement>(".report-doc")!;
  body.innerHTML = "";
  pane._rs.changes = changes?.changes ?? null;
  watchReview(body, pane._rs.changes);
  if (info.format === "markdown") {
    const agent = pane._rs.agentId!,
      version = pane._rs.selectedVersion;
    const entry = info.entry || info.filename;
    const documentPath = pane._rs.selectedPage || entry;
    renderDocumentMarkdown(body, content || "", {
      title: info.title,
      signal: controller.signal,
      agentId: pane._rs.agentId!,
      documentPath,
      artifactId: info.id,
      onImageFrame: registerInlineBoxFrame,
      previous: changes?.previous,
      openRelative: (path, fragment) => {
        const sibling = artifactRelativePath(documentPath, path);
        return (
          !!version &&
          !!sibling &&
          openArtifactFile(
            {
              agent,
              artifact: info.id,
              version,
              owner: info.owner_agent_id,
              path: sibling,
            },
            fragment,
          )
        );
      },
      resolveRelative: (path, image, fragment) => {
        const sibling = artifactRelativePath(documentPath, path);
        if (!sibling) return null;
        if (!image && isMarkdownPath(sibling)) {
          let section: string | null = null;
          try {
            if (fragment) section = decodeURIComponent(fragment.slice(1));
          } catch {}
          return new URL(
            artifactLinkUrl(
              location.href,
              agent,
              info.id,
              sibling === entry ? null : sibling,
              section,
              pane._rs.followCurrent ? null : version,
            ),
          ).hash;
        }
        const url = artifactFileUrl(agent, info.id, sibling, version);
        return image ? refreshUrl(pane, url) : url;
      },
    });
  } else if (info.format === "html") {
    appendLiveEmbed(body, info, pane, controller.signal);
  } else if (info.format === "text" || info.format === "code") {
    const pre = document.createElement("pre");
    pre.className = "artifact-plain";
    const code = document.createElement("code");
    code.textContent = content || "";
    pre.appendChild(code);
    body.appendChild(pre);
  } else if (info.format === "image" && pane._rs.agentId) {
    const preview = artifactImagePreviewTarget(
      pane._rs.agentId,
      pane._rs.selId,
      info,
      pane._rs.selectedVersion,
    );
    if (!preview) {
      renderFallback(
        body,
        info,
        "Preview is unavailable for this file type. Download the original to open it.",
      );
      return true;
    }
    const image = document.createElement("img");
    image.className = "artifact-image";
    image.alt = preview.alt;
    const frame = imagePlaceholder(image, true);
    frame.appendChild(image);
    body.appendChild(frame);
    const loaded = await revealArtifactImage(
      frame,
      image,
      refreshUrl(pane, preview.url),
      controller.signal,
    );
    if (!loaded && !controller.signal.aborted && body.contains(frame)) {
      body.innerHTML = "";
      renderFallback(
        body,
        info,
        "Image preview is unavailable. Download the original to view it.",
      );
      setNotice(pane, "Couldn’t display the image preview", true);
    }
    return loaded;
  } else if (info.format === "pdf") {
    renderFallback(
      body,
      info,
      "PDF preview is unavailable. Download the original to view it.",
    );
  } else {
    renderFallback(
      body,
      info,
      "Preview is unavailable for this file type. Download the original to open it.",
    );
  }
  return true;
}
