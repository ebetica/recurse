// Render Mermaid fences on demand, loading only the diagram types in use.
import DOMPurify from "dompurify";
import type { MathResolver } from "pele/lazy";
import { CLOSE_ICON } from "./icons.js";
import { installFrameZoom } from "./image-preview/index.js";
import { viewerHistoryDismiss } from "./browser-history.js";

// Recognizes bare and MIME-style Mermaid fence language names.
const LANG_RE =
  /^(?:mermaid|text-mermaid|application-mermaid|text\/mermaid|application\/mermaid)$/i;

export const isMermaidLang = (className: string | undefined): boolean => {
  const lang = (className || "")
    .split(/\s+/)
    .find((c) => c.startsWith("language-"))
    ?.slice("language-".length);
  return LANG_RE.test(lang || "");
};

// Short one-line summary of a mermaid render failure for the error note.
function mermaidErrorMessage(err: unknown): string {
  const first = String((err as Error)?.message || err)
    .split("\n", 1)[0]
    .trim();
  return first.length > 160 ? first.slice(0, 157) + "\u2026" : first;
}

let diagramId = 0;

async function renderOne(host: HTMLElement, code: string): Promise<void> {
  const drawing = host.querySelector(".mermaid-render")!;
  try {
    const { detectType, load, parse, renderAsync } = await import("pele/lazy");
    if (detectType(code) === "packet" && (await load("packet"))) {
      const packet = parse(code);
      if (
        packet.type === "packet" &&
        (packet.rows.length > 256 ||
          packet.rows.length * packet.bitsPerRow > 8192)
      )
        throw Error("Packet bit range exceeds the preview limit.");
    }
    const draw = async (math?: MathResolver) => {
      const { svg } = await renderAsync(code, {
        idPrefix: `mmd-${++diagramId}-`,
        autoDirection: false,
        images: false,
        maxEdges: 500,
        maxWidth: host.clientWidth || document.documentElement.clientWidth,
        math,
      });
      const fragment = DOMPurify.sanitize(svg, {
        USE_PROFILES: { svg: true },
        RETURN_DOM_FRAGMENT: true,
      });
      for (const link of fragment.querySelectorAll(
        'a[href]:not([href^="#"])',
      )) {
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener noreferrer");
      }
      return fragment;
    };
    drawing.replaceChildren(
      /\$\$[\s\S]+?\$\$/.test(code)
        ? await (await import("./diagram-math.js")).renderWithMath(draw)
        : await draw(),
    );
    host.classList.add("mermaid-done");
  } catch (err) {
    host.classList.add("mermaid-error");
    const note = document.createElement("code");
    note.textContent = mermaidErrorMessage(err);
    const pre = document.createElement("pre");
    const src = document.createElement("code");
    src.textContent = code;
    pre.appendChild(src);
    drawing.replaceChildren(note, pre);
  }
}

function openDiagram(svg: SVGSVGElement, opener: HTMLButtonElement): void {
  const { width, height } = svg.viewBox.baseVal;
  const box = svg.getBoundingClientRect();
  const diagramWidth = width || box.width;
  const diagramHeight = height || box.height;
  const dialog = document.createElement("dialog");
  dialog.className = "image-popout mermaid-viewer";
  dialog.setAttribute("aria-label", "Diagram viewer");
  dialog.innerHTML = `<div class="image-popout-body">
    <header class="viewer-topbar image-popout-bar">
      <span class="files-name">Diagram</span>
      <button type="button" class="icon-btn lg" aria-label="Zoom out" title="Zoom out">−</button>
      <button type="button" class="icon-btn lg" aria-label="Zoom in" title="Zoom in">+</button>
      <button type="button" class="btn sm" aria-label="Fit diagram">Fit</button>
      <button type="button" class="icon-btn lg" aria-label="Close diagram" title="Close diagram" autofocus>${CLOSE_ICON}</button>
    </header>
    <div class="image-zoom-viewport" tabindex="0" role="region" aria-label="Diagram canvas">
      <div class="files-image-frame"></div>
    </div>
  </div>`;
  const frame = dialog.querySelector<HTMLElement>(".files-image-frame")!;
  frame.style.setProperty(
    "--image-aspect",
    String(diagramWidth / diagramHeight),
  );
  frame.style.maxWidth = `min(100%, ${diagramWidth}px)`;
  // Move the SVG rather than duplicate Mermaid's IDs and fragment references.
  const placeholder = document.createElement("div");
  placeholder.style.height = `${box.height}px`;
  svg.replaceWith(placeholder);
  frame.append(svg);
  installFrameZoom(frame, {
    zoomIn: dialog.querySelector('[aria-label="Zoom in"]')!,
    zoomOut: dialog.querySelector('[aria-label="Zoom out"]')!,
    fit: dialog.querySelector('[aria-label="Fit diagram"]')!,
    maxScale: () => Math.max(8, diagramWidth / (frame.offsetWidth || 1)),
  });
  const dismiss = viewerHistoryDismiss(() => dialog.close());
  dialog
    .querySelector('[aria-label="Close diagram"]')!
    .addEventListener("click", dismiss);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    dismiss();
  });
  dialog.addEventListener("close", () => {
    placeholder.replaceWith(svg);
    dialog.remove();
    opener.focus({ preventScroll: true });
  });
  document.body.append(dialog);
  dialog.showModal();
}

/** Replace every `language-mermaid` code block under `root` with a diagram. */
export function renderMermaidIn(root: ParentNode): void {
  const blocks = [...root.querySelectorAll<HTMLElement>("pre > code")].filter(
    (el) =>
      isMermaidLang([...el.classList].find((c) => c.startsWith("language-"))),
  );
  for (const el of blocks) {
    const pre = el.parentElement!;
    const code = (el.textContent || "").trim();
    if (!code) continue;
    const host = document.createElement("div");
    host.className = "mermaid-host";
    host.dataset.mermaidSource = code;
    const drawing = document.createElement("div");
    drawing.className = "mermaid-render";
    drawing.textContent = "Diagram…";
    const actions = document.createElement("div");
    actions.className = "mermaid-actions";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "btn sm mermaid-open";
    open.textContent = "Open diagram";
    open.onclick = () => {
      const svg = drawing.querySelector("svg");
      if (svg) openDiagram(svg, open);
    };
    actions.append(open);
    const head = pre.previousElementSibling;
    if (head?.matches(".code-head")) {
      actions.append(head.querySelector(".copy-btn")!);
      head.remove();
    }
    host.append(actions, drawing);
    pre.replaceWith(host);
    void renderOne(host, code);
  }
}
