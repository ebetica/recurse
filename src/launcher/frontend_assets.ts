// The one frontend build (package.json and supervisor staging) and assets.
// Always-loaded styles join app.css in cascade order, shared primitives last.
// `--bundle` builds in place and prunes stale hashed chunks; a `--watch`
// (`bun run dev`) session writes no output list, so the next build prunes them.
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
import { basename, join } from "node:path";
import { HASHED_CHUNK } from "./hashed_chunk";

export const APP_CSS_SOURCES = [
  "web/sidebar/style.css",
  "web/conversation/style.css",
  "web/thread-render/style.css",
  "web/composer/style.css",
  "web/prompt/style.css",
  "web/context/style.css",
  "web/artifacts/style.css",
  "web/markdown-editor/style.css",
  "web/slides/style.css",
  "web/theme.css",
  "web/panes/powerbar.css",
  "web/app.css",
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
  for (const [source, publicName] of [
    ["diff/style.css", "diff.css"],
    ["files/style.css", "files.css"],
    ["panes/powerbar.css", "pane-powerbar.css"],
  ] as const)
    await copyWritable(join(webDir, source), join(outputDir, publicName));
  await writeFile(
    join(outputDir, "app.css"),
    (
      await Promise.all(
        APP_CSS_SOURCES.map((file) => readFile(join(codeDir, file), "utf8")),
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
 * load their lazy chunks. Deletes only top-level `name-hash.js` files. */
export async function bundleFrontend(
  codeDir: string,
  outDir: string,
  entrypoints: readonly string[] = APP_ENTRYPOINTS,
  sourceMaps = false,
): Promise<void> {
  const result = await Bun.build({
    entrypoints: entrypoints.map((path) => join(codeDir, path)),
    root: join(codeDir, "web"),
    outdir: outDir,
    splitting: true,
    naming: { chunk: "[name]-[hash].[ext]" },
    target: "browser",
    minify: true,
    ...(sourceMaps && { sourcemap: "linked" as const }),
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!result.success) throw new AggregateError(result.logs, "bundle failed");
  const current = result.outputs
    .map((output) => basename(output.path))
    .filter((name) => HASHED_CHUNK.test(name));
  const manifest = join(outDir, BUILD_OUTPUTS);
  const previous: string[] = await readFile(manifest, "utf8").then(
    (text) => JSON.parse(text)[0] ?? [],
    () => [],
  );
  await writeFile(manifest, JSON.stringify([current, previous]));
  const keep = new Set([...current, ...previous]);
  for (const name of await readdir(outDir))
    if (HASHED_CHUNK.test(name) && !keep.has(name))
      for (const file of [name, `${name}.map`])
        await unlink(join(outDir, file)).catch(() => {});
}

/** `bun run dev`: copy assets, then rebuild unminified with inline source
 * maps on every change until stopped; a stop signal also stops the watcher. */
async function watchFrontend(codeDir: string, outDir: string) {
  await copyFrontendAssets(codeDir, outDir);
  const watcher = Bun.spawn(
    [
      process.execPath,
      "build",
      ...APP_ENTRYPOINTS,
      "--splitting",
      "--outdir",
      outDir,
      "--target=browser",
      "--sourcemap=inline",
      "--watch",
    ],
    { cwd: codeDir, stdio: ["inherit", "inherit", "inherit"] },
  );
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => watcher.kill(signal));
  return watcher.exited;
}

if (import.meta.main) {
  const out = process.argv.indexOf("--out");
  const dist =
    out > 0 ? process.argv[out + 1]! : join(process.cwd(), "web", "dist");
  if (process.argv.includes("--watch"))
    process.exit(await watchFrontend(process.cwd(), dist));
  if (process.argv.includes("--bundle"))
    await bundleFrontend(
      process.cwd(),
      dist,
      APP_ENTRYPOINTS,
      // Linked .map files, which coverage recording reads.
      process.argv.includes("--source-maps"),
    );
  await copyFrontendAssets(process.cwd(), dist);
}
