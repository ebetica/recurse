// Keep the native picker focusable behind its icon.
import { html } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
export const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? "Cmd" : "Ctrl";
export function button(
  label: string,
  icon: string,
  click: () => void,
  shortcut = "",
  disabled = false,
) {
  return html`<button
    type="button"
    class="btn quiet sm"
    aria-label=${label}
    title=${shortcut ? `${label} (${shortcut})` : label}
    ?disabled=${disabled}
    @mousedown=${(e: MouseEvent) => e.preventDefault()}
    @click=${click}
  >
    ${unsafeHTML(icon)}
  </button>`;
}
export function menu(
  label: string,
  face: unknown,
  run: (command: string) => void,
  choices: [string, string, boolean?][],
  disabled = false,
) {
  return html`<label class="slide-picker" title=${label}
    >${face}<select
      aria-label=${label}
      ?disabled=${disabled}
      @change=${(event: Event) => {
        const select = event.target as HTMLSelectElement;
        const key = select.value;
        select.selectedIndex = 0;
        run(key);
      }}
    >
      <option selected disabled>${label}</option>
      ${choices.map(
        ([key, text, off]) =>
          html`<option value=${key} ?disabled=${off}>${text}</option>`,
      )}
    </select></label
  >`;
}
