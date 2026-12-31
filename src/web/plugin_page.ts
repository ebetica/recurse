// All web.ts files, named in the head for the owner or a guest,
// and a page built with the owner’s files (extensions/plugins/own/page.ts). A script
// before both notes in a cookie, every second, that the page still opens. If it
// breaks, this browser skips installed plugins until one of them changes.
import {
  installedKey,
  pageScript,
  type PagePlugin,
} from "../shared/plugin_api";
import type { OwnPlugins } from "../extensions/plugins/own";
import { guestOf } from "./request";
import type { Exchange } from "./router";

export type PagePlugins = Pick<
  OwnPlugins,
  "forPages" | "changedPage" | "pageFile" | "refreshPages"
>;

/** The page `ex` gets instead of Recurse's own, if any. */
export async function changedPageFor(ex: Exchange, plugins?: PagePlugins) {
  if (!plugins || guestOf(ex)) return null;
  const off = `recurse_plugins=${installedKey(plugins.forPages())}.off`;
  return ex.request.headers.get("cookie")?.includes(off)
    ? null
    : plugins.changedPage();
}

/** The owner's shell, with `page` for its version and scripts if there is one. */
export function withPlugins(
  shell: string,
  plugins: PagePlugin[],
  page: string | null,
  guest = false,
): string {
  const preloads = plugins
    .map((p) => `<link rel="modulepreload" href="${pageScript(p)}">`)
    .join("");
  const id = guest ? "guest-plugins" : "plugins";
  const data = JSON.stringify(plugins).replaceAll("<", "\\u003c");
  const tags = plugins.length
    ? `${preloads}<script type="application/json" id="${id}">${data}</script>`
    : "";
  if (!plugins.some((plugin) => plugin.composerStart))
    shell = shell.replace(/<span id="composer-preview"[^]*?<\/span>/, "");
  const named = shell.replace("</head>", () => `${tags}</head>`);
  if (guest) return named;
  const builds = installedKey(plugins);
  const start = builds
    ? `recurseOpening.start("${builds}", ${page !== null});`
    : "";
  const changed = named.replace(
    "<head>",
    () => `<head><script>${OPENING}${start}</script>`,
  );
  if (page === null) return changed;
  const app = '/static/app.js?v=__VERSION__"></script>';
  return changed
    .replace('data-version="__VERSION__"', `data-version="${page}"`)
    .replace(/<link rel="modulepreload" href="\/static\/host-[^>]*>/u, "")
    .replace(app, `/plugins/_page/${page}/app.js"></script>`);
}

/** `start(builds)` before they run, `done()` once drawn; `off(builds)`: why not. */
const OPENING = `globalThis.recurseOpening = (() => {
  let timer = 0, key = "", changed = false;
  const read = (builds) =>
    document.cookie.split("recurse_plugins=" + builds + ".")[1]?.split(";")[0] ?? "";
  const note = (text) => {
    document.cookie = "recurse_plugins=" + key + "." + text + ";path=/;SameSite=Lax";
  };
  const off = (builds) => decodeURIComponent(/^off(.*)/.exec(read(builds))?.[1] ?? "");
  const tick = () => { if (timer && !off(key)) note(document.hidden ? "" : Date.now()); };
  const done = () => {
    if (!off(key)) note("");
    timer = clearInterval(timer);
  };
  const leave = () => {
    if (!changed) return;
    document.write("<plaintext hidden>"); // Nothing after this script runs.
    location.reload();
  };
  const fail = (why) => {
    if (!timer) return;
    done();
    note("off" + encodeURIComponent(why.slice(0, 300)));
    if (off(key)) leave(); // Not if the browser refuses cookies.
  };
  document.addEventListener("visibilitychange", tick);
  addEventListener("error", ({ error }) => {
    if (key === changed && error?.stack?.includes("/plugins/_page/")) fail(String(error));
  });
  return { off, done, start(builds, page) {
    if (timer && key === builds) return; // Its own note may be old by now.
    clearInterval(timer);
    key = builds;
    changed ||= page && builds;
    if (off(key)) return leave();
    timer = setInterval(tick, 1000);
    if (Date.now() - Number(read(key) || NaN) > 5000)
      return fail("The page stopped responding while it was loading your plugins");
    tick();
  } };
})();`;
