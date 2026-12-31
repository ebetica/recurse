// Plugin browser entry points need JavaScript and the page's copy of Lit.
import { lstat, mkdir, readlink, rename, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BunPlugin } from "bun";
import type * as PageData from "./shared/page_plugin_data";

const ROOT = resolve(import.meta.dir, "..");

/** Only names, not server schemas, belong in the page. */
export const pageData: BunPlugin = {
  name: "page-data",
  setup(build) {
    if (!build.config.minify) return;
    const macro = JSON.stringify(
      join(import.meta.dir, "./shared/page_plugin_data.ts"),
    );
    const load = (name: keyof typeof PageData, expression: string) => ({
      contents: `import {${name}} from ${macro} with {type:"macro"}; export ${expression};`,
      loader: "js" as const,
    });
    build.onLoad({ filter: /\/src\/shared\/plugin_routes\.ts$/ }, () =>
      load("routes", "const pluginRoutes = routes()"),
    );
    if (!process.argv.includes("--page"))
      build.onLoad(
        { filter: /\/src\/extensions\/plugins\/[^/]+\/methods\.ts$/ },
        ({ path }) =>
          load("methods", `default methods(${JSON.stringify(path)})`),
      );
  },
};
export const pluginPackages =
  /^(?:recurse\/[a-z0-9-]+|(?:lit|interactjs|katex|dompurify|typebox|playwright|@ff-labs\/pi-fff|@earendil-works\/(?:pi-[a-z-]+|chord))(?:\/.*)?)$/;
const SHARED =
  /^(@earendil-works\/(pi-[a-z-]+|chord)|@ff-labs\/pi-fff|typebox|playwright|recurse\/(files|utils|json-lines|theme|markdown|[a-z0-9-]+-server|requests))(\/.*)?$/;

/** Saved builds keep bare imports. Workers and the server follow the same links after a move. */
export async function linkPackages(builds: string) {
  const dir = join(builds, "node_modules");
  await mkdir(dir, { recursive: true });
  if (!(await lstat(dir)).isDirectory())
    throw new Error(`Not a folder: ${dir}`);
  const names = [
    "recurse",
    "@earendil-works",
    "@ff-labs",
    "typebox",
    "playwright",
  ];
  const links = await Promise.allSettled(
    names.map(async (name) => {
      const path = join(dir, name);
      const target =
        name === "recurse" ? ROOT : join(ROOT, "node_modules", name);
      const current = await readlink(path).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        },
      );
      if (current === target) return;
      const temp = `${path}-${crypto.randomUUID()}`;
      await symlink(target, temp);
      await rename(temp, path);
    }),
  );
  for (const link of links) if (link.status === "rejected") throw link.reason;
}
export const SHIPPED_PAGES = join(ROOT, "web/dist/plugins");
const PAGE =
  /^recurse\/(comments|document-view|ui|api)$|^lit(-html)?$|(^|\/)lit-html\.js$|^lit\/directives\/(repeat|ref|guard|unsafe-html)\.js$/;

const WEB_ENTRY = /\/web\.ts$/;

export function bundle(
  entry: string,
  page: boolean,
  {
    out,
    contracts,
    missingContracts,
  }: {
    out?: string;
    contracts?: Set<string>;
    missingContracts?: Set<string>;
  } = {},
) {
  return Bun.build({
    entrypoints: [entry],
    outdir: out,
    target: page ? "browser" : "bun",
    ...(page && {
      minify: true,
      splitting: true,
      naming: { chunk: "part-[hash].js" },
      define: { "process.env.NODE_ENV": '"production"' },
    }),
    plugins: [
      ...(page ? [pageData] : []),
      {
        name: "recurse",
        setup(build) {
          if (page)
            build.onLoad({ filter: WEB_ENTRY }, async ({ path }) => {
              if (path !== entry) return;
              const css = Bun.file(join(entry, "../style.css"));
              if (!(await css.exists())) return;
              return {
                contents:
                  (await Bun.file(path).text()) +
                  "\nexport const recurseStyle=" +
                  JSON.stringify(await css.text()),
                loader: "ts",
              };
            });
          if (contracts)
            build.onLoad({ filter: /\/contract\.ts$/ }, ({ path }) => {
              contracts.add(path);
              return undefined;
            });
          if (!page)
            build.onResolve({ filter: SHARED }, ({ path }) => ({
              path,
              external: true,
            }));
          if (page)
            build.onResolve({ filter: PAGE }, ({ path }) => ({
              path,
              namespace: "page",
            }));
          build.onResolve({ filter: pluginPackages }, async ({ path }) => {
            try {
              return { path: await Bun.resolve(path, ROOT) };
            } catch (error) {
              if (
                !missingContracts ||
                !path.startsWith("recurse/") ||
                (error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND"
              )
                throw error;
              const { exports } = await Bun.file(
                join(ROOT, "package.json"),
              ).json();
              if (Object.hasOwn(exports, path.replace("recurse/", "./")))
                throw error;
              // Let Bun finish checking the page before discarding its output.
              missingContracts.add(path);
              return { path, external: true };
            }
          });
          if (!page) return;
          build.onLoad({ filter: /.*/, namespace: "page" }, ({ path }) => ({
            contents:
              path.startsWith("recurse/") || path.startsWith("lit/")
                ? `module.exports = globalThis[${JSON.stringify(path)}];`
                : "module.exports = globalThis.recurseLit;",
            loader: "js",
          }));
        },
      },
    ],
  });
}
