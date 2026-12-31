// Names the source line of a position in a built App page. A server maps errors
// while it runs, so one pass over the mappings finds every position.
// `line` and `column` say where the bundle's script starts in the page.

const BASE64 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DIGITS = new Uint8Array(128);
for (let digit = 0; digit < 64; digit++)
  DIGITS[BASE64.charCodeAt(digit)] = digit;
const COMMA = 44;
const SEMICOLON = 59;

export interface AppSourceMap {
  line: number;
  column: number;
  sources: string[];
  mappings: string;
}

type Position = readonly [number, number];

/** The source "file:line:column" of each [0-based row, column] in the bundle. */
function sourcesAt(
  { sources, mappings }: AppSourceMap,
  positions: readonly Position[],
): (string | undefined)[] {
  const found = positions.map((): string | undefined => undefined);
  const order = positions
    .map(([row, column], index) => ({ row, column, index }))
    .filter(({ row, column }) => row >= 0 && column >= 0)
    .sort((a, b) => a.row - b.row || a.column - b.column);
  // The segment being read: [column, source, line, source column].
  const fields = [0, 0, 0, 0, 0];
  // The segment before it in this row; `source` is -1 when it maps to nothing.
  let source = -1;
  let sourceLine = 0;
  let sourceColumn = 0;
  let next = 0;
  let row = 0;
  let count = 0;
  let value = 0;
  let shift = 0;
  const settle = (before: number) => {
    for (; next < order.length; next++) {
      const target = order[next]!;
      if (target.row !== row || target.column >= before) return;
      if (source < 0) continue;
      const file = (sources[source] ?? "").replace(
        /^(?:\.\.\/)*(?:src\/)?/u,
        "",
      );
      found[target.index] = `${file}:${sourceLine + 1}:${sourceColumn + 1}`;
    }
  };
  for (let at = 0; at <= mappings.length && next < order.length; at++) {
    const code = at < mappings.length ? mappings.charCodeAt(at) : SEMICOLON;
    if (code !== COMMA && code !== SEMICOLON) {
      const digit = DIGITS[code]!;
      value += (digit & 31) << shift;
      shift += 5;
      if (digit & 32) continue;
      fields[count++]! += value & 1 ? -(value >>> 1) : value >>> 1;
      value = shift = 0;
      continue;
    }
    if (count) {
      if (order[next]!.row === row) settle(fields[0]!);
      source = count < 4 ? -1 : fields[1]!;
      sourceLine = fields[2]!;
      sourceColumn = fields[3]!;
      count = 0;
    }
    if (code === SEMICOLON) {
      settle(Infinity);
      source = -1;
      fields[0] = 0;
      row++;
    }
  }
  return found;
}

// Where the text of the script element containing `offset` begins, or -1. Scans
// element by element, skipping comments and script bodies, so markup quoted
// inside code is never taken for a tag.
function scriptStart(html: string, offset: number): number {
  let at = 0;
  for (;;) {
    const comment = html.indexOf("<!--", at);
    const open = html.indexOf("<script", at);
    if (open < 0 || open > offset) return -1;
    if (comment >= 0 && comment < open) {
      const end = html.indexOf("-->", comment + 4);
      if (end < 0) return -1;
      at = end + 3;
      continue;
    }
    const body = html.indexOf(">", open) + 1;
    const close = html.indexOf("</script", body);
    if (body <= 0 || close < 0) return -1;
    if (offset >= body && offset < close) return body;
    at = close;
  }
}

// Bun inlines the bundle into one module script that ends with the map's debug
// id; the map's positions are relative to that script's text.
export function appSourceMap(
  html: string,
  sourceMap: string | null,
): AppSourceMap | null {
  if (!sourceMap) return null;
  const { sources, mappings, debugId } = JSON.parse(sourceMap) as {
    sources: string[];
    mappings: string;
    debugId?: string;
  };
  const marker = debugId ? html.indexOf(`debugId=${debugId}`) : -1;
  const start = marker < 0 ? -1 : scriptStart(html, marker);
  if (start < 0) return null;
  const before = html.slice(0, start);
  return {
    line: before.split("\n").length,
    column: start - before.lastIndexOf("\n") - 1,
    sources,
    mappings,
  };
}

// For each stack of 1-based page [line, column] frames, the first frame in the
// agent's own code, else the first mapped one.
export function locate(
  map: AppSourceMap | null,
  stacks: readonly (readonly Position[])[],
): (string | undefined)[] {
  if (!map) return stacks.map(() => undefined);
  const mapped = sourcesAt(
    map,
    stacks
      .flat()
      .map(([line, column]) => [
        line - map.line,
        column - 1 - (line === map.line ? map.column : 0),
      ]),
  );
  return stacks.map((stack) => {
    const places = mapped.splice(0, stack.length).filter(Boolean);
    return (
      places.find((place) => !place!.startsWith("node_modules/")) ?? places[0]
    );
  });
}
