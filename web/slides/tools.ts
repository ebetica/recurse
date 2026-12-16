// Controls must stay outside the scaled canvas.
import { html, render } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import {
  COPY_ICON,
  DELETE_ICON,
  FORMAT_ICONS,
  MESSAGE_ICON,
  MORE_ICON,
  NEW_ICON,
  SLIDE_ICONS,
  slideIcon as icon,
} from "../icons.js";
import { paint } from "./canvas.js";
import { button, menu, mod } from "./controls.js";
import type { Draft } from "./deck.js";
import type { attachSlides } from "./viewer.js";
import { filmstrip } from "./strip.js";

export interface SlideHost {
  controls: HTMLElement;
  status: HTMLElement;
  fits: (source: string) => boolean;
  action: (name: string) => void;
}
const presets: [string, number][] = [
  ["Lead", 96],
  ["Title", 64],
  ["Heading", 48],
  ["Body", 32],
  ["Caption", 24],
];
const formats = [
  ["strong", "Bold", "B"],
  ["em", "Italic", "I"],
  ["underline", "Underline", "U"],
  ["bullet_list", "Bulleted list", ""],
  ["link", "Link…", "K"],
];
export function tools(
  viewer: ReturnType<typeof attachSlides>,
  draft: Draft,
  run: (command: string) => void,
  host: SlideHost,
  imageUrl: (name: string) => string,
  signal: AbortSignal,
) {
  const { root, stage, present, show } = viewer;
  const strip = filmstrip(root, draft, show, run, imageUrl, signal);
  const insert = document.createElement("div");
  insert.className = "slide-pill slide-insert";
  const floating = document.createElement("div");
  floating.className = "slide-tools";
  const pill = document.createElement("div");
  pill.className = "slide-pill";
  const inlineTools = document.createElement("div");
  inlineTools.className = "slide-inline";
  floating.append(pill, inlineTools);
  function overflow() {
    floating.classList.toggle("previous-tools", pill.scrollLeft > 1);
    floating.classList.toggle(
      "more-tools",
      pill.scrollLeft + pill.clientWidth < pill.scrollWidth - 1,
    );
  }
  pill.onscroll = overflow;
  root.append(insert, floating);
  present.innerHTML = icon("M7 5v14l12-7Z") + "<span>Present</span>";
  present.className = "btn primary sm slide-present";
  present.title = "Present";
  present.setAttribute("aria-label", "Present");
  const act = (
    label: string,
    path: string,
    key: string,
    shortcut = "",
    disabled = false,
  ) => button(label, icon(path), () => run(key), shortcut, disabled);
  function update(editing: boolean) {
    const full = draft.slide.elements.length >= 100;
    const theme = draft.deck.theme;
    render(
      html`${host.status}${act(
        "Undo",
        "M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3",
        "undo",
        mod + "+Z",
        !draft.past.length,
      )}${act(
        "Redo",
        "M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3",
        "redo",
        mod + "+Shift+Z",
        !draft.future.length,
      )}
      ${button("Theme", SLIDE_ICONS.theme, () => run("theme"))}
      ${button("Comment", MESSAGE_ICON, () => host.action("comment"))}
      ${menu(
        "More",
        unsafeHTML(MORE_ICON),
        (key) => (key === "save" ? run(key) : host.action(key)),
        [
          ["save", `Save now (${mod}+S)`],
          ["comment", "Comment"],
          ["browse", "All artifacts"],
          ["refresh", "Refresh artifact"],
          ...(matchMedia("(max-width:700px)").matches
            ? []
            : ([
                ["fullscreen", "Toggle fullscreen"],
                ["close", "Close"],
              ] as [string, string][])),
          ["delete", "Delete artifact"],
        ],
      )}${present}`,
      host.controls,
    );
    render(
      html`${menu(
          "New slide",
          unsafeHTML(NEW_ICON),
          run,
          [
            ["blank", "Blank"],
            ["title", "Title"],
            ["title-body", "Title and body"],
          ],
          draft.deck.slides.length >= 200,
        )}<i></i>${act("Text box", "M5 6h14M12 6v13", "text", "", full)}${menu(
          "Shape",
          unsafeHTML(SLIDE_ICONS.shape),
          run,
          [
            ["rect", "Rectangle"],
            ["ellipse", "Ellipse"],
            ["line", "Line"],
            ["arrow", "Arrow"],
          ],
          full,
        )}${act(
          "Insert image",
          "M3 4h18v16H3ZM3 16l5-5 4 4 3-3 6 6M16 8h1",
          "image",
          "",
          full,
        )}`,
      insert,
    );
    strip();
    const selected = draft.selected;
    floating.hidden = !selected.length;
    const item = selected.length === 1 ? selected[0] : undefined;
    const style = item?.type === "text" ? item.style : null;
    const type = style
      ? (presets.find(([, size]) => size === style.size)?.[0] ?? "Text")
      : "";
    const color = style?.color ?? "text";
    render(
      html`${style
        ? html`${menu(
              "Text style",
              html`${type}<span>${style.size}</span>`,
              run,
              presets.map(([name, size]) => [
                "size:" + size,
                name + " " + size,
              ]),
            )}<i></i> ${editing
              ? null
              : formats.map(([name, label, key]) =>
                  button(
                    label,
                    FORMAT_ICONS[name],
                    () => run("format:" + name),
                    key ? mod + "+" + key : "",
                  ),
                )}
            ${menu(
              "Text color",
              html`<span
                class="slide-swatch slide-canvas"
                data-palette=${theme}
                style=${`background:${paint(color)}`}
              ></span>`,
              run,
              ["text", "accent", "muted", "surface", "background"].map(
                (name) => [
                  "color:" + name,
                  name[0].toUpperCase() + name.slice(1),
                ],
              ),
            )}
            ${menu(
              "Alignment",
              unsafeHTML(icon("M4 6h16M4 12h10M4 18h16")),
              run,
              [
                ["align:left", "Left"],
                ["align:center", "Center"],
                ["align:right", "Right"],
              ],
            )}`
        : html`${item?.type === "image"
              ? html` <button
                    type="button"
                    class="btn sm quiet"
                    aria-label="Replace image"
                    @click=${() => run("replace")}
                  >
                    Replace
                  </button>
                  ${menu(
                    "Image fit",
                    item.fit === "contain" ? "Fit" : "Fill",
                    run,
                    [
                      ["fit:contain", "Fit entire image"],
                      ["fit:cover", "Fill frame"],
                    ],
                  )}<i></i>`
              : null}${act(
              "Bring forward",
              "M4 16V5h12M8 8h12v12H8Z",
              "forward",
            )}${act("Send backward", "M20 8v12H8M4 4h12v12H4Z", "backward")}<i
            ></i>`}
      ${button(
        "Duplicate",
        COPY_ICON,
        () => run("duplicate"),
        mod + "+D",
        selected.length + draft.slide.elements.length > 100,
      )}${button("Delete", DELETE_ICON, () => run("delete"), "Delete")}${editing
        ? button("Done", icon("M4 12l5 5L20 6"), () => run("done"), "Esc")
        : null}`,
      pill,
    );
    const parent = editing ? pill : floating;
    if (parent !== inlineTools.parentNode) parent.append(inlineTools);
  }
  function position(center: number, top: number) {
    const width = floating.offsetWidth,
      height = floating.offsetHeight;
    const phone = root.clientWidth <= 540;
    overflow();
    floating.style.left = `${Math.max(8, Math.min(root.clientWidth - width - 8, (phone ? root.clientWidth / 2 : center) - width / 2))}px`;
    floating.style.top = `${Math.max(0, (phone ? Math.min(top, stage.getBoundingClientRect().top - root.getBoundingClientRect().top - 8) : top) - height - 4)}px`;
  }
  return { update, position, inlineTools };
}
