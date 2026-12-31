// The one frontend build (package.json and supervisor staging) and assets.
// Always-loaded styles join app.css in cascade order, shared primitives last.
// `--bundle` builds in place and prunes stale hashed chunks. `--watch` rebuilds on edits.
// `--page`: only app.ts, for plugins' files.
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  readdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { watch } from "node:fs";
import { bundle, pageData } from "../plugin_bundle";
import { basename, join, relative } from "node:path";
import { HASHED_CHUNK } from "./hashed_chunk";

export const APP_CSS_SOURCES = [
  "web/sidebar/style.css",
  "web/conversation/style.css",
  "web/thread-render/style.css",
  "web/composer/style.css",
  "web/prompt/style.css",
  "web/context/style.css",
  "web/markdown-editor/style.css",
  "web/theme.css",
  "web/panes/powerbar.css",
  "web/app.css",
] as const;

export const PREVIEW_CSS_SOURCES = [
  "web/files/style.css",
  "web/diff/style.css",
  "web/source-preview.css",
] as const;

/** Copy `from` as a fresh, writable file: a read-only install store (mode
 * 0444) must not make the next in-place build fail to overwrite it. */
async function copyWritable(from: string, to: string): Promise<void> {
  await rm(to, { force: true });
  await copyFile(from, to);
  await chmod(to, 0o644);
}

/** Copy browser assets under their public names and assemble the shell CSS. */
export async function copyFrontendAssets(
  codeDir: string,
  outputDir: string,
): Promise<void> {
  const webDir = join(codeDir, "web");
  await mkdir(outputDir, { recursive: true });
  await cp(join(webDir, "brand"), join(outputDir, "brand"), {
    recursive: true,
  });
  for (const name of await readdir(webDir))
    if (name.endsWith(".css"))
      await copyWritable(join(webDir, name), join(outputDir, name));
  await copyWritable(
    join(webDir, "code-editor/style.css"),
    join(outputDir, "code-editor.css"),
  );
  await copyWritable(
    join(webDir, "panes/powerbar.css"),
    join(outputDir, "pane-powerbar.css"),
  );
  for (const [name, sources] of [
    ["app.css", APP_CSS_SOURCES],
    ["previews.css", PREVIEW_CSS_SOURCES],
  ] as const)
    await writeFile(
      join(outputDir, name),
      (
        await Promise.all(
          sources.map((file) => readFile(join(codeDir, file), "utf8")),
        )
      ).join(""),
    );
  await writeFile(
    join(outputDir, "dockview.css"),
    (await readFile(
      join(
        codeDir,
        "node_modules",
        "dockview",
        "dist",
        "styles",
        "dockview.css",
      ),
      "utf8",
    )) + (await readFile(join(webDir, "dock/style.css"), "utf8")),
  );
  const katex = join(codeDir, "node_modules", "katex", "dist");
  await copyWritable(
    join(katex, "katex.min.css"),
    join(outputDir, "katex.css"),
  );
  await rm(join(outputDir, "fonts"), { recursive: true, force: true });
  await cp(join(katex, "fonts"), join(outputDir, "fonts"), { recursive: true });
  // Invariant: The drawing editor loads its stylesheet and every font from
  // here; a missing font would otherwise fall back to a CDN.
  const excalidraw = join(
    codeDir,
    "node_modules",
    "@excalidraw",
    "excalidraw",
    "dist",
    "prod",
  );
  await rm(join(outputDir, "excalidraw"), { recursive: true, force: true });
  await mkdir(join(outputDir, "excalidraw"));
  await writeFile(
    join(outputDir, "excalidraw", "index.css"),
    (await readFile(join(excalidraw, "index.css"), "utf8")) +
      "\n" +
      (await readFile(join(webDir, "image-preview/style.css"), "utf8")),
  );
  await cp(join(excalidraw, "fonts"), join(outputDir, "excalidraw", "fonts"), {
    recursive: true,
  });
  await copyWritable(
    join(codeDir, "node_modules", "quickjs-wasi", "quickjs.wasm"),
    join(outputDir, "quickjs.wasm"),
  );
  await copyWritable(
    join(codeDir, "node_modules", "notebookjs", "notebook.min.js"),
    join(outputDir, "notebook.js"),
  );
  const pdfjs = join(codeDir, "node_modules", "pdfjs-dist");
  await rm(join(outputDir, "pdfjs"), { recursive: true, force: true });
  await mkdir(join(outputDir, "pdfjs"));
  await copyWritable(
    join(pdfjs, "legacy", "build", "pdf.worker.min.mjs"),
    join(outputDir, "pdfjs", "pdf.worker.js"),
  );
  // Invariant: Publish PDF rendering data, never pdf.js's QuickJS engine; the
  // sidebar script worker loads quickjs-wasi's engine from quickjs.wasm.
  for (const name of ["cmaps", "standard_fonts", "iccs", "wasm"])
    await cp(join(pdfjs, name), join(outputDir, "pdfjs", name), {
      recursive: true,
      filter: (path) => !basename(path).startsWith("quickjs-"),
    });
}

export const APP_ENTRYPOINTS = [
  "web/app.ts",
  "web/sidebar-worker.ts",
  "web/document-preview.worker.ts",
] as const;

/** Lists the hashed chunks each build wrote, current build first. */
const BUILD_OUTPUTS = ".build-outputs.json";

/** Bundle into `outDir` in place, then delete hashed chunks that neither this
 * build nor the previous one wrote, so open tabs on the previous build still
 * load their lazy chunks. A staged build takes those from the live dist. */
export async function bundleFrontend(
  codeDir: string,
  outDir: string,
  entrypoints: readonly string[] = APP_ENTRYPOINTS,
  sourceMaps = false,
  watching = false,
): Promise<void> {
  const result = await Bun.build({
    entrypoints: entrypoints.map((path) => join(codeDir, path)),
    root: join(codeDir, "web"),
    outdir: outDir,
    splitting: true,
    plugins: [pageData],
    naming: { chunk: "[name]-[hash].[ext]" },
    target: "browser",
    minify: !watching,
    ...(watching
      ? { sourcemap: "inline" as const }
      : sourceMaps && { sourcemap: "linked" as const }),
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!result.success) throw new AggregateError(result.logs, "bundle failed");
  const current = result.outputs
    .map((output) => basename(output.path))
    .filter((name) => HASHED_CHUNK.test(name));
  if (entrypoints === APP_ENTRYPOINTS) {
    const root = join(codeDir, "src/extensions/plugins");
    const versions: Record<string, string | { error: string }> = {};
    for await (const file of new Bun.Glob("*/web.ts").scan(root)) {
      const name = file.split("/")[0]!;
      // A removed contract stops this plugin's page, not the application build.
      const missingContracts = new Set<string>();
      const { outputs } = await bundle(join(root, file), true, {
        missingContracts,
      });
      if (missingContracts.size) {
        const error = `Could not find ${[...missingContracts].join(", ")} for ${file}.`;
        console.warn(error);
        versions[name] = { error };
        continue;
      }
      const metadata = await Bun.file(join(root, name, "plugin.json")).text();
      const version = Bun.hash(outputs[0]!.hash + metadata).toString(36);
      versions[name] = version;
      const dir = join(outDir, "plugins", name);
      for (const output of outputs) {
        const path = join(dir, version, basename(output.path));
        await Bun.write(path, output);
        current.push(relative(outDir, path));
      }
      const manifest = join("plugins", name, version, "plugin.json");
      await Bun.write(join(outDir, manifest), metadata);
      current.push(manifest);
    }
    await Bun.write(
      join(outDir, "plugins/versions.json"),
      JSON.stringify(versions),
    );
  }
  const live = join(codeDir, "web/dist");
  const manifest = Bun.file(join(live, BUILD_OUTPUTS));
  const [previous = [], older = []]: string[][] = await manifest
    .json()
    .catch(() => []);
  for (const path of [...previous, ...older])
    if (!/^(?:[\w.-]+\.js|plugins\/[\w-]+\/\w+\/[\w.-]+)$/.test(path))
      throw Error("Invalid frontend build path");
  await writeFile(
    join(outDir, BUILD_OUTPUTS),
    JSON.stringify([current, previous]),
  );
  const keep = new Set(current);
  if (live !== outDir) {
    for (const file of previous)
      if (!keep.has(file) && (await Bun.file(join(live, file)).exists()))
        await Bun.write(join(outDir, file), Bun.file(join(live, file)));
  } else {
    for (const name of older)
      if (!keep.has(name) && !previous.includes(name))
        for (const file of [name, `${name}.map`])
          await unlink(join(outDir, file)).catch(() => {});
  }
}

/** `bun run dev`: copy assets, then rebuild unminified with inline source
 * maps on every change until stopped; a stop signal also stops the watcher. */
async function watchFrontend(codeDir: string, outDir: string) {
  let building = false;
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function changed() {
    dirty = true;
    if (building) return;
    clearTimeout(timer);
    timer = setTimeout(rebuild, 50);
  }
  async function rebuild() {
    building = true;
    dirty = false;
    try {
      await bundleFrontend(codeDir, outDir, APP_ENTRYPOINTS, false, true);
    } catch (error) {
      console.error(error);
    } finally {
      building = false;
      if (dirty) changed();
    }
  }
  for (const dir of ["web", "src/shared", "src/extensions/plugins"])
    watch(join(codeDir, dir), { recursive: true }, (_, file) => {
      if (
        file?.endsWith(".ts") ||
        file?.endsWith("style.css") ||
        file?.endsWith("plugin.json")
      )
        changed();
    });
  await rebuild();
}

if (import.meta.main) {
  const out = process.argv.indexOf("--out");
  const dist =
    out > 0 ? process.argv[out + 1]! : join(process.cwd(), "web", "dist");
  if (process.argv.includes("--page")) {
    await bundleFrontend(process.cwd(), dist, ["web/app.ts"]);
    process.exit(0);
  }
  if (process.argv.includes("--bundle"))
    await bundleFrontend(
      process.cwd(),
      dist,
      APP_ENTRYPOINTS,
      // Linked .map files, which coverage recording reads.
      process.argv.includes("--source-maps"),
    );
  await copyFrontendAssets(process.cwd(), dist);
  if (process.argv.includes("--watch"))
    await watchFrontend(process.cwd(), dist);
}
