// Draft choices use the composer's pill and auto-dismiss popover with a list of named options.
import { html, render } from "lit";

export function draftChoice(
  host: HTMLElement,
  label: string,
  options: string[],
  chosen: string,
  apply: (value: string) => void,
): void {
  const id = host.id.replace(/-host$/, "");
  const paint = () =>
    render(
      html` <button
          id=${id}
          type="button"
          class="choice-pill"
          popovertarget=${`${id}-menu`}
          aria-haspopup="menu"
          aria-label=${`${label}: ${chosen}`}
        >
          <span>${label}</span><strong>${chosen}</strong>
        </button>
        <div
          id=${`${id}-menu`}
          class="menu draft-menu"
          popover="auto"
          role="menu"
          aria-label=${label}
          @toggle=${(event: ToggleEvent) => {
            const menu = event.currentTarget as HTMLElement;
            const trigger = menu.previousElementSibling as HTMLButtonElement;
            const open = menu.matches(":popover-open");
            trigger.setAttribute("aria-expanded", String(open));
            if (!open) return;
            const rect = trigger.getBoundingClientRect();
            menu.style.left = `${Math.max(12, Math.min(rect.left + (rect.width - menu.offsetWidth) / 2, innerWidth - menu.offsetWidth - 12))}px`;
            menu.style.top = `${Math.min(rect.bottom + 8, innerHeight - menu.offsetHeight - 12)}px`;
            menu.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
          }}
          @keydown=${(event: KeyboardEvent) => {
            const menu = event.currentTarget as HTMLElement;
            if (event.key === "Escape" || event.key === "Tab") {
              event.stopPropagation();
              menu.hidePopover();
              return;
            }
            const buttons = Array.from(menu.querySelectorAll("button"));
            const index = buttons.indexOf(event.target as HTMLButtonElement);
            const next = {
              ArrowUp: index - 1,
              ArrowDown: index + 1,
              Home: 0,
              End: buttons.length - 1,
            }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            buttons[(next + buttons.length) % buttons.length]?.focus();
          }}
        >
          ${options.map(
            (value) =>
              html`<button
                type="button"
                class="menu-item"
                role="menuitemradio"
                aria-checked=${String(value === chosen)}
                @click=${(event: Event) => {
                  (
                    event.currentTarget as HTMLElement
                  ).parentElement!.hidePopover();
                  chosen = value;
                  apply(value);
                  paint();
                }}
              >
                ${value}
              </button>`,
          )}
        </div>`,
      host,
    );
  paint();
}
