// One dispatch for plugin viewers, linked documents, attachments and Explorer.
import { point, type Points } from "../src/shared/extension_points/index.js";
import { backendFor } from "./backends/index.js";
import { isHtmlFile } from "./html-file-view.js";
import { mountPdf } from "./pdf-view.js";
import {
  imagePlaceholder,
  revealArtifactImage,
} from "./document-media/index.js";
import { registerInlineBoxFrame } from "./document-comments.js";
import { installImageZoom } from "./image-preview/index.js";
import { highlightSource } from "./source-preview.js";

type View = Points["file.view"];
type ShownFile = Parameters<View>[1];
type Controls = Awaited<ReturnType<View>>;
interface Context {
  draw?(body: HTMLElement, signal: AbortSignal): void | Promise<void>;
  ready?(view: Controls, signal: AbortSignal): void;
  read?(): string;
  kind?: ReturnType<typeof kind>;
  image?(body: HTMLElement): void;
  text?(body: HTMLElement, signal: AbortSignal): void;
  markdown?(body: HTMLElement, signal: AbortSignal): Promise<void>;
  artifactId?: string;
  resolveRelative?(path: string): string | null;
  openRelative?(path: string, hash: string): boolean;
}

function binaryKind(name: string) {
  if (/\.pdf$/i.test(name)) return "pdf";
  if (/\.(?:docx|xlsx|xls|ods|pptx)$/i.test(name)) return "document";
  if (/\.(?:mp3|m4a|wav|ogg|oga|opus|flac)$/i.test(name)) return "audio";
  if (/\.(?:mp4|m4v|webm|ogv|mov)$/i.test(name)) return "video";
  return "none";
}

function kind({ name: path, mediaType }: ShownFile, linked: boolean) {
  if (/\.(md|markdown)$/i.test(path)) return "markdown";
  if (/\.(png|jpe?g|gif|webp|avif|svg)$/i.test(path)) return "image";
  if (/\.(csv|ipynb|html?)$/i.test(path)) return "document";
  if (
    /\.(txt|json|ya?ml|toml|xml|[cm]?[jt]sx?|py|css|sh|rs|go|c|h|cpp)$/i.test(
      path,
    )
  )
    return "text";
  const binary = binaryKind(path);
  if (linked) return binary === "audio" || binary === "video" ? "none" : binary;
  if (binary !== "none") return binary;
  if (/\.tsv$/i.test(path)) return "document";
  if (mediaType?.startsWith("image/")) return "image";
  if (mediaType?.startsWith("audio/")) return "audio";
  if (mediaType?.startsWith("video/")) return "video";
  if (mediaType === "application/pdf") return "pdf";
  if (mediaType?.startsWith("text/")) return "text";
  return "none";
}

const active = new WeakMap<HTMLElement, AbortController>();

export function viewFile(
  body: HTMLElement,
  file: ShownFile,
  lifetime: AbortSignal,
  context: Context = {},
): Promise<Controls> {
  if (lifetime.aborted) return Promise.resolve({});
  active.get(body)?.abort();
  const owner = new AbortController();
  active.set(body, owner);
  const scope = AbortSignal.any([owner.signal, lifetime]);
  let current: Controls = {};
  const controls: Controls = {
    focus: (offset) => current.focus?.(offset),
    find: () => current.find?.(),
    offset: () => current.offset?.() ?? 0,
  };
  return new Promise((resolve, reject) => {
    let mounted: AbortController | undefined;
    scope.addEventListener("abort", () => resolve(controls), { once: true });
    const paint = async () => {
      mounted?.abort();
      mounted = new AbortController();
      const signal = AbortSignal.any([scope, mounted.signal]);
      const child = document.createElement("div");
      if (context.artifactId) child.className = "report-doc artifact-doc";
      body.replaceChildren(child);
      signal.addEventListener(
        "abort",
        () => {
          child.remove();
          current = {};
        },
        { once: true },
      );
      const { edit } = file;
      let changed = false;
      if (context.read) file = { ...file, text: context.read() };
      const shown = edit
        ? {
            ...file,
            // Recovery may reuse this object after the wrapper reported edits.
            get text() {
              return file.text;
            },
            edit: {
              ...edit,
              change(text: string) {
                if (signal.aborted) return;
                changed = true;
                file = { ...file, text };
                edit.change(text);
              },
            },
          }
        : file;
      try {
        const view = await point("file.view", (element, item, life) => {
          if (changed && item.edit === shown.edit)
            item = { ...item, text: file.text };
          return draw(
            element,
            item,
            life,
            item.name === file.name ? context : {},
          );
        })(child, shown, signal);
        if (signal.aborted) return;
        current = view;
        context.ready?.(controls, signal);
        resolve(controls);
      } catch (error) {
        if (signal.aborted) return;
        child.textContent =
          error instanceof Error
            ? error.message
            : "Couldn’t display this file.";
        reject(error);
      }
    };
    window.addEventListener("recurse:file-viewers", paint, { signal: scope });
    void paint();
  });
}

async function draw(
  body: HTMLElement,
  file: ShownFile,
  signal: AbortSignal,
  context: Context,
): Promise<Awaited<ReturnType<View>>> {
  const { name, agent, url, edit } = file;
  if (signal.aborted) return {};
  if (context.draw) {
    await context.draw(body, signal);
    return {};
  }
  if (edit) {
    if (file.text === undefined) throw new Error("Provide the text to edit.");
    const { mountCode } = await import("./code-editor/index.js");
    if (signal.aborted) return {};
    if (!body.parentElement?.classList.contains("explorer-code"))
      body.classList.add("explorer-code");
    return mountCode(body, {
      ...edit,
      path: name,
      text: file.text,
      signal,
      phone: matchMedia("(max-width: 700px)"),
    });
  }
  const type = context.kind ?? kind(file, context.artifactId !== undefined);
  if (type === "pdf") {
    if (!context.artifactId) body.classList.add("files-pdf", "report-doc");
    mountPdf(body, url, signal);
  } else if (type === "document") {
    if (file.text !== undefined && isHtmlFile(name)) {
      body.setAttribute("role", "status");
      body.textContent = "Loading preview…";
      const { htmlFileFrame } = await import("./document-preview.js");
      if (signal.aborted) return {};
      const frame = await htmlFileFrame(file.text, name, signal);
      if (!signal.aborted) {
        body.replaceChildren(frame);
        body.removeAttribute("role");
      }
    } else {
      if (!context.artifactId) body.classList.add("files-document");
      body.textContent = "";
      const module = await import("./document-preview.js");
      if (!signal.aborted) {
        module.mountDocument(body, url, name, signal, file.size);
      }
    }
  } else if (type === "audio" || type === "video") {
    const media = document.createElement(type);
    media.className = "files-media";
    media.controls = true;
    media.preload = "metadata";
    if (type === "video") media.setAttribute("playsinline", "");
    media.setAttribute("aria-label", name);
    media.src = url;
    body.replaceChildren(media);
  } else if (type === "image") {
    if (context.image) context.image(body);
    else {
      body.textContent = "";
      const image = document.createElement("img");
      image.alt = name;
      image.className = "files-image";
      body.classList.add("image-zoom-viewport");
      const frame = imagePlaceholder(image, true);
      frame.classList.add("files-image-frame", "report-box-frame");
      frame.append(image);
      body.append(frame);
      if (await revealArtifactImage(frame, image, url, signal)) {
        frame.style.removeProperty("width");
        frame.style.setProperty(
          "--image-aspect",
          String(image.naturalWidth / image.naturalHeight),
        );
        installImageZoom(image);
      } else if (!signal.aborted) {
        const response = await backendFor(agent).api(url, {
          signal,
        });
        await response.body?.cancel();
        if (signal.aborted) return {};
        body.textContent =
          response.status === 404
            ? "File not found. Check the link or choose another file."
            : "Couldn’t display the image. Download it to view it.";
      }
    }
  } else if (type === "markdown" && context.markdown)
    await context.markdown(body, signal);
  else if (context.text) context.text(body, signal);
  else {
    if (type === "markdown")
      body.classList.add("files-markdown", "doc-comparison");
    let text = file.text;
    if (text === undefined) {
      body.textContent = "Loading…";
      const response = await backendFor(agent).api(url, { signal });
      if (!response.ok)
        throw Error(
          response.status === 404
            ? "File not found. Check the link or choose another file."
            : "Couldn’t display this file. Download it to view it.",
        );
      if (type === "none") {
        await response.body?.cancel();
        if (!signal.aborted)
          body.textContent =
            "Preview is unavailable for this file type. Download it to open it.";
        return {};
      }
      text = await response.text();
    }
    if (signal.aborted) return {};
    if (type === "markdown") {
      const { mountDoc } = await import("./markdown-editor/index.js");
      if (signal.aborted) return {};
      mountDoc(
        body,
        {
          title: name,
          agentId: agent,
          artifactId: context.artifactId,
          documentPath: name,
          onImageFrame: registerInlineBoxFrame,
          signal,
          resolveRelative: context.resolveRelative,
          openRelative: context.openRelative,
        },
        text,
      );
    } else {
      const pre = document.createElement("pre");
      pre.textContent = text;
      body.replaceChildren(pre);
      highlightSource(pre, name);
    }
  }
  return {};
}
