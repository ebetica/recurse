// History shares unchanged elements; never mutate a revision.
import {
  withinSlideTableBudget,
  HEIGHT,
  WIDTH,
  parseDeck,
  uniqueElementIds,
  newSlideId as id,
  serializeDeck as serialize,
  type Slide,
} from "../../src/shared/slides.js";
import { placed } from "./canvas.js";

type Item = Slide["elements"][number];
type Deck = ReturnType<typeof parseDeck>;
export type Box = ReturnType<typeof placed>;
type Snapshot = { deck: Deck; index: number; ids: string[] };
const encoder = new TextEncoder();
function text(value: string): Item {
  return {
    id: id(),
    x: undefined,
    y: undefined,
    w: undefined,
    h: undefined,
    r: 0,
    type: "text",
    text: value,
    style: { size: 32, align: "left", color: undefined },
  };
}
export class Draft {
  index = 0;
  ids: string[] = [];
  past: Snapshot[] = [];
  future: Snapshot[] = [];
  constructor(
    original: string,
    public problem: (message: string) => void,
    public change: (source: string) => void,
    public fits: (source: string) => boolean,
  ) {
    this.deck = parseDeck(original);
    uniqueElementIds(this.deck.slides, true);
  }
  deck: Deck;
  get slide() {
    return this.deck.slides[this.index];
  }
  get selected() {
    return this.slide.elements.filter((e) => this.ids.includes(e.id));
  }
  snapshot(): Snapshot {
    return { deck: this.deck, index: this.index, ids: this.ids };
  }
  restore(redo: boolean) {
    const [from, to] = redo
      ? [this.future, this.past]
      : [this.past, this.future];
    const next = from.at(-1);
    if (!next) return;
    const source = serialize(next.deck);
    if (!this.fits(source)) {
      this.problem(
        "Cannot restore this revision. The save request exceeds 2 MiB.",
      );
      return;
    }
    from.pop();
    to.push(this.snapshot());
    Object.assign(this, next);
    this.problem("");
    this.change(source);
  }
  update(
    slides: Slide[],
    index: number,
    ids: string[],
    group = false,
    theme = this.deck.theme,
  ) {
    const next = { ...this.deck, slides, theme };
    const source = serialize(next);
    if (!this.fits(source)) {
      this.problem(
        "Edit not applied. The save request exceeds 2 MiB. Remove content or split it into smaller decks.",
      );
      return false;
    }
    this.problem("");
    if (!group) {
      this.past.push(this.snapshot());
      if (this.past.length > 80) this.past.shift();
      this.future = [];
    }
    this.deck = next;
    this.index = index;
    this.ids = ids;
    this.change(source);
    return true;
  }
  elements(elements: Item[], ids = this.ids, group = false) {
    const slides = this.deck.slides.slice();
    slides[this.index] = { ...this.slide, elements };
    for (const [i, item] of elements.entries()) {
      if (item.type !== "text" || item === this.slide.elements[i]) continue;
      if (
        encoder.encode(item.text).length > 20480 ||
        !withinSlideTableBudget(item.text)
      ) {
        this.problem(
          "Edit not applied. Split long text or large tables into smaller boxes.",
        );
        return false;
      }
    }
    return this.update(slides, this.index, ids, group);
  }
  insert(kind: "text" | "rect" | "ellipse" | "arrow" | "line") {
    if (this.slide.elements.length >= 100) return;
    const item: Item =
      kind === "text"
        ? { ...text("Text"), x: 340, y: 300, w: 600, h: 120 }
        : {
            id: id(),
            x: 480,
            y: 260,
            w: 320,
            h: kind === "line" || kind === "arrow" ? 64 : 200,
            r: 0,
            type: "shape",
            shape: kind,
            fill: "accent",
            stroke: undefined,
          };
    this.elements([...this.slide.elements, item], [item.id]);
  }
  insertImage(src: string) {
    if (this.slide.elements.length >= 100) return;
    const image: Item = {
      id: id(),
      type: "image",
      src,
      fit: "contain",
      x: 320,
      y: 180,
      w: 640,
      h: 360,
      r: 0,
    };
    this.elements([...this.slide.elements, image], [image.id]);
  }
  arrange(action: string) {
    const source = this.slide.elements;
    const has = (item: Item) => this.ids.includes(item.id);
    if (action === "duplicate") {
      if (source.length + this.ids.length > 100) return;
      const copies = this.selected.map((item) => {
        const box = placed(this.slide, source.indexOf(item));
        return {
          ...item,
          ...box,
          id: id(),
          x: Math.min(WIDTH - 1, box.x + 24),
          y: Math.min(HEIGHT - 1, box.y + 24),
        };
      });
      this.elements(
        [...source, ...copies],
        copies.map((e) => e.id),
      );
      return;
    }
    const items =
      action === "delete" ? source.filter((e) => !has(e)) : source.slice();
    if (action !== "delete") {
      const step = action === "forward" ? 1 : -1;
      for (
        let i = step === 1 ? items.length - 2 : 1;
        items[i] && items[i + step];
        i -= step
      ) {
        if (has(items[i]) && !has(items[i + step]))
          [items[i], items[i + step]] = [items[i + step], items[i]];
      }
    }
    // Layout slots follow array order. Freeze only elements that change slots.
    this.elements(
      items.map((e, i) =>
        e === source[i]
          ? e
          : { ...e, ...placed(this.slide, source.indexOf(e)) },
      ),
      action === "delete" ? [] : this.ids,
    );
  }
  slideAction(action: string) {
    const slides = this.deck.slides.slice();
    let index = this.index;
    if (action === "delete") {
      if (slides.length === 1) return;
      slides.splice(index, 1);
      index = Math.min(index, slides.length - 1);
    } else if (action === "earlier" || action === "later") {
      index += action === "later" ? 1 : -1;
      if (!slides[index]) return;
      slides.splice(this.index, 1);
      slides.splice(index, 0, this.slide);
    } else {
      if (slides.length >= 200) return;
      const layout =
        action === "title" || action === "title-body" ? action : "blank";
      const elements = layout === "blank" ? [] : [text("# Title")];
      if (layout === "title-body") elements.push(text("Body"));
      slides.splice(
        ++index,
        0,
        action === "duplicate"
          ? {
              ...this.slide,
              id: id(),
              elements: this.slide.elements.map((item) => ({
                ...item,
                id: id(),
              })),
            }
          : { id: id(), layout, elements, notes: undefined },
      );
    }
    this.update(slides, index, []);
  }
}
