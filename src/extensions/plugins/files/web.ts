// File selection belongs to the page; the draft owns the files once attached.
import { explorer } from "./web/explorer/index";
import type { PluginWeb } from "recurse/plugin";
import { NEW_ICON } from "recurse/ui";
import { html } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import {
  openAttachSheet,
  opensAttachSheet,
  type AttachSource,
} from "./web-attach-sheet";

const ACCEPT = { photos: "image/*,video/*", camera: "image/*", files: "" };

export default function files(page: PluginWeb) {
  explorer(page);
  const { signal, attach, wrap } = page;
  const composer = document.getElementById("composer");
  if (!composer || !page.access().canMessage) return;

  const input = document.createElement("input");
  input.id = "file-input";
  input.type = "file";
  input.multiple = true;
  input.hidden = true;
  input.addEventListener(
    "change",
    () => {
      if (input.files) attach([...input.files]);
      input.value = "";
    },
    { signal },
  );
  function pick(source: AttachSource) {
    input.accept = ACCEPT[source];
    input.toggleAttribute("capture", source === "camera");
    input.multiple = source !== "camera";
    input.click();
  }
  function open(event: Event) {
    if (opensAttachSheet())
      openAttachSheet(page, event.currentTarget as HTMLElement, pick);
    else pick("files");
  }
  wrap("composer.start", (next) => (agent, canAttach) => {
    input.disabled = !canAttach;
    return html`<button
        id="attach"
        class="choice-pill"
        type="button"
        title="Add photos and files"
        aria-label="Add photos and files"
        ?disabled=${!canAttach}
        @click=${open}
      >
        ${unsafeHTML(NEW_ICON)}</button
      >${input}${next(agent, canAttach)}`;
  });

  composer.addEventListener(
    "paste",
    (event) => {
      const files = event.clipboardData?.files;
      if (!files?.length) return;
      event.preventDefault();
      attach([...files]);
    },
    { signal },
  );
  let depth = 0;
  const reset = () => {
    depth = 0;
    composer.classList.remove("dragover");
  };
  signal.addEventListener("abort", reset);
  composer.addEventListener(
    "dragenter",
    (event) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      depth++;
      composer.classList.add("dragover");
    },
    { signal },
  );
  composer.addEventListener(
    "dragleave",
    () => {
      if (--depth <= 0) reset();
    },
    { signal },
  );
  composer.addEventListener(
    "drop",
    (event) => {
      reset();
      const files = event.dataTransfer?.files;
      if (!files?.length) return;
      event.preventDefault();
      attach([...files]);
    },
    { signal },
  );
}
