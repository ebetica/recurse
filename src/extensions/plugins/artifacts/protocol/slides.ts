// Validate decks again at the browser trust boundary.
export const SLIDES_ENTRY = "slides.json";
export const DECK_BYTES = 2 * 1024 * 1024;
export const WIDTH = 1280,
  HEIGHT = 720;
const layouts = [
  "title",
  "title-body",
  "two-column",
  "image-right",
  "section",
  "blank",
] as const;
const legacyThemes = new Map([
  ["paper", "GitHub Light"],
  ["ink", "Tokyo Night"],
  ["slate", "Nord Light"],
  ["bold", "Ocean"],
]);
export const slideFallback = "GitHub Light";
export interface SlideColors {
  background: string;
  surface: string;
  text: string;
  muted: string;
  accent: string;
}
export function isSlidePalette(colors: SlideColors) {
  return [
    colors.background,
    colors.surface,
    colors.text,
    colors.muted,
    colors.accent,
  ].every(
    (value) => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value),
  );
}
export function slideTheme<T extends { name: string }>(
  themes: T[],
  name: string,
) {
  return (
    themes.find((t) => t.name === name) ??
    themes.find((t) => t.name === legacyThemes.get(name))
  );
}
function themeName(value: unknown) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 80 ||
    value.trim() !== value
  )
    throw Error(
      "theme must be a Recurse theme name (1–80 characters). List names with recurse_settings themes.",
    );
  return value;
}
const encoder = new TextEncoder();
const TABLE_CELLS = 1000;

/** Marked pads even pipe-free rows to the header width. Each column needs
 * a dash run on the delimiter line, which must contain a pipe or colon.
 * Bound all tables together before lexing, including nested lists and quotes. */
export function withinSlideTableBudget(text: string) {
  const lines = text.split(/\r\n?|\n/);
  for (const line of lines) {
    if (!/[|:]/.test(line)) continue;
    const columns = Math.min(
      line.split("|").length,
      line.match(/-+/g)?.length ?? 0,
    );
    if (columns * (lines.length - 1) > TABLE_CELLS) return false;
  }
  return true;
}

function fields(value: unknown, path: string, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error(`${path} must be an object`);
  for (const key of Object.keys(value))
    if (!keys.includes(key))
      throw Error(`${path}.${key.slice(0, 80)} is not a supported field`);
  return value as Record<string, unknown>;
}
function choice<const T extends string>(
  value: unknown,
  path: string,
  allowed: readonly T[],
): T {
  if (!allowed.includes(value as T))
    throw Error(`${path} must be ${allowed.join(" or ")}`);
  return value as T;
}
function number(value: unknown, path: string, min: number, max: number) {
  if (typeof value !== "number" || value < min || value > max)
    throw Error(`${path} must be a number between ${min} and ${max}`);
  return value;
}
function string(value: unknown, path: string, max = 20480) {
  if (typeof value !== "string" || encoder.encode(value).length > max)
    throw Error(`${path} must be a string of at most ${max} bytes`);
  return value;
}
function slideColor(value: unknown, path: string) {
  if (value === undefined) return;
  if (
    typeof value !== "string" ||
    !/^(?:text|muted|accent|background|surface|#(?:[\da-fA-F]{3,4}|[\da-fA-F]{6}|[\da-fA-F]{8}))$/.test(
      value,
    )
  )
    throw Error(`${path} must be a theme color or #hex`);
  return value;
}
function items<T>(
  value: unknown,
  path: string,
  min: number,
  max: number,
  parse: (item: unknown, path: string) => T & { id: string },
) {
  if (!Array.isArray(value) || value.length < min || value.length > max)
    throw Error(`${path} must be an array with ${min} to ${max} items`);
  const ids = new Set<string>();
  return value.map((item: unknown, index) => {
    const at = `${path}[${index}]`;
    const parsed = parse(item, at);
    if (!parsed.id.trim() || ids.has(parsed.id))
      throw Error(`${at}.id must be nonempty and unique in ${path}`);
    ids.add(parsed.id);
    return parsed;
  });
}
function element(
  value: unknown,
  path: string,
  hasLayout: boolean,
  files?: ReadonlySet<string>,
) {
  const type = choice(
    (value as { type?: unknown } | null)?.type,
    `${path}.type`,
    ["text", "image", "shape"],
  );
  const extra = {
    text: ["text", "style"],
    image: ["src", "fit"],
    shape: ["shape", "fill", "stroke"],
  };
  const e = fields(value, path, [
    "id",
    "type",
    "x",
    "y",
    "w",
    "h",
    "r",
    ...extra[type],
  ]);
  const dimension = (key: string, min: number, max: number) =>
    hasLayout && e[key] === undefined
      ? undefined
      : number(e[key], `${path}.${key}`, min, max);
  const base = {
    id: string(e.id, `${path}.id`, 128),
    x: dimension("x", 0, WIDTH),
    y: dimension("y", 0, HEIGHT),
    w: dimension("w", 1, WIDTH),
    h: dimension("h", 1, HEIGHT),
    r: e.r === undefined ? 0 : number(e.r, `${path}.r`, -360, 360),
  };
  if (type === "image") {
    const src = string(e.src, `${path}.src`, 1024);
    if (
      /[\\:%?#\p{Cc}]/u.test(src) ||
      src
        .split("/")
        .some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            part.toLowerCase() === ".git",
        ) ||
      !/\.(png|jpe?g|webp|gif|avif|svg|bmp)$/i.test(src) ||
      (files && !files.has(src))
    )
      throw Error(
        `${path}.src must be a relative path to an image committed in this Artifact`,
      );
    return {
      ...base,
      type,
      src,
      fit:
        e.fit === undefined
          ? "contain"
          : choice(e.fit, `${path}.fit`, ["contain", "cover"]),
    } as const;
  }
  if (type === "shape")
    return {
      ...base,
      type,
      shape: choice(e.shape, `${path}.shape`, [
        "rect",
        "ellipse",
        "line",
        "arrow",
      ]),
      fill: slideColor(e.fill, `${path}.fill`),
      stroke: slideColor(e.stroke, `${path}.stroke`),
    } as const;
  const text = string(e.text, `${path}.text`);
  if (files && !withinSlideTableBudget(text))
    throw Error(
      `${path}.text exceeds the ${TABLE_CELLS}-cell Markdown table budget; split the table into smaller text elements`,
    );
  const style =
    e.style === undefined
      ? {}
      : fields(e.style, `${path}.style`, ["size", "align", "color"]);
  return {
    ...base,
    type,
    text,
    style: {
      size:
        style.size === undefined
          ? 32
          : number(style.size, `${path}.style.size`, 1, 720),
      align:
        style.align === undefined
          ? "left"
          : choice(style.align, `${path}.style.align`, [
              "left",
              "center",
              "right",
            ]),
      color: slideColor(style.color, `${path}.style.color`),
    },
  } as const;
}
export function parseDeck(source: string, files?: ReadonlySet<string>) {
  if (encoder.encode(source).length > DECK_BYTES)
    throw Error("slides.json must be at most 2 MiB");
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw Error("slides.json must be valid JSON");
  }
  const deck = fields(value, SLIDES_ENTRY, ["format", "theme", "slides"]);
  const parsed = {
    format: choice(deck.format, "format", ["recurse-slides/1"]),
    theme: themeName(deck.theme),
    slides: items(deck.slides, "slides", 1, 200, (item, path) => {
      const s = fields(item, path, ["id", "layout", "notes", "elements"]);
      const layout =
        s.layout === undefined
          ? undefined
          : choice(s.layout, `${path}.layout`, layouts);
      return {
        id: string(s.id, `${path}.id`, 128),
        layout,
        notes:
          s.notes === undefined ? undefined : string(s.notes, `${path}.notes`),
        elements: items(s.elements, `${path}.elements`, 0, 100, (e, at) =>
          element(e, at, !!layout, files),
        ),
      };
    }),
  };
  if (files) uniqueElementIds(parsed.slides);
  return parsed;
}
export const newSlideId = () =>
  crypto.getRandomValues(new Uint32Array(3)).join("-");
export function uniqueElementIds(
  slides: { elements: { id: string }[] }[],
  repair = false,
) {
  let changed = false;
  const seen = new Map<string, number>();
  for (const [index, slide] of slides.entries()) {
    for (const item of slide.elements) {
      const first = seen.get(item.id);
      if (first !== undefined) {
        if (!repair)
          throw Error(
            `Element ID ${JSON.stringify(item.id)} is repeated on slides ${first} and ${index + 1}. Give every element in the deck a unique ID.`,
          );
        item.id = newSlideId();
        changed = true;
      }
      seen.set(item.id, index + 1);
    }
  }
  return changed;
}
type Deck = ReturnType<typeof parseDeck>;
export type Slide = Deck["slides"][number];

export interface SlideProblem {
  slide: number;
  elements: string[];
  message: string;
}
export interface SlideCheckPage {
  drawSheet(
    slides: { number: number; slide: Slide }[],
    colors: SlideColors,
  ): Promise<SlideProblem[]>;
}

// Git needs one unchanged line between adjacent edits.
export function serializeDeck(deck: Deck) {
  const slides = deck.slides.map(({ elements, ...fields }) => {
    const header = JSON.stringify(fields).slice(0, -1);
    const rows = elements.map((item) =>
      JSON.stringify(item, (key, value) => {
        if (key === "r" && value === 0) return undefined;
        if (value && typeof value === "object")
          return Object.fromEntries(
            Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
          );
        return value;
      }),
    );
    return header + ',"elements":\n[\n' + rows.join("\n,\n") + "\n]\n}";
  });
  const source = `{
  "format": ${JSON.stringify(deck.format)},
  "theme": ${JSON.stringify(deck.theme)},
  "slides": [
${slides.join("\n,\n")}
  ]
}
`;
  const seen = new Set<string>();
  for (const line of source.split("\n")) {
    if (!/[^\s[\]{},]/.test(line)) continue;
    if (seen.has(line))
      throw Error("Repeated slide content line; check slide and element IDs");
    seen.add(line);
  }
  return source;
}
