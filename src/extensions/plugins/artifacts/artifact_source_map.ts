// The source map of an App's current version, saved beside the Artifact so an
// error raised in the Artifacts pane can name its source line. The publisher
// finds where the bundle starts, so the server never scans the page.
import {
  appSourceMap,
  locate,
  type AppSourceMap,
} from "./artifacts/page/index";
import {
  readSideFile,
  writeSideFile,
  type ArtifactContext,
} from "./artifacts/store";

const FILE = {
  name: "recurse-source-map.json",
  max: 2 * 1024 * 1024,
  tooLarge: "the App's source map is too large",
  label: "the App's source map",
};
type Saved = { version: string; map: AppSourceMap | null };

/** Save a version's source map, replacing the last version's. */
export async function saveSourceMap(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  version: string,
  page: { html: Buffer; sourceMap: string | null },
): Promise<void> {
  const map = appSourceMap(page.html.toString(), page.sourceMap);
  const saved: Saved = { version, map };
  await writeSideFile(
    ctx,
    owner,
    id,
    FILE,
    new TextEncoder().encode(JSON.stringify(saved)),
  );
}

/** Where each stack of built page positions came from: its source line if known. */
export async function errorPlaces(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  version: string,
  stacks: readonly (readonly [number, number][])[],
): Promise<(string | undefined)[]> {
  let map: AppSourceMap | null = null;
  if (stacks.some((stack) => stack.length))
    try {
      const bytes = await readSideFile(ctx, owner, id, FILE);
      const saved: Saved | null =
        bytes && JSON.parse(new TextDecoder().decode(bytes));
      if (saved?.version === version) map = saved.map;
    } catch {
      // A missing or damaged map leaves the built page's line.
    }
  return locate(map, stacks).map(
    (place, index) =>
      place ?? (stacks[index]![0] && `built page line ${stacks[index]![0][0]}`),
  );
}
