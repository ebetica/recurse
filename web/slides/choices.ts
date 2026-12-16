// Pick from the deck itself. Reuse its versioned image URLs and theme colors.
import { html, render } from "lit";
import type { Draft } from "./deck.js";

export function choose(
  root: HTMLElement,
  draft: Draft,
  action: "image" | "replace" | "theme",
  imageUrl: (path: string) => string,
  run: (command: string) => void,
) {
  const theme = action === "theme";
  const title = theme
    ? "Deck theme"
    : action === "image"
      ? "Insert image"
      : "Replace image";
  const dialog = document.createElement("dialog");
  dialog.className = "dialog slide-choices";
  dialog.setAttribute("aria-label", title);
  const current = draft.selected[0];
  const choices = new Set<string>();
  if (theme)
    for (const name of ["paper", "ink", "slate", "bold"]) choices.add(name);
  else
    for (const slide of draft.deck.slides)
      for (const item of slide.elements)
        if (item.type === "image") choices.add(item.src);
  const selected = theme
    ? draft.deck.theme
    : action === "replace" && current?.type === "image"
      ? current.src
      : null;
  render(
    html`<h2>${title}</h2>
      ${choices.size
        ? html`<div class="slide-choice-grid">
            ${Array.from(
              choices,
              (value) =>
                html`<button
                  type="button"
                  class="btn quiet"
                  aria-pressed=${String(selected === value)}
                  aria-label=${theme
                    ? value[0].toUpperCase() + value.slice(1)
                    : value}
                  @click=${() => {
                    dialog.close();
                    if (selected !== value) run(`${action}:${value}`);
                  }}
                >
                  ${theme
                    ? html`<span
                        aria-hidden="true"
                        class="slide-canvas"
                        data-palette=${value}
                        >Aa</span
                      >`
                    : html`<img
                        alt=${value}
                        loading="lazy"
                        src=${imageUrl(value)}
                      />`}
                  <span>${value}</span>
                </button>`,
            )}
          </div>`
        : null}
      ${!theme && choices.size === (selected ? 1 : 0)
        ? html`<p>
            Ask the agent to add ${selected ? "another image" : "an image"} to a
            slide first.
          </p>`
        : null}
      <div class="dialog-buttons">
        <button type="button" class="btn" @click=${() => dialog.close()}>
          Cancel
        </button>
      </div>`,
    dialog,
  );
  dialog.onclose = () => dialog.remove();
  root.append(dialog);
  dialog.showModal();
}
