// Images come from the pinned deck. Refresh the palette list each time it opens.
import { html, render } from "lit";
import { styleMap } from "lit/directives/style-map.js";
import { slideFallback, slideTheme } from "../../protocol";
import type { Draft } from "./deck.js";
import type { deckThemes } from "./themes.js";

function matches(title: string, query: string) {
  const fold = (value: string) =>
    value
      .normalize("NFD")
      .replace(/[\p{M}\s]/gu, "")
      .toLowerCase();
  const name = fold(title);
  let i = 0;
  for (const letter of fold(query)) {
    i = name.indexOf(letter, i);
    if (i < 0) return false;
    i += letter.length;
  }
  return true;
}
export function choose(
  root: HTMLElement,
  draft: Draft,
  action: "image" | "replace" | "theme",
  imageUrl: (path: string) => string,
  run: (command: string) => void,
  themes: ReturnType<typeof deckThemes>,
) {
  const theme = action === "theme";
  const title = theme
    ? "Deck theme"
    : action === "image"
      ? "Insert image"
      : "Replace image";
  const dialog = document.createElement("dialog");
  dialog.className = "dialog slide-choices";
  dialog.dataset.localKeys = "";
  dialog.setAttribute("aria-label", title);
  const current = draft.selected[0];
  const images = new Set<string>();
  if (!theme)
    for (const slide of draft.deck.slides)
      for (const item of slide.elements)
        if (item.type === "image") images.add(item.src);
  let palettes = themes.choices;
  let status = theme && !palettes.length ? "Loading themes…" : "";
  function draw() {
    const query = dialog.querySelector("input")?.value ?? "";
    const selected = theme
      ? slideTheme(palettes, draft.deck.theme)?.name
      : action === "replace" && current?.type === "image"
        ? current.src
        : null;
    const choices = theme
      ? palettes.filter(({ name }) => matches(name, query))
      : Array.from(images, (name) => ({ name, colors: null }));
    render(
      html`<h2>${title}</h2>
        ${theme
          ? html`<label
                >Filter themes<input
                  class="text-field"
                  type="search"
                  @input=${draw}
              /></label>
              ${!status && !selected
                ? html`<p>
                    Missing theme: ${draft.deck.theme}. Showing
                    ${slideFallback}.
                  </p>`
                : null}
              ${status || !choices.length
                ? html`<p role="status">${status || "No matching themes."}</p>`
                : null}`
          : null}
        ${choices.length
          ? html`<div class="slide-choice-grid">
              ${choices.map(
                ({ name, colors }) =>
                  html`<button
                    type="button"
                    class="btn quiet"
                    aria-pressed=${String(selected === name)}
                    aria-label=${name}
                    @click=${() => {
                      dialog.close();
                      if (selected !== name) run(`${action}:${name}`);
                    }}
                  >
                    ${colors
                      ? html`<span
                          aria-hidden="true"
                          class="slide-canvas"
                          style=${styleMap(colors)}
                          >Aa</span
                        >`
                      : html`<img
                          alt=${name}
                          loading="lazy"
                          src=${imageUrl(name)}
                        />`}
                    <span>${name}</span>
                  </button>`,
              )}
            </div>`
          : null}
        ${!theme && choices.length === (selected ? 1 : 0)
          ? html`<p>
              Ask the agent to add ${selected ? "another image" : "an image"} to
              a slide first.
            </p>`
          : null}
        <div class="dialog-buttons">
          <button type="button" class="btn" @click=${() => dialog.close()}>
            Cancel
          </button>
        </div>`,
      dialog,
    );
  }
  draw();
  dialog.onclose = () => dialog.remove();
  dialog.onkeydown = (event) => {
    if (event.target instanceof HTMLInputElement) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        dialog
          .querySelector<HTMLButtonElement>(".slide-choice-grid button")
          ?.focus();
      }
      return;
    }
    if (
      !(event.target instanceof HTMLButtonElement) ||
      !event.key.startsWith("Arrow")
    )
      return;
    const item = event.target;
    const grid = item.closest(".slide-choice-grid");
    if (!grid) return;
    const buttons = Array.from(grid.querySelectorAll("button"));
    const columns =
      getComputedStyle(grid).gridTemplateColumns.split(" ").length;
    const step =
      event.key === "ArrowUp"
        ? -columns
        : event.key === "ArrowDown"
          ? columns
          : event.key === "ArrowLeft"
            ? -1
            : 1;
    event.preventDefault();
    buttons[buttons.indexOf(item) + step]?.focus();
  };
  root.append(dialog);
  dialog.showModal();
  if (theme) {
    revealSelection();
    void load();
  }
  async function load() {
    const empty = !palettes.length;
    try {
      palettes = await themes.refresh();
      status = "";
    } catch {
      status = "Couldn’t load themes. Reopen to try again.";
    }
    if (!dialog.open) return;
    draw();
    if (empty) revealSelection();
  }
  function revealSelection() {
    dialog
      .querySelector('[aria-pressed="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }
}
