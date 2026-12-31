// Artifacts-pane content preview. This module owns turning a fetched artifact
// revision into inert DOM: the URL-stripping static policy, Markdown with
// math/mermaid/images, sandboxed HTML embeds and their saved-state bridge.
import { loadSlideViewer } from "./slides/index.js";
import {
  backendFor,
  guest,
  page as viewer,
  report,
  sharedArtifact,
} from "./services.js";
import {
  artifactFileUrl,
  artifactImagePreviewTarget,
  artifactPageUrl,
  artifactRelativePath,
  isMarkdownPath,
  type ArtifactInfo,
} from "./model.js";
import { ARTIFACT_APP_ALLOW, ARTIFACT_APP_SANDBOX } from "../protocol";
import {
  imagePlaceholder,
  revealImage,
  type DocumentMarkdownOptions,
  watchReview,
  type DocumentChanges,
  loadMarkdown,
  nextFrameDescriptionId,
} from "recurse/document-view";
import { registerInlineBoxFrame } from "recurse/comments";
import { setNotice } from "./artifact-detail.js";
import {
  canEditDoc,
  editableSlides,
  editingDoc,
  editorLoadFailed,
  editorLoadMessage,
} from "./doc-mode.js";
import { entry as listEntry, showSaved } from "./list-cache.js";
import { openArtifactFile } from "./file-links.js";
import { otherMaker } from "./maker.js";
import { artifactLinkUrl } from "./urls.js";
import { watchPageErrors } from "./page-errors.js";
import { attachAppState, reloadAppFrame } from "./app-state-bridge.js";
import {
  artifactMount,
  contentKey,
  type ArtifactEl,
} from "./artifact-state.js";

export let themeGeneration = 0;
export function watchTheme(signal: AbortSignal) {
  window.addEventListener(
    "recurse:theme-changed",
    () => {
      themeGeneration++;
      report.refresh();
      for (const frame of document.querySelectorAll<HTMLIFrameElement>(
        "iframe.artifact-embed-page[src]",
      ))
        reloadAppFrame(frame);
    },
    { signal },
  );
  window.addEventListener("message", receiveArtifactHeight, { signal });
}

function refreshUrl(pane: ArtifactEl, url: string): string {
  return pane._rs.refreshKey ? `${url}&refresh=${pane._rs.refreshKey}` : url;
}

const sizedFrames = new Set<HTMLIFrameElement>();
function watchArtifactHeight(frame: HTMLIFrameElement): void {
  for (const old of sizedFrames) if (!old.isConnected) sizedFrames.delete(old);
  sizedFrames.add(frame);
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
  description.id = nextFrameDescriptionId();
  description.textContent = `Live preview for ${info.title}. Download original is available above.`;
  frame.className = "report-embed artifact-embed artifact-embed-page";
  frame.setAttribute("sandbox", ARTIFACT_APP_SANDBOX);
  frame.allow = ARTIFACT_APP_ALLOW;
  frame.title = `${info.title} live preview`;
  frame.setAttribute("aria-describedby", description.id);
  const agent = pane._rs.agentId!;
  const version = pane._rs.selectedVersion;
  const active = () =>
    artifactMount.current === pane &&
    !pane._rs.awaitingHistory &&
    pane._rs.agentId === agent &&
    pane._rs.selId === info.id &&
    pane._rs.selectedVersion === version;
  frame.src =
    refreshUrl(pane, artifactPageUrl(agent, info.id, version)) +
    attachAppState(frame, agent, info.id, signal, active, info.version, () =>
      setNotice(
        pane,
        `${info.title} sent a message to ${(otherMaker(agent, info) ?? viewer.agent(agent))?.title || "its agent"}`,
        false,
      ),
    );
  const errors = document.createElement("div");
  errors.className = "artifact-errors";
  errors.setAttribute("aria-live", "polite");
  body.append(description, errors, frame);
  watchPageErrors(pane, info, frame, errors, active);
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
  editing = editingDoc(pane, info),
): Promise<boolean> {
  const rs = pane._rs;
  const editSlides = editableSlides(pane, info);
  const edit = editing || editSlides;
  if (edit && rs.editor) {
    rs.editor.applyRemote(info.version!, content ?? "", info.slideColors);
    return true;
  }
  pane.notes.stage();
  pane._rs.contentAbort?.abort();
  const controller = new AbortController();
  pane._rs.contentAbort = controller;
  const body = pane.querySelector<HTMLElement>(".report-doc")!;
  body.innerHTML = "";
  pane.notes.loading();
  pane._rs.changes = changes?.changes ?? null;
  watchReview(body, pane._rs.changes);
  if (info.format === "markdown") {
    const agent = pane._rs.agentId!;
    let version = info.version;
    const entry = info.entry || info.filename;
    const documentPath = pane._rs.selectedPage || entry;
    const options: DocumentMarkdownOptions = {
      title: info.title,
      signal: controller.signal,
      agentId: pane._rs.agentId!,
      documentPath,
      artifactId: info.id,
      onImageFrame: registerInlineBoxFrame,
      previous: changes?.previous,
      openRelative: (path, fragment) => {
        if (sharedArtifact) return false;
        const selected = rs.selectedVersion ?? version;
        const sibling = artifactRelativePath(documentPath, path);
        return (
          !!selected &&
          !!sibling &&
          openArtifactFile(
            {
              agent,
              artifact: info.id,
              version: selected,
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
        if (!sharedArtifact && !image && isMarkdownPath(sibling)) {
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
        const url = artifactFileUrl(
          agent,
          info.id,
          sibling,
          rs.selectedVersion ?? version,
        );
        return image ? refreshUrl(pane, url) : url;
      },
    };
    const markdown = await loadMarkdown();
    if (controller.signal.aborted) return false;
    const doc = markdown.mountDoc(body, options, content ?? "");
    const surface = doc.view.dom;
    if (changes) {
      watchReview(body, {
        ...changes.changes,
        onReviewed: () => {
          doc.view.clearComparison();
          changes.changes.onReviewed();
        },
      });
      body.classList.add("doc-comparison");
      controller.signal.addEventListener(
        "abort",
        () => {
          body.classList.remove("doc-comparison");
          pane.notes.source(body);
        },
        { once: true },
      );
    }
    if (content) pane.notes.source(changes ? body : surface, content);
    let session: AbortController | undefined;
    let finish:
      | (() => Promise<{ version: string; text: string } | undefined>)
      | undefined;
    async function begin() {
      const { startEditing } = await import("./doc-editor.js").catch(
        editorLoadFailed,
      );
      if (controller.signal.aborted || !canEditDoc(pane, info)) return false;
      session = new AbortController();
      const signal = AbortSignal.any([controller.signal, session.signal]);
      const editor = await startEditing(
        markdown,
        body,
        doc.view,
        { ...options, signal },
        {
          agent,
          id: info.id,
          path: documentPath,
          version: version!,
          files: { [documentPath]: content ?? "" },
          status(message) {
            if (rs.docStatus === message) return;
            rs.docStatus = message;
            pane.renderShell();
          },
          discarded() {
            controller.abort();
            rs.shownKey = null;
          },
          async published(saved) {
            await showSaved(pane, agent, info.id, saved, controller.signal);
            if (
              !controller.signal.aborted &&
              !listEntry(agent).error &&
              rs.selectedVersion !== saved &&
              rs.shownKey
            ) {
              rs.shownKey = null;
              await pane.showArtifact();
            }
          },
        },
      );
      if (!editor || signal.aborted) return false;
      pane.notes.source(surface);
      doc.attach(editor);
      rs.editor = editor;
      finish = editor.finish;
      pane.notes.beforePost(surface, async () => {
        const saved = await editor.finish();
        if (!saved || controller.signal.aborted || editor.dirty) return false;
        if (saved.version === rs.contentInfo?.version) return true;
        setNotice(
          pane,
          "Submit or discard comments on the earlier version first.",
          true,
        );
        return false;
      });
      signal.addEventListener(
        "abort",
        () => {
          pane.notes.beforePost(surface);
          finish = undefined;
          rs.editor = undefined;
          rs.docStatus = undefined;
        },
        { once: true },
      );
      return true;
    }
    if (edit && !(await begin())) return false;
    if (!changes && canEditDoc(pane, info)) {
      rs.switchDoc = async function switchDoc() {
        if (rs.switchingDoc || controller.signal.aborted) return;
        if (!pane.notes.guard(() => void switchDoc())) return;
        pane.notes.stage();
        if (!finish) pane.notes.dismissResolution();
        if (!finish && rs.loadingKey) {
          rs.editRequested = true;
          pane.renderShell();
          return;
        }
        rs.switchingDoc = true;
        pane.renderShell();
        try {
          if (finish) {
            if (rs.loadingKey) {
              await new Promise<void>((resolve) => {
                rs.afterDocRefresh = resolve;
              });
              if (controller.signal.aborted) return;
              rs.afterDocRefresh = undefined;
            }
            const saved = await finish();
            if (!saved || controller.signal.aborted) return;
            content = saved.text;
            version = saved.version;
            rs.contentInfo = { ...info, version };
            rs.selectedVersion = version;
            rs.shownKey = contentKey(rs, info);
            rs.requestSeq++;
            rs.loadingKey = null;
            rs.failedKey = null;
            rs.editRequested = false;
            session?.abort();
            doc.attach(undefined);
            pane.notes.source(surface, content);
          } else if (!(await begin())) return;
          rs.notice = "";
          rs.noticeError = false;
          pane.notes.draw({ anchor: info.id });
        } catch {
          if (!controller.signal.aborted)
            setNotice(
              pane,
              finish
                ? "Couldn’t finish editing. Select Done to try again."
                : editorLoadMessage,
              true,
            );
        } finally {
          rs.switchingDoc = false;
          pane.renderShell();
        }
      };
      controller.signal.addEventListener(
        "abort",
        () => {
          rs.afterDocRefresh?.();
          rs.afterDocRefresh = undefined;
          rs.switchDoc = undefined;
          rs.editRequested = false;
        },
        { once: true },
      );
    }
  } else if (info.format === "html") {
    appendLiveEmbed(body, info, pane, controller.signal);
  } else if (
    info.format === "text" ||
    info.format === "code" ||
    info.format === "slides"
  ) {
    const agent = pane._rs.agentId!;
    if (editSlides) {
      const { openSlides } = await import("./slide-editor.js").catch(
        editorLoadFailed,
      );
      if (controller.signal.aborted) return false;
      if (
        await openSlides(
          pane,
          info,
          body,
          content ?? "",
          (path) =>
            refreshUrl(
              pane,
              artifactFileUrl(agent, info.id, path, pane._rs.selectedVersion),
            ),
          controller.signal,
        )
      )
        return true;
      if (controller.signal.aborted) return false;
    }
    if (info.format === "slides" && info.version) {
      const { mountSlides } = await loadSlideViewer();
      if (controller.signal.aborted) return false;
      if (
        mountSlides(
          body,
          content ?? "",
          (path) =>
            refreshUrl(
              pane,
              artifactFileUrl(agent, info.id, path, info.version),
            ),
          controller.signal,
          { backend: backendFor(agent), guest },
          info.slideColors,
        )
      )
        return true;
    }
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
    const loaded = await revealImage(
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
