#!/usr/bin/env bun
/**
 * Quick pre-check: in-process source checks (--sources), Prettier, lint and type
 * checks all run as concurrent child processes. bun tests/checks/static.ts
 */
import { readFileSync } from "node:fs";
import type ts from "typescript";
import { checkFiles as agentLinkReads } from "./agent_link_read_check.ts";
import { checkFiles as artifactGit } from "./artifact_git_check.ts";
import { checkFiles as browserApiPaths } from "./browser_api_paths_check.ts";
import { generateTheme, themePalettes } from "../../src/themes.ts";
import { checkFiles as colors } from "./color_check.ts";
import { checkFiles as customProperties } from "./css_var_check.ts";
import { checkFiles as keyframes } from "./keyframes_check.ts";
import { checkDeadExports } from "./dead_export_check.ts";
import { checkFiles as fonts } from "./font_check.ts";
import { checkImportGraph } from "./import_graph.ts";
import { checkFiles as lookbehinds } from "./lookbehind_check.ts";
import { checkFiles as motion } from "./motion_check.ts";
import { checkFiles as parentWrites } from "./parent_write_check.ts";
import { checkFiles as radii } from "./radius_check.ts";
import { checkFiles as resizeBoxes } from "./resize_box_check.ts";
import { checkFiles as routeHandlers } from "./route_check.ts";
import { checkFiles as shadows } from "./shadow_check.ts";
import { checkFiles as sharedBoundary } from "./shared_boundary_check.ts";
import { checkFiles as shellCompletions } from "./shell_completion_check.ts";
import { checkFiles as safetyOffReads } from "./safety_off_check.ts";
import { checkFiles as selectionWrites } from "./selection_write_check.ts";
import { checkFiles as silentCatches } from "./silent_catch_check.ts";
import { sourceSizes } from "./size_check.ts";
import { checkFiles as spacing } from "./space_check.ts";
import { checkFiles as storeRotations } from "./store_rotation_check.ts";
import { checkFiles as homedirCalls } from "./homedir_check.ts";
import { checkFiles as tempRootChildren } from "./temp_root_child_check.ts";
import { StyleFile } from "./style_file.ts";
import { checkFiles as toolNames } from "./tool_name_check.ts";
import { checkFiles as svg } from "./svg_check.ts";
import { checkFiles as layers } from "./z_check.ts";
import { checkFiles as frontendBuilds } from "./frontend_build_check.ts";
import { repoFiles } from "./repo_files.ts";
import { heavySlot } from "../dev/heavy_slot.ts";

/** Served with web/dock/style.css as /static/dockview.css. */
const DOCKVIEW_CSS = "node_modules/dockview/dist/styles/dockview.css";
/** TypeScript's native compiler, which ships newer lib types than tsc. */
const TSGO = "./node_modules/.bin/tsgo";
/** Per checkout, so uncached Prettier runs, which delete the shared default cache, keep it. */
const GIT_DIR = (await Bun.$`git rev-parse --absolute-git-dir`.text()).trim();
const prettier = (script: string, cache: string) => [
  "bun",
  "run",
  script,
  "--cache",
  "--cache-location",
  `${GIT_DIR}/${cache}`,
];
const SCRIPTS: Array<[string, string[]]> = [
  ["core boundary", ["bun", "tests/checks/core_boundary_check.ts"]],
  ["web Prettier", prettier("format:check", "prettier-web-cache.json")],
  [
    "server Prettier",
    prettier("format:backend:check", "prettier-server-cache.json"),
  ],
  [
    "server-thread Oxlint",
    [
      "bun",
      "--bun",
      "./node_modules/.bin/oxlint",
      "-c",
      ".oxlintrc.blocking.jsonc",
      "--disable-nested-config",
      "--report-unused-disable-directives-severity",
      "error",
      "src",
    ],
  ],
  ["correctness Oxlint", ["bun", "run", "lint"]],
  ["docs", ["bun", "tests/checks/docs_check.ts"]],
  ["browser imports", ["bun", "tests/checks/browser_import_check.ts"]],
  ["standalone imports", ["bun", "tests/checks/standalone_import_check.ts"]],
  ["theme hooks", ["bun", "tests/checks/theme_hooks_check.ts"]],
  ["user sends", ["bun", "tests/checks/user_send_check.ts"]],
  ["model steps", ["bun", "tests/checks/model_steps.ts"]],
  ["prompt budget", ["bun", "tests/checks/prompt_budget.ts"]],
  ["reminders", ["bun", "tests/checks/reminder_check.ts"]],
  ["Pi versions", ["bun", "tests/checks/pi_version_check.ts"]],
  [
    "comments",
    ["bun", "tests/checks/comment_check.ts", "--summary", "--strict"],
  ],
  [
    "test policy",
    ["bun", "tests/checks/test_check.ts", "--strict", "--summary"],
  ],
  ["web types", ["bun", TSGO, "--project", "tsconfig.json"]],
  ["server types", ["bun", TSGO, "--project", "tsconfig.backend.json"]],
  [
    "browser test types",
    ["bun", TSGO, "--project", "tsconfig.browser-tests.json"],
  ],
];

/** Patterns banned in tracked TypeScript outside the files that own them. */
const BANS: Array<{
  specs: string[];
  pattern: RegExp;
  owners: string[];
  reason: string;
}> = [
  {
    specs: ["tests/mobile_browser"],
    pattern: /\bmarkRunning\b/,
    owners: [],
    reason:
      "use real held turns for running conversations, not partial running-state route rewrites",
  },
  {
    specs: [
      "web",
      "src/extensions/plugins/*/web/*",
      "src/extensions/plugins/artifacts/protocol/key_relay.ts",
    ],
    pattern:
      /\bisContentEditable\b|\bclosest\(\s*["'][^"']*(?:\binput\b|\btextarea\b|\[contenteditable)/,
    owners: ["web/conversation/thread.ts", "web/dock/host.ts"],
    reason:
      "use isTextEditorTarget from src/shared/keyboard_target.ts for keyboard ownership; thread touch dismissal and dock click focus are not hotkey filters",
  },
  {
    specs: ["src"],
    pattern: /\bauth_method\b/,
    owners: ["src/web/request_auth.ts", "src/web/request/auth-method.ts"],
    reason:
      "read how a request authenticated with authMethod() from src/web/request or isOwner() from src/web/request_auth.ts",
  },
  {
    specs: ["web"],
    pattern:
      /\bscrollEl\s+as\b|["'`]#scroll["'`]|getElementById\(["']scroll["']\)/,
    owners: [
      "web/thread-scroll/scroll-ledger.ts",
      "web/dom.ts",
      "web/dock/desktop.ts",
    ],
    reason:
      "use the read-only scrollEl from web/dom.ts; only web/thread-scroll/scroll-ledger.ts moves the thread, so its holds can tell app scrolls from the reader's",
  },
  {
    specs: ["src"],
    pattern: /text\/event-stream/,
    owners: [
      "src/web/conversation_events.ts",
      "src/backends/remote_client.ts",
      "src/http_transport.ts",
    ],
    reason:
      "stream events through src/web/conversation_events.ts, whose responses close their connection so a viewer who left stops counting at once",
  },
  {
    specs: [
      "web/conversation",
      "web/thread-render",
      "web/row-thread-state",
      "web/thread-scroll",
      "web/polling",
    ],
    pattern: /\.scrollIntoView\(/,
    owners: [],
    reason:
      "scroll thread rows with jumpThreadScroll from web/thread-scroll/index.ts",
  },
  {
    specs: ["src", "web"],
    pattern: /\brunSidebarScript\(/,
    owners: [
      "src/shared/sidebar_script/engine/sandbox.ts",
      "web/sidebar-worker.ts",
      "src/sidebar_dry_run.worker.ts",
    ],
    reason:
      "run sidebar scripts through a worker whose caller uses runRetryingTimeout from src/shared/sidebar_script/index.ts, so a timeout on a busy host runs once more",
  },
];

/**
 * Web style policy over tracked web UI files; four checks also read src/.
 * Custom properties also see the vendored dock stylesheet and theme tokens.
 */
function styles(): string[] {
  const files = repoFiles("web/index.html", "web", "src")
    .filter((file) => /\.(?:css|html|ts)$/.test(file))
    .filter((file) => !/^web\/(?:dist|vendor)\//.test(file))
    .filter((file) => file !== "src/themes.ts")
    .map((file) => new StyleFile(file, readFileSync(file, "utf8")));
  const web = files.filter(
    ({ file }) =>
      file.startsWith("web/") ||
      /^src\/extensions\/plugins\/[^/]+\/(?:web\/|style\.css$)/.test(file),
  );
  return [
    ...colors(files),
    ...radii(files),
    ...shadows(files),
    ...fonts(files),
    ...svg(web),
    ...layers(web),
    ...motion(web),
    ...keyframes(web),
    ...spacing(web),
    ...resizeBoxes(web),
    ...customProperties(
      [
        ...web,
        { file: DOCKVIEW_CSS, text: readFileSync(DOCKVIEW_CSS, "utf8") },
      ],
      themePalettes.flatMap((palette) =>
        Object.keys(generateTheme(palette))
          .filter((key) => key !== "color-scheme")
          .map((key) => `--${key}`),
      ),
    ),
  ];
}

/** One error per banned line, naming the file and line. */
function bans(): string[] {
  return BANS.flatMap(({ specs, pattern, owners, reason }) =>
    repoFiles(...specs)
      .filter((file) => /\.[cm]?tsx?$/.test(file) && !owners.includes(file))
      .flatMap((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .flatMap((line, index) =>
            pattern.test(line) ? [`${file}:${index + 1}: ${reason}`] : [],
          ),
      ),
  );
}

const failed: string[] = [];
const timed = (
  name: string,
  started: number,
  ok: boolean,
  ended = performance.now(),
) => {
  console.log(
    `static check: ${name} ${ok ? "passed" : "FAILED"} (${Math.round(ended - started)} ms)`,
  );
  if (!ok) failed.push(name);
};

async function sourceChecks() {
  let started = performance.now();
  const sizes = sourceSizes();
  for (const error of sizes.errors) console.error(`ERROR: ${error}`);
  timed("source sizes", started, !sizes.errors.length);

  started = performance.now();
  const styleErrors = styles();
  for (const error of styleErrors) console.error(`ERROR: ${error}`);
  timed("web style", started, !styleErrors.length);

  started = performance.now();
  const sources = repoFiles("src")
    .filter((file) => file.endsWith(".ts"))
    .map((file) => ({ file, text: readFileSync(file, "utf8") }));
  const scripts = repoFiles("src", "web")
    .filter((file) => /\.[cm]?tsx?$/.test(file))
    .filter((file) => !/^web\/(?:dist|vendor)\//.test(file))
    .map((file) => ({ file, text: readFileSync(file, "utf8") }));
  const banned = bans().concat(
    routeHandlers(sources),
    parentWrites(sources),
    artifactGit(sources),
    shellCompletions(sources),
    toolNames(sources),
    frontendBuilds(
      repoFiles("package.json", "scripts", "src", "tools")
        .filter((file) => /\.(?:[cm]?ts|sh|json)$/.test(file))
        .filter((file) => file === "package.json" || !file.endsWith(".json"))
        .map((file) => ({ file, text: readFileSync(file, "utf8") })),
    ),
    silentCatches(sources),
    tempRootChildren(sources),
    homedirCalls(sources),
    safetyOffReads(sources),
    sharedBoundary(
      repoFiles("src", "web", "tools", "scripts")
        .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
        .filter((file) => !/^web\/(?:dist|vendor)\//.test(file))
        .map((file) => ({ file, text: readFileSync(file, "utf8") })),
    ),
    lookbehinds(scripts),
    agentLinkReads(scripts),
    selectionWrites(scripts),
    browserApiPaths(scripts.filter(({ file }) => file.startsWith("web/"))),
  );
  for (const error of banned) console.error(`ERROR: ${error}`);
  timed("source bans", started, !banned.length);

  const graphSources = new Map<string, ts.SourceFile>();
  started = performance.now();
  timed("import graph", started, await checkImportGraph([], graphSources));
  started = performance.now();
  timed("dead exports", started, await checkDeadExports(graphSources));

  started = performance.now();
  const rotations = storeRotations(sources);
  for (const error of rotations) console.error(`ERROR: ${error}`);
  timed("store rotations", started, !rotations.length);
}

async function runAll() {
  await heavySlot("bun tests/checks/static.ts");
  const children: Array<[string, string[]]> = [
    ["source checks", ["bun", import.meta.path, "--sources"]],
    ...SCRIPTS,
  ];
  const running = children.map(([name, command]) => {
    const started = performance.now();
    const run = Bun.spawn(command, {
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const result = Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited.then((code) => [code, performance.now()] as const),
    ]);
    return { name, started, result };
  });
  for (const { name, started, result } of running) {
    const [stdout, stderr, [code, ended]] = await result;
    if (stdout) console.log(stdout.replace(/\n$/, ""));
    if (stderr) console.error(stderr.replace(/\n$/, ""));
    timed(name, started, code === 0, ended);
  }
}

const sourcesOnly = process.argv[2] === "--sources";
await (sourcesOnly ? sourceChecks() : runAll());
if (failed.length) {
  if (!sourcesOnly)
    for (const warning of sourceSizes().warnings)
      console.warn(`WARNING: ${warning}`);
  console.error(`static check: FAILED ${failed.join(", ")}`);
  process.exitCode = 1;
}
