// Formatting controls keep the editor selection when clicked. A native
// block menu works with touch and keyboard without a separate overlay.
import { html, nothing, render } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { FORMAT_ICONS, MESSAGE_ICON, MORE_ICON } from "../icons.js";
import { setBlockType } from "prosemirror-commands";
import { undo, redo } from "prosemirror-history";
import { selectionBar } from "./selection-bar.js";
import type { EditorView } from "prosemirror-view";
import type { Command } from "prosemirror-state";
import { active, block, commands } from "./commands.js";
import { safeLink, schema } from "./markdown.js";

const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? "Cmd" : "Ctrl";

export function toolbar(
  root: HTMLElement,
  getView: () => EditorView,
  signal: AbortSignal,
  inline = false,
  insertImage?: (file: File) => void,
) {
  const bar = document.createElement("div");
  bar.className = "doc-toolbar";
  const linkForm = document.createElement("form");
  linkForm.hidden = true;
  bar.append(linkForm);
  const controls = document.createElement("div");
  bar.prepend(controls);
  const hint = document.createElement("span");
  hint.className = "doc-shortcut";
  bar.append(hint);
  controls.addEventListener("focusin", ({ target }) => {
    if (target instanceof HTMLElement && target.matches(":focus-visible"))
      hint.textContent = target.title;
  });
  controls.addEventListener("focusout", () => {
    hint.textContent = "";
  });
  root.append(bar);
  const link: Command = (state) => {
    const view = getView();
    const { $from } = state.selection;
    const type = schema.marks.link!;
    const current = type.isInSet($from.nodeAfter?.marks ?? $from.marks());
    const close = () => {
      linkForm.hidden = true;
      view.focus();
    };
    render(
      html`<label
          >Link
          <input required aria-label="Link address" placeholder="https://"
        /></label>
        ${current
          ? html`<button
              class="btn sm quiet"
              type="button"
              @click=${() => apply(null)}
            >
              Remove link
            </button>`
          : nothing}
        <button class="btn sm quiet" type="button" @click=${close}>
          Cancel
        </button>
        <button class="btn sm" type="submit">Apply</button>`,
      linkForm,
    );
    bar.hidden = false;
    linkForm.hidden = false;
    const input = linkForm.querySelector("input")!;
    input.value = current?.attrs.href ?? "";
    input.focus({ preventScroll: true });
    input.select();
    input.oninput = () => input.setCustomValidity("");
    input.onkeydown = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    linkForm.onsubmit = (e) => {
      e.preventDefault();
      const href = input.value
        .trim()
        .replace(/^www\.(?=[^/?#]+\.[^/?#])/i, "https://$&");
      if (!safeLink(href)) {
        input.setCustomValidity(
          "Use a web address, email link or relative path.",
        );
        input.reportValidity();
        return;
      }
      apply(href);
    };
    function apply(href: string | null) {
      if (view.state.doc !== state.doc) return close();
      let { from, to } = state.selection;
      const tr = view.state.tr;
      if (current && from === to) {
        let index = $from.index();
        from = $from.pos - $from.textOffset;
        to = from;
        while (
          index > 0 &&
          current.isInSet($from.parent.child(index - 1).marks)
        ) {
          from -= $from.parent.child(--index).nodeSize;
        }
        index = $from.index();
        while (
          index < $from.parent.childCount &&
          current.isInSet($from.parent.child(index).marks)
        ) {
          to += $from.parent.child(index++).nodeSize;
        }
      }
      if (href === null) tr.removeMark(from, to, type);
      else {
        if (from === to) tr.insertText(href, from);
        tr.addMark(
          from,
          from === to ? from + href.length : to,
          type.create({ href }),
        );
      }
      view.dispatch(tr);
      close();
    }
    return true;
  };
  const actions = commands(link, inline).filter(
    (action) =>
      !inline ||
      ["strong", "em", "underline", "bullet_list", "link"].includes(
        action.name,
      ),
  );
  if (insertImage)
    actions.splice(actions.findIndex(({ name }) => name === "link") + 1, 0, {
      name: "image",
      label: "Insert image",
      run() {
        const picker = document.createElement("input");
        picker.type = "file";
        picker.accept = "image/png,image/jpeg,image/gif,image/webp";
        picker.onchange = () => {
          const file = picker.files?.[0];
          if (file) insertImage(file);
        };
        picker.click();
        return true;
      },
    });
  const blocks = [0, 1, 2, 3, 4, 5, 6].map((level) => ({
    label: level ? `Heading ${level}` : "Text",
    run: block(level),
  }));
  if (!inline)
    blocks.push(actions.find((a) => a.name === "blockquote")!, {
      label: "Code block",
      run: setBlockType(schema.nodes.code_block!),
    });
  const lists = actions.filter((a) => a.name.endsWith("_list"));
  const images = actions.filter((a) => a.name === "image");
  const more = [
    ...images,
    { label: "Undo", run: undo },
    { label: "Redo", run: redo },
  ];
  const primary = inline
    ? actions
    : actions.filter(
        (a) =>
          !lists.includes(a) && a.name !== "blockquote" && a.name !== "image",
      );
  const menu = document.createElement("div");
  menu.className = "doc-insert";
  menu.hidden = true;
  bar.append(menu);
  const place = inline
    ? undefined
    : selectionBar(root, bar, linkForm, menu, getView, signal);
  function run(cmd: Command) {
    const view = getView();
    view.focus();
    cmd(view.state, view.dispatch, view);
  }
  if (!inline)
    render(
      html`<div role="menu" aria-label="Insert block">
        ${[...blocks, ...lists, ...images].map(
          ({ label, run: cmd }) =>
            html`<button
              class="btn sm quiet"
              type="button"
              role="menuitem"
              tabindex="-1"
              @mousedown=${(e: MouseEvent) => e.preventDefault()}
              @click=${() => {
                const view = getView();
                const { $from } = view.state.selection;
                if ($from.parent.textContent !== "/") return;
                menu.hidden = true;
                view.dispatch(view.state.tr.delete($from.start(), $from.end()));
                run(cmd);
              }}
            >
              ${label}
            </button>`,
        )}
      </div>`,
      menu,
    );
  function dropdown(
    label: string,
    icon: string,
    items: typeof blocks,
    title = label,
  ) {
    return html`<label class="doc-dropdown"
      >${icon === "Aa" ? icon : unsafeHTML(icon)}
      <select
        aria-label=${label}
        title=${title}
        tabindex=${label === "Block type" ? 0 : -1}
        @change=${(e: Event) => {
          const select = e.target as HTMLSelectElement;
          const item = items[select.selectedIndex - 1];
          select.selectedIndex = 0;
          if (item) run(item.run);
        }}
      >
        <option disabled selected>${label}</option>
        ${items.map(
          ({ run, label }) =>
            html`<option
              ?disabled=${(run === undo || run === redo) &&
              !run(getView().state)}
            >
              ${label}
            </option>`,
        )}
      </select></label
    >`;
  }
  function update(source: boolean, changed = false, locked = false) {
    if (changed || source || locked) linkForm.hidden = true;
    const view = getView();
    const selection = view.state.selection;
    menu.hidden =
      inline ||
      source ||
      locked ||
      !changed ||
      !selection.empty ||
      selection.$from.parent.type !== schema.nodes.paragraph ||
      selection.$from.parent.textContent !== "/" ||
      !selection.$from.parentOffset;
    if (!place) bar.hidden = source || locked;
    else place(source || locked, changed);
    if (locked) return bar.remove();
    if (!bar.parentNode) root.prepend(bar);
    render(
      html`<div
        role=${inline ? "group" : "toolbar"}
        aria-label="Markdown formatting"
        class="doc-tools"
      >
        <div class="doc-format">
          ${inline
            ? nothing
            : dropdown(
                "Block type",
                "Aa",
                blocks,
                `Block type (${mod}+Alt+1–6)`,
              )}
          ${inline
            ? nothing
            : dropdown("Lists", FORMAT_ICONS.bullet_list!, lists)}
          ${primary.map(
            ({ name, label, key, run: cmd }) =>
              html`<button
                type="button"
                class="btn sm quiet"
                tabindex=${inline ? 0 : -1}
                aria-label=${label}
                title=${key ? `${label} (${mod}+${key.toUpperCase()})` : label}
                aria-pressed=${String(active(view.state, name))}
                @mousedown=${(e: MouseEvent) => e.preventDefault()}
                @click=${() => run(cmd)}
              >
                ${unsafeHTML(FORMAT_ICONS[name])}
              </button>`,
          )}
          ${inline ? nothing : dropdown("More formatting", MORE_ICON, more)}
          ${inline
            ? nothing
            : html`<button
                type="button"
                class="btn sm quiet"
                aria-label="Comment"
                title="Comment"
                tabindex="-1"
                ?disabled=${selection.empty}
                @mousedown=${(e: MouseEvent) => e.preventDefault()}
                @click=${() => {
                  view.focus();
                  view.dom.dispatchEvent(
                    new Event("doc-comment", { bubbles: true }),
                  );
                }}
              >
                ${unsafeHTML(MESSAGE_ICON)}
              </button>`}
        </div>
      </div>`,
      controls,
    );
  }
  return { actions, update };
}
