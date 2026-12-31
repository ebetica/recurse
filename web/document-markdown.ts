// Render a verbatim Doc block with inert images, links, embeds and math.
import { foldedBy, scrollDocumentFragment } from "./document-scroll.js";
import { renderMarkdown } from "./markdown-fragment.js";
import { lexDoc } from "./document-lexer.js";
import {
  htmlPreviewSrcdoc,
  IMAGE_FAILED_EVENT,
  imagePlaceholder,
  revealArtifactImage,
  nextArtifactFrameDescriptionId,
  URL_ATTRIBUTES,
} from "./document-media/index.js";
import { renderMathIn, renderMathPlaceholders } from "./math.js";
import { isMermaidLang, renderMermaidIn } from "./mermaid.js";
import {
  lexDocumentMarkdown,
  MATH_PLACEHOLDER_ATTR,
} from "../src/shared/markdown/index.js";
import { followSection } from "./message-link.js";
import { readAgentLink, readArtifactLink } from "./deep-link.js";
import { diffKeys } from "./document-diff.js";
import {
  externalImageButton,
  imageFailure,
  imageHost,
  makeDocumentImageOpenable,
  originalPathImage,
  referenceImageUrl,
  registerDocumentImages,
} from "./image-preview/references.js";

const EMBED_RE = /```html-embed[^\n]*\n([\s\S]*?)```/g;
const FORBIDDEN_DOCUMENT_TAGS =
  "base,embed,form,frame,frameset,iframe,link,math,meta,object,script,style,svg";

function isRelative(value: string | null): boolean {
  return !!value && !/^([a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(value);
}

/** Label URL-like captions that claim a different destination host. */
function misleadingLinkHost(link: HTMLAnchorElement, host: string): boolean {
  const text = (link.textContent || "").trim();
  if (
    !/^(?:https?:\/\/|\/\/|(?:[a-z0-9-]+\.)+[a-z]{2,}(?=[:/?#]|$))/i.test(text)
  )
    return false;
  try {
    const visible = new URL(
      text.startsWith("//")
        ? `https:${text}`
        : /^https?:\/\//i.test(text)
          ? text
          : `https://${text}`,
    );
    return visible.hostname !== host;
  } catch {
    return false;
  }
}

function removeUrlSurfaces(root: ParentNode): void {
  for (const blocked of root.querySelectorAll(FORBIDDEN_DOCUMENT_TAGS))
    blocked.remove();
  for (const element of root.querySelectorAll<HTMLElement>("*")) {
    element.removeAttribute("style");
    element.classList.remove(
      "report-box-frame",
      "files-box-hint",
      "doc-diff-notice",
    );
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const localName = attribute.localName.toLowerCase();
      if (
        URL_ATTRIBUTES.has(name) ||
        URL_ATTRIBUTES.has(localName) ||
        name.endsWith(":href") ||
        [
          "data-external-image",
          "data-image-alt",
          "data-path-image",
          "data-image-path",
          "data-box-image",
          "data-image-source",
        ].includes(name)
      ) {
        element.removeAttributeNode(attribute);
      }
    }
  }
}

export interface DocumentMarkdownOptions {
  resolveRelative?: (
    path: string,
    image: boolean,
    fragment: string,
  ) => string | null;
  openRelative?: (path: string, fragment: string) => boolean;
  signal: AbortSignal;
  title: string;
  agentId: string;
  documentPath?: string;
  machine?: string;
  artifactId?: string;
  doubleClickImages?: boolean;
  referenced?: Map<string, import("marked").Token>;
  onImageFrame?: (
    frame: HTMLElement,
    position: number,
    source: Promise<string | null>,
  ) => void;
  /** An earlier version's text: highlight what is new since it. */
  previous?: string | null;
}

type MarkdownRender = DocumentMarkdownOptions & { imageCount: number };

function markdownFragment(
  source: string,
  options: MarkdownRender,
): DocumentFragment {
  // Invariant: A template is inert: remote images, srcset candidates, CSS URLs,
  // SVG refs, and media cannot issue a request in the gap before this policy
  // runs.
  const template = document.createElement("template");
  const token = options.referenced?.get(source);
  template.content.append(renderMarkdown(source, lexDoc, token).fragment);
  const mermaidBlocks = [
    ...template.content.querySelectorAll<HTMLElement>("pre > code"),
  ].filter((el) =>
    isMermaidLang([...el.classList].find((c) => c.startsWith("language-"))),
  );
  const images = [
    ...template.content.querySelectorAll<HTMLImageElement>("img"),
  ].map((image) => ({ image, source: image.getAttribute("src") }));
  const links = [
    ...template.content.querySelectorAll<HTMLAnchorElement>("a"),
  ].map((link) => ({ link, href: link.getAttribute("href") }));
  removeUrlSurfaces(template.content);
  renderMathPlaceholders(template.content);

  for (const { image, source } of images) {
    const position = ++options.imageCount;
    if (!image.isConnected && !template.content.contains(image)) continue;
    diffKeys.set(image, source || "");
    if (imageHost(source)) {
      const button = externalImageButton(source!, image.alt);
      diffKeys.set(button, source!);
      image.replaceWith(button);
      continue;
    }
    const fallback = referenceImageUrl(
      source,
      options.artifactId ? null : options.agentId,
      options.documentPath,
      options.machine,
    );
    const resolved =
      (isRelative(source)
        ? options.resolveRelative?.(source!, true, "")
        : null) || fallback;
    if (resolved) {
      if (!(image.alt || "").trim()) image.alt = "Image without a description";
      image.classList.add("artifact-image");
      const frame = imagePlaceholder(image);
      frame.dataset.imageSource = source ?? "";
      image.replaceWith(frame);
      frame.appendChild(image);
      const reveal = async () => {
        let loaded = await revealArtifactImage(
          frame,
          image,
          resolved,
          options.signal,
        );
        let used = resolved;
        if (
          !loaded &&
          fallback &&
          fallback !== resolved &&
          !options.signal.aborted
        ) {
          loaded = await revealArtifactImage(
            frame,
            image,
            fallback,
            options.signal,
          );
          used = fallback;
        }
        if (loaded) {
          makeDocumentImageOpenable(image);
          const original = originalPathImage(used);
          if (original) image.dataset.pathImage = original;
          return original ? null : used;
        }
        if (!options.signal.aborted && frame.parentNode) {
          const failure = imageFailure(source || "");
          frame.replaceWith(failure);
          failure.dispatchEvent(
            new Event(IMAGE_FAILED_EVENT, { bubbles: true }),
          );
        }
        return null;
      };
      const loadedSource = reveal();
      if (!options.signal.aborted)
        options.onImageFrame?.(frame, position, loadedSource);
      continue;
    }
    image.replaceWith(imageFailure(source || ""));
  }
  for (const { link, href: original } of links) {
    if (!link.isConnected && !template.content.contains(link)) continue;
    const href = original?.trim();
    if (!href) continue;
    const relative = isRelative(href);
    const separator = href.indexOf("#");
    const path = separator < 0 ? href : href.slice(0, separator);
    const fragment = separator < 0 ? "" : href.slice(separator);
    const resolved = relative
      ? options.resolveRelative?.(path, false, fragment)
      : null;
    if (resolved?.startsWith("#")) {
      link.href = resolved;
      if (
        link.parentElement?.matches("p") &&
        link.parentElement.textContent?.trim() === link.textContent?.trim()
      )
        link.classList.add("artifact-page-link");
      continue;
    }
    if (resolved) {
      link.href = resolved + fragment;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.addEventListener("click", (event) => {
        if (
          !event.defaultPrevented &&
          event.button === 0 &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey &&
          options.openRelative?.(path, fragment)
        )
          event.preventDefault();
      });
      continue;
    }
    if (
      (options.artifactId || !options.resolveRelative) &&
      (relative || (href.startsWith("/") && !href.startsWith("//")))
    ) {
      link.classList.add("artifact-blocked-link");
      continue;
    }
    if (href.startsWith("#")) {
      link.href = href;
      continue;
    }
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.referrerPolicy = "no-referrer";
    let host = "";
    try {
      const destination = new URL(href, location.href);
      if (/^https?:$/.test(destination.protocol)) host = destination.hostname;
    } catch {}
    if (host && misleadingLinkHost(link, host)) {
      const visible = document.createElement("span");
      visible.className = "artifact-link-host";
      visible.textContent = ` (${host})`;
      link.after(visible);
    }
  }
  // Invariant: Mermaid replaces the code element inside its <pre>, so it
  // happens after the fragment is attached and the sanitizer's done with it.
  queueMicrotask(() => {
    for (const el of mermaidBlocks) {
      if (!el.parentElement?.isConnected) continue;
      renderMermaidIn(el.parentElement.parentElement ?? template.content);
    }
  });
  return template.content;
}

export const documentClass = "content artifact-markdown";

export function foldButton(text: string, closed: boolean, toggle: () => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "doc-fold";
  function update() {
    button.title = `${closed ? "Expand" : "Collapse"} ${text || "section"}`;
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-expanded", String(!closed));
  }
  button.onclick = () => {
    closed = !closed;
    update();
    toggle();
  };
  update();
  return button;
}

export function sectionLayout() {
  let hidden = 0;
  return (level: number, next: number | undefined, closed: boolean) => {
    if (level && level <= hidden) hidden = 0;
    if (hidden) return "hidden";
    if (!level || next === undefined || (next && next <= level)) return;
    if (closed) hidden = level;
    return "fold";
  };
}

function readingControls(section: HTMLElement) {
  const blocks = [...section.children].map((block) => {
    if (
      !block.hasAttribute(MATH_PLACEHOLDER_ATTR) &&
      !(
        block.tagName === "PRE" &&
        isMermaidLang(block.firstElementChild?.className)
      )
    )
      return block;
    const wrapper = document.createElement("div");
    block.replaceWith(wrapper);
    wrapper.append(block);
    return wrapper;
  });
  const levels = blocks.map((el) =>
    /^H[1-6]$/.test(el.tagName) ? Number(el.tagName[1]) : 0,
  );
  const buttons = new Map<Element, HTMLButtonElement>();
  function layout() {
    const visit = sectionLayout();
    let parent: HTMLButtonElement;
    blocks.forEach((block, index) => {
      const button = buttons.get(block);
      const closed = button?.getAttribute("aria-expanded") === "false";
      const action = visit(levels[index]!, levels[index + 1], closed);
      block.classList.toggle("doc-folded", action === "hidden");
      if (action === "hidden") foldedBy.set(block, parent);
      else foldedBy.delete(block);
      if (action !== "fold") return;
      if (closed) parent = button!;
      if (button) return;
      const title = block.textContent || "";
      if (title) block.setAttribute("aria-label", title);
      const fold = foldButton(title, false, layout);
      buttons.set(block, fold);
      block.prepend(fold);
    });
  }
  layout();
  for (const box of section.querySelectorAll<HTMLInputElement>(
    'li input[type="checkbox"][disabled]',
  )) {
    box.className = "doc-task";
    box.setAttribute(
      "aria-label",
      box.closest("li")?.textContent?.trim() || "Task",
    );
  }
}

function embedNodes(source: string, title: string): HTMLElement[] {
  const frame = document.createElement("iframe");
  const description = document.createElement("p");
  description.className = "sr-only";
  description.id = nextArtifactFrameDescriptionId();
  description.textContent = `Live offline preview for ${title}. Download original is available above.`;
  frame.className = "report-embed artifact-embed";
  frame.setAttribute("sandbox", "allow-scripts");
  frame.title = `${title} live preview`;
  frame.setAttribute("aria-describedby", description.id);
  frame.srcdoc = htmlPreviewSrcdoc(source);
  return [description, frame];
}

function documentParts(
  source: string,
): { markdown?: string; embed?: string }[] {
  if (source.includes("```html-embed") && !lexDocumentMarkdown(source))
    return [{ markdown: source }];
  const parts: { markdown?: string; embed?: string }[] = [];
  let last = 0,
    match: RegExpExecArray | null;
  EMBED_RE.lastIndex = 0;
  while ((match = EMBED_RE.exec(source)) !== null) {
    const before = source.slice(last, match.index);
    if (before.trim()) parts.push({ markdown: before });
    parts.push({ embed: match[1] });
    last = EMBED_RE.lastIndex;
  }
  const rest = source.slice(last);
  if (rest.trim() || !parts.length) parts.push({ markdown: rest });
  return parts;
}

export function renderVerbatimBlock(
  body: HTMLElement,
  source: string,
  options: DocumentMarkdownOptions,
): number {
  body.addEventListener(
    "click",
    (event) => {
      const link = (event.target as Element).closest<HTMLAnchorElement>(
        "a[href]",
      );
      const href = link?.getAttribute("href");
      if (
        !href?.startsWith("#") ||
        readArtifactLink(href) ||
        readAgentLink(href).present
      )
        return;
      followSection(link!, event, () =>
        scrollDocumentFragment(
          body.closest<HTMLElement>(".ProseMirror") ?? body,
          href,
        ),
      );
    },
    { signal: options.signal },
  );
  const markdown = { ...options, imageCount: 0 };
  const section = document.createElement("section");
  section.className = documentClass;
  registerDocumentImages(section, options);
  section.append(flatDocument(source, markdown));
  readingControls(section);
  body.appendChild(section);
  queueMicrotask(() => renderMathIn(section));
  return markdown.imageCount;
}

function flatDocument(
  source: string,
  options: MarkdownRender,
): DocumentFragment {
  const fragment = document.createDocumentFragment();
  for (const part of documentParts(source)) {
    if (part.embed === undefined) {
      fragment.append(markdownFragment(part.markdown!, options));
      continue;
    }
    const holder = document.createElement("div");
    holder.append(...embedNodes(part.embed, options.title));
    diffKeys.set(holder, `EMBED|${part.embed}`);
    fragment.append(holder);
  }
  return fragment;
}
