// Only the current user view may edit the deck.
import { backendFor, guest, report } from "./services.js";
import {
  SLIDES_ENTRY,
  parseDeck,
  serializeDeck,
  uniqueElementIds,
} from "../protocol";
import { loadSlideEditor } from "./slides/index.js";
import { editorLoadFailed } from "./doc-mode.js";
import { showSaved } from "./list-cache.js";
import { openSession } from "./save-session.js";
import type { ArtifactEl } from "./artifact-state.js";
import { editBody, type ArtifactInfo } from "./model.js";

function differences(base: string, ours: string, theirs: string) {
  try {
    const original = parseDeck(base);
    function changed(source: string) {
      const next = parseDeck(source);
      const ids = new Set(
        [...original.slides, ...next.slides].map((s) => s.id),
      );
      const edits = [...ids].filter((id) => {
        const a = original.slides.findIndex((s) => s.id === id),
          b = next.slides.findIndex((s) => s.id === id);
        return (
          a !== b ||
          JSON.stringify(original.slides[a]) !== JSON.stringify(next.slides[b])
        );
      });
      if (original.theme !== next.theme) edits.unshift("Theme");
      return edits.join(", ") || "Formatting";
    }
    return `Your changes: ${changed(ours)}. Agent’s changes: ${changed(theirs)}. `;
  } catch {
    return "Could not compare these decks. ";
  }
}
export async function openSlides(
  pane: ArtifactEl,
  info: ArtifactInfo,
  body: HTMLElement,
  source: string,
  imageUrl: (path: string) => string,
  signal: AbortSignal,
) {
  let theme: string;
  try {
    theme = parseDeck(source).theme;
  } catch {
    return false;
  }
  const agent = pane._rs.agentId!;
  const { editSlides } = await loadSlideEditor().catch(editorLoadFailed);
  if (signal.aborted) return false;
  const status = document.createElement("div");
  status.className = "slide-status";
  status.setAttribute("role", "status");
  const notice = document.createElement("div");
  notice.setAttribute("role", "status");
  const conflict = document.createElement("div");
  conflict.className = "slide-conflict";
  let colors = info.slideColors;
  let replace: ReturnType<typeof editSlides>;
  let requested: HTMLElement | null = null;
  function comment() {
    if (!requested || session.dirty || session.files[SLIDES_ENTRY] !== source)
      return;
    const badge = requested;
    requested = null;
    pane.notes.commentOn(badge);
  }
  const session = await openSession(
    {
      agent,
      id: info.id,
      path: SLIDES_ENTRY,
      version: info.version!,
      files: { [SLIDES_ENTRY]: source },
      status(message) {
        const brief = message.length < 16;
        status.textContent = brief ? message : "";
        notice.textContent = brief ? "" : message;
      },
      published(saved) {
        void showSaved(pane, agent, info.id, saved, signal);
        if (!signal.aborted) comment();
      },
    },
    {
      replace(files) {
        replace(
          files[SLIDES_ENTRY],
          files[SLIDES_ENTRY] === source ? colors : undefined,
        );
      },
      conflict(result, resolve) {
        const { base, ours, theirs } = result.files[SLIDES_ENTRY];
        requested = null;
        controls.inert = true;
        body.querySelector<HTMLDialogElement>(".slide-choices")?.close();
        const editor = body.querySelector<HTMLElement>(".slide-editor")!;
        editor.inert = true;
        conflict.textContent =
          base === theirs
            ? "Your deck refers to an image missing from this version. Keep the agent’s deck or ask the agent to restore the image."
            : differences(base, ours, theirs) +
              "Choose one entire deck to keep.";
        for (const [label, content] of [
          ["Keep mine", ours],
          ["Keep agent’s", theirs],
        ]) {
          const choice = document.createElement("button");
          choice.className = "btn";
          choice.textContent = label;
          choice.disabled = base === theirs && content === ours;
          let source = content;
          try {
            const deck = parseDeck(content);
            if (uniqueElementIds(deck.slides, true))
              source = serializeDeck(deck);
          } catch {
            choice.disabled = true;
            choice.title = "Not a valid slide deck";
          }
          choice.onclick = () => {
            conflict.replaceChildren();
            editor.inert = false;
            controls.inert = false;
            resolve({ [SLIDES_ENTRY]: source });
          };
          conflict.append(choice);
        }
        conflict.querySelector<HTMLButtonElement>("button:enabled")!.focus();
      },
    },
    signal,
  );
  if (signal.aborted) return false;
  body.append(notice, conflict);
  const controls = document.createElement("div");
  controls.className = "slide-controls";
  pane._rs.slideControls = controls;
  pane.renderShell();
  replace = editSlides(
    body,
    session.files[SLIDES_ENTRY],
    imageUrl,
    signal,
    (text) => session.type({ [SLIDES_ENTRY]: text }),
    session.flush,
    {
      controls,
      status,
      fits: (text) =>
        !!editBody(agent, info.version!, { [SLIDES_ENTRY]: text }),
      action(name) {
        if (name === "comment") {
          requested = body.querySelector(".slide-current .slide-number");
          if (session.dirty) session.flush();
          else comment();
        } else if (name === "fullscreen") report.fullscreen();
        else
          controls
            .closest(".pane-powerbar")
            ?.querySelector<HTMLElement>(
              name === "close" ? ".x" : `.artifact-${name}-btn`,
            )
            ?.click();
      },
    },
    { backend: backendFor(agent), guest },
    session.files[SLIDES_ENTRY] === source ||
      parseDeck(session.files[SLIDES_ENTRY]).theme === theme
      ? colors
      : undefined,
  );
  pane._rs.editor = {
    guard: session.guard,
    flush: session.flush,
    get dirty() {
      return session.dirty;
    },
    applyRemote(version, text, palette) {
      source = text;
      colors = palette;
      if (palette && !session.dirty && session.files[SLIDES_ENTRY] === text)
        replace(text, palette);
      session.applyRemote(version, { [SLIDES_ENTRY]: text });
      comment();
    },
  };
  signal.addEventListener(
    "abort",
    () => {
      pane._rs.editor = undefined;
      pane._rs.slideControls = undefined;
      pane.renderShell();
    },
    { once: true },
  );
  return true;
}
