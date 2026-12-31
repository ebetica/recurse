// Conflict offsets refer to the common base.
import { html, render } from "lit";
import type { mountDoc, loadMarkdown } from "recurse/document-view";
type DiffArrays = Awaited<ReturnType<typeof loadMarkdown>>["diffArrays"];

interface Change {
  from: number;
  to: number;
  text: string;
  mine: boolean;
}
const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
function changes(
  diffArrays: DiffArrays,
  base: string[],
  text: string,
  mine: boolean,
): Change[] {
  const edits: Change[] = [];
  let pos = 0;
  const diff = diffArrays(base, lines(text), { maxEditLength: 2000 });
  if (!diff) return [{ from: 0, to: base.length, text, mine }];
  for (const part of diff) {
    if (part.removed)
      edits.push({ from: pos, to: pos + part.count, text: "", mine });
    if (part.added) {
      const last = edits.at(-1);
      if (last && last.to === pos) last.text += part.value.join("");
      else edits.push({ from: pos, to: pos, text: part.value.join(""), mine });
    } else pos += part.count;
  }
  return edits;
}

export function conflictBanner(
  draw: typeof mountDoc,
  diffArrays: DiffArrays,
  original: string,
  ours: string,
  theirs: string,
  options: Parameters<typeof mountDoc>[1],
  resolve: (text: string) => void,
) {
  const base = lines(original);
  const edits = [
    ...changes(diffArrays, base, ours, true),
    ...changes(diffArrays, base, theirs, false),
  ].sort((a, b) => a.from - b.from);
  const parts: string[] = [];
  const regions: Array<{ index: number; mine: string; agent: string }> = [];
  let pos = 0;
  for (let i = 0; i < edits.length; ) {
    const start = edits[i]!.from;
    parts.push(base.slice(pos, start).join(""));
    const group: Change[] = [];
    pos = start;
    while (i < edits.length && edits[i]!.from <= pos) {
      const edit = edits[i++]!;
      group.push(edit);
      pos = Math.max(pos, edit.to);
    }
    const version = (mine: boolean) => {
      let cursor = start,
        text = "";
      for (const edit of group)
        if (edit.mine === mine) {
          text += base.slice(cursor, edit.from).join("") + edit.text;
          cursor = edit.to;
        }
      return text + base.slice(cursor, pos).join("");
    };
    const mine = version(true),
      agent = version(false);
    if (
      mine !== agent &&
      group.some((edit) => edit.mine) &&
      group.some((edit) => !edit.mine)
    )
      regions.push({ index: parts.length, mine, agent });
    parts.push(group.some((edit) => edit.mine) ? mine : agent);
  }
  parts.push(base.slice(pos).join(""));
  const banner = document.createElement("aside");
  banner.className = "doc-conflict";
  if (!regions.length) {
    queueMicrotask(() => resolve(parts.join("")));
    return { banner, offset: 0 };
  }
  const offset = parts.slice(0, regions[0]!.index).join("").length;
  let remaining = regions.length;

  render(
    html`<strong>Both versions changed the same text.</strong> ${regions.map(
        ({ index, mine, agent }) => {
          const readers = new AbortController();
          const signal = AbortSignal.any([options.signal, readers.signal]);
          const side = (text: string) => {
            const root = document.createElement("div");
            const content = text || "(deleted)";
            draw(root, { ...options, signal, previous: undefined }, content);
            return html`<div class="doc-side">
              ${root}
              <pre>${content}</pre>
            </div>`;
          };
          const choose = (event: Event, text: string) => {
            readers.abort();
            parts[index] = text;
            (event.target as HTMLElement).closest("section")!.remove();
            if (!--remaining) resolve(parts.join(""));
          };
          return html`<section>
            <b>You</b>
            ${side(mine)}
            <b>Latest version</b>
            ${side(agent)}
            <button class="btn sm" @click=${(e: Event) => choose(e, mine)}>
              Keep mine
            </button>
            <button class="btn sm" @click=${(e: Event) => choose(e, agent)}>
              Use latest
            </button>
          </section>`;
        },
      )}`,
    banner,
  );
  return { banner, offset };
}
