// Search full documents, not just mounted lines.
import { html, nothing, render } from "lit";
import { type EditorView } from "@codemirror/view";
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  replaceNext,
  replaceAll,
  search,
  SearchQuery,
  setSearchQuery,
} from "@codemirror/search";

export const findPanel = search({
  top: true,
  createPanel(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "code-search";
    const initial = getSearchQuery(view.state);
    let term = initial.search;
    let replacement = initial.replace;
    function update() {
      const query = new SearchQuery({
        search: term,
        replace: replacement,
        literal: true,
      });
      view.dispatch({ effects: setSearchQuery.of(query) });
    }
    function run(action: typeof findNext) {
      const ok = !!term && action(view);
      dom.querySelector("output")!.textContent = ok ? "" : "No match";
    }
    render(
      html`<div>
          <label
            >Find
            <input
              main-field
              .value=${term}
              @input=${(event: InputEvent) => {
                term = (event.target as HTMLInputElement).value;
                update();
              }}
          /></label>
          <button class="btn sm" @click=${() => run(findPrevious)}>
            Previous
          </button>
          <button class="btn sm" @click=${() => run(findNext)}>Next</button>
          <button class="btn sm quiet" @click=${() => closeSearchPanel(view)}>
            Close
          </button>
        </div>
        ${view.state.readOnly
          ? nothing
          : html`<div class="code-desktop">
              <label
                >Replace
                <input
                  .value=${replacement}
                  @input=${(event: InputEvent) => {
                    replacement = (event.target as HTMLInputElement).value;
                    update();
                  }}
              /></label>
              <button class="btn sm" @click=${() => run(replaceNext)}>
                Replace
              </button>
              <button class="btn sm" @click=${() => run(replaceAll)}>
                Replace all
              </button>
            </div>`}<output></output>`,
      dom,
    );
    const field = dom.querySelector("input")!;
    dom.onkeydown = (event) => {
      if (event.key === "Escape") closeSearchPanel(view);
      else if (
        event.key === "Enter" &&
        event.target instanceof HTMLInputElement
      )
        run(
          event.target !== field
            ? replaceNext
            : event.shiftKey
              ? findPrevious
              : findNext,
        );
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    return {
      dom,
      top: true,
      mount() {
        field.select();
      },
    };
  },
});
