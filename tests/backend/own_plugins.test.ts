import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { until } from "./fixtures/durable_host/host";
import { linkDependencies } from "./linked_dependencies";
import { AGENT, pluginFiles, write } from "./fixtures/own_plugins";
const CHILD = resolve(import.meta.dir, "fixtures/own_plugins_child.ts");
const { roots, children } = pluginFiles();

function world() {
  const root = mkdtempSync(join(tmpdir(), "own-plugins-"));
  roots.push(root);
  const start = (action: string, name = "", entry = CHILD) => {
    const child = Bun.spawn([process.execPath, entry, root, action, name], {
      env: { ...process.env, GITHUB_TOKEN: "for GitHub only" },
      stdout: "pipe",
      stderr: "pipe",
      ipc() {},
    });
    children.push(child);
    return child;
  };
  const run = async (action: string, name?: string, entry?: string) => {
    const child = start(action, name, entry);
    const [out, errors] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const lines = out
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const said = lines.findLast(({ ready }) => ready);
    return { said, lines, errors, code: await child.exited };
  };
  return {
    root,
    start,
    run,
    plugin: (name: string) => join(root, "plugins", name),
  };
}

// Regression: #4504 saved plugins used the checkout they were built in after a move
test("a saved plugin uses the running checkout after a move", async () => {
  const { root, run, plugin } = world();
  const first = join(root, "checkout");
  const entry = "tests/backend/fixtures/own_plugins_child.ts";
  for (const file of ["src", "package.json", "web/theme.css", entry])
    cpSync(file, join(first, file), { recursive: true });
  linkDependencies(first);
  write(plugin("location"), {
    "server.ts": `${AGENT}
      import { CHECKOUT_ROOT } from "recurse/files";
      export default ({ log, wrap }) => { install({wrap}); log(CHECKOUT_ROOT); };`,
  });
  const built = await run("apply", "location", join(first, entry));
  expect(built.errors).toBe("");
  expect(built.lines).toContainEqual(expect.objectContaining({ text: first }));
  renameSync(first, join(root, "moved"));
  const loaded = await run("list");
  expect(loaded.lines).toContainEqual(
    expect.objectContaining({ text: resolve(".") }),
  );
  expect(loaded.said).toMatchObject({ on: { location: true }, errors: [] });
  const packages = join(root, "plugin_builds", "node_modules");
  const recurse = join(packages, "recurse");
  const before = lstatSync(recurse).ino;
  const blocked = join(packages, "@ff-labs");
  renameSync(blocked, join(root, "old-link"));
  mkdirSync(blocked);
  const again = await run("list");
  expect(again.said).toMatchObject({ on: { location: true }, errors: [] });
  expect(again.lines).toContainEqual(
    expect.objectContaining({ event: "plugin_packages_failed" }),
  );
  expect(lstatSync(recurse).ino).toBe(before);
});

function withoutStackFrames(stderr: string): string {
  return stderr
    .split("\n")
    .filter((line) => !/^\s+at .+:\d+:\d+\)?$/.test(line))
    .join("\n");
}

const stopped = "on an error it couldn't trace while this was on";

async function failuresTurnOffOnlyThatPlugin() {
  const { root, start, run, plugin } = world();
  const bare = {
    reject: await run("reject"),
    throw: await run("throw"),
    untraced: await run("untraced"),
  };
  expect(bare.throw.said).toEqual({
    ready: "throw",
    listeners: 0,
    on: {},
    errors: [],
  });
  expect(readdirSync(root)).toEqual([]);

  write(plugin("page"), { "web.ts": "export default () => {};" });
  expect((await run("apply", "page")).said).toMatchObject({ listeners: 0 });
  write(plugin("constructor"), { "server.ts": "export default () => {};" });
  write(join(root, "elsewhere", "linked"), {
    "server.ts": `export default ({ log, signal }) => {
      globalThis.again = () => new Promise((done) => setTimeout(() => {
        setTimeout(done);
        throw new Error("stray");
      }));
      let off = 0;
      const timer = setInterval(() => {
        if (signal.aborted && ++off === 15) {
          log("thrown 15");
          clearInterval(timer);
        }
        throw new Error("stray");
      }, 5);
    };`,
  });
  symlinkSync(join(root, "elsewhere", "linked"), plugin("linked"));
  write(plugin("unknown"), {
    "server.ts": `export default ({ wrap }) => wrap("sidebar.colour", (next) => next);`,
  });
  expect((await run("apply", "unknown")).said).toMatchObject({
    errors: [expect.stringContaining('has no part called "sidebar.colour"')],
  });
  expect((await run("apply", "constructor")).said).toMatchObject({
    on: { constructor: true, linked: false, unknown: false },
  });
  const unknown = [expect.stringContaining("sidebar.colour")];
  for (const [action, on, errors] of [
    ["reject", true, unknown],
    ["throw", true, unknown],
    ["untraced", true, [`Recurse stopped ${stopped}: no code named`]],
    [
      "untraced",
      false,
      [
        `Recurse stopped twice within an hour ${stopped}, so it is off: no code named`,
      ],
    ],
  ] as const) {
    const ended = await run(action);
    expect({
      errors: withoutStackFrames(ended.errors),
      code: ended.code,
    }).toEqual({
      errors: withoutStackFrames(bare[action].errors),
      code: 1,
    });
    expect((await run("list")).said).toMatchObject({
      on: { constructor: on },
      errors: [...errors, ...(errors === unknown ? [] : unknown)],
    });
  }
  const built = join(root, "plugin_builds", "constructor");
  await run("apply-and-die", "constructor");
  rmSync(built, { recursive: true });
  expect((await run("list")).said).toMatchObject({
    on: { constructor: true },
    errors: expect.arrayContaining([
      "Couldn't start: Its build is missing. Update it.",
    ]),
  });
  await run("apply", "constructor");

  const linked = start("wait", "linked");
  let out = "";
  for await (const chunk of linked.stdout) {
    const both = () => out.includes("thrown 15") && out.includes('"ready"');
    const before = both();
    out += new TextDecoder().decode(chunk);
    if (before || !both()) continue;
    write(join(root, "elsewhere", "linked"), {
      "server.ts": "export default () => {};",
    });
    linked.send("fixed");
  }
  expect(await linked.exited).toBe(0);
  const lines = out
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const states = lines.filter(({ ready }) => ready);
  expect(states.at(-2)).toMatchObject({
    on: { constructor: true, linked: false },
    errors: expect.arrayContaining(["Background work: stray"]),
  });
  expect(states.at(-1)).toMatchObject({
    on: { constructor: true, linked: true },
    errors: [expect.stringContaining("sidebar.colour")],
  });
  expect(
    lines.filter(({ event }) => event === "plugin_failed_while_off"),
  ).toHaveLength(1);
}

async function hangsTurnOffOnlyThatPlugin() {
  const { run, plugin } = world();
  write(plugin("page"), { "web.ts": "export default () => {};" });
  await run("apply", "page");
  write(plugin("constructor"), { "server.ts": "export default () => {};" });
  await run("apply", "constructor");

  write(plugin("timer"), {
    "server.ts": `export default ({ wrap }) => wrap("agent.title", () => () => { setTimeout(() => { for (;;); }); return "title"; });`,
  });
  await run("apply", "timer");
  expect((await run("title")).code).toBe(137);
  expect(await run("title")).toMatchObject({
    code: 137,
    said: {
      on: { timer: true },
      errors: expect.arrayContaining([expect.stringContaining(stopped)]),
    },
  });
  expect((await run("list")).said).toMatchObject({
    on: { timer: false, page: true },
    errors: expect.arrayContaining([
      expect.stringContaining("stopped twice while starting"),
    ]),
  });
  await run("call", JSON.stringify(["turn", "constructor", true]));
  write(plugin("endless"), {
    "server.ts": `export default ({ wrap }) => wrap("agent.title", () => () => { for (;;); });`,
  });
  await run("apply", "endless");
  expect((await run("title")).code).toBe(137);
  expect((await run("list")).said).toMatchObject({
    on: { constructor: true, endless: false },
    errors: expect.arrayContaining([
      expect.stringContaining("stopped responding"),
    ]),
  });
}

async function twoEarlyExitsTurnItOff() {
  const { run, plugin } = world();
  write(plugin("exits"), {
    "server.ts": `export default () => { if (process.argv[3] === "title") process.exit(3); };`,
  });
  await run("apply", "exits");
  for (let start = 0; start < 2; start++)
    expect((await run("title")).code).toBe(3);
  write(plugin("exits"), { "server.ts": "export default () => {};" });
  expect(await run("apply-and-die", "exits")).toMatchObject({
    code: 137,
    said: {
      on: { exits: false },
      errors: [expect.stringContaining("stopped twice while starting")],
    },
  });
  expect((await run("list")).said).toMatchObject({
    on: { exits: true },
    errors: [],
  });
}

async function aFixedPluginStaysOn() {
  const { root, run, plugin } = world();
  const fixed = { "server.ts": "export default () => {};" };
  write(plugin("stuck"), {
    "server.ts": "export default () => { for (;;); };",
  });
  expect((await run("apply", "stuck")).code).toBe(137);
  expect((await run("list")).said).toMatchObject({
    on: { stuck: false },
    errors: [expect.stringContaining("stopped responding")],
  });
  write(plugin("stuck"), fixed);
  await run("apply", "stuck");
  expect((await run("list")).said).toMatchObject({ on: { stuck: true } });

  write(plugin("helper"), {
    "server.ts": `import { existsSync, writeFileSync } from "node:fs";
      if (process.argv[1].endsWith("build.cli.ts")) {
        const helper = Bun.spawn(["sleep", "30"]);
        writeFileSync("${root}/helper", String(helper.pid));
        for (let i = 0; i < 4000 && !existsSync("${root}/go"); i++) await Bun.sleep(5);
      }
      export default () => writeFileSync("${root}/ran", "");`,
  });
  const { lines } = await run("off-while-building", "helper");
  const off = { helper: false, stuck: false };
  expect(lines.flatMap(({ ready, on }) => (ready ? [on] : []))).toEqual([
    off,
    off,
  ]);
  const helper = readFileSync(join(root, "helper"), "utf8");
  expect(existsSync(`/proc/${helper}`)).toBe(false);
  expect(existsSync(join(root, "ran"))).toBe(false);
}

async function stateSurvivesAKill() {
  const { root, start, run, plugin } = world();
  for (const name of ["boxes", "notes"]) {
    write(plugin(name), { "server.ts": "export default () => {};" });
    await run("apply", name);
  }
  const state = join(root, "plugin_builds", "state.json");
  const switches = join(root, "config/plugins.json");
  const original = JSON.parse(readFileSync(state, "utf8"));
  const old = JSON.stringify({
    damaged: { on: "no" },
    invalid: { on: true, from: 123 },
    boxes: { ...original.boxes, on: true },
    notes: { ...original.notes, on: false },
  });
  writeFileSync(state, old);
  for (const broken of ["{", '{"sandbox":"true"}']) {
    writeFileSync(switches, broken);
    expect((await run("list")).errors).toContain("plugins.json");
    expect(readFileSync(state, "utf8")).toBe(old);
    expect(readFileSync(switches, "utf8")).toBe(broken);
  }
  writeFileSync(switches, '{"boxes":false,"notes":true}');
  for (let i = 0; i < 2; i++) {
    writeFileSync(state, old);
    await run("list");
    expect(JSON.parse(readFileSync(switches, "utf8"))).toEqual({
      boxes: true,
      notes: false,
    });
    expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({
      boxes: original.boxes,
      notes: original.notes,
    });
  }
  writeFileSync(state, JSON.stringify(original));
  for (let round = 0; round < 5; round++) {
    const child = start("toggle", "boxes");
    const before = readFileSync(switches, "utf8");
    await until(() => readFileSync(switches, "utf8") !== before);
    child.kill("SIGKILL");
    await child.exited;
    const saved = JSON.parse(readFileSync(switches, "utf8"));
    expect(Object.keys(saved)).toHaveLength(2);
    expect((await run("list")).said).toMatchObject({
      on: saved,
      errors: [],
    });
  }
  writeFileSync(state, '{"first": {"on": tr');
  const { said, lines } = await run("list");
  expect(said).toMatchObject({
    listeners: 0,
    on: JSON.parse(readFileSync(switches, "utf8")),
  });
  const { kept } = lines.find(
    ({ event }) => event === "plugin_state_unreadable",
  ) as { kept: string };
  expect(readFileSync(kept, "utf8")).toBe('{"first": {"on": tr');
  expect(existsSync(state)).toBe(false);
}

test(
  "failures turn off only the failing plugin",
  failuresTurnOffOnlyThatPlugin,
);
test(
  "a plugin that hangs is turned off and the others stay on",
  hangsTurnOffOnlyThatPlugin,
);
test(
  "two early exits turn off a plugin until it is updated",
  twoEarlyExitsTurnItOff,
);
test(
  "a fixed plugin stays on and turning it off stops a build",
  aFixedPluginStaysOn,
);
test(
  "plugin switches survive a kill and unreadable build state",
  stateSurvivesAKill,
);

async function installsUpdatesAndRemoves() {
  const { root, start, run, plugin } = world();
  const call = async (method: string, ...args: unknown[]) =>
    (await run("call", JSON.stringify([method, ...args]))).lines.find(
      ({ ready }) => ready,
    ) as {
      title: string;
      result: Record<string, unknown> | null;
      errors: string[];
    };
  const repo = join(root, "not-its-name");
  let at = repo;
  const git = async (...args: string[]) => {
    const author = ["-c", "user.name=t", "-c", "user.email=t@t"];
    await Bun.$`git ${author} ${args}`.cwd(at).quiet();
  };
  const publish = async (files: Record<string, string>) => {
    write(repo, { "plugin.json": '{ "name": "greeter" }', ...files });
    await git("add", ".");
    await git("commit", "-qm", "next");
  };
  const titles = (title: string) => ({
    "server.ts": `import { said } from "greeting";
      export default ({ wrap,settings }) => wrap("agent.title", () => () => "${title}" + settings.separator + said);`,
  });
  mkdirSync(repo);
  await git("init", "-q");
  write(repo, {
    "package.json": JSON.stringify({
      dependencies: { greeting: "file:./greeting" },
    }),
    "greeting/package.json": '{ "name": "greeting", "main": "main.js" }',
    "greeting/main.js": 'export const said = "from a package";',
  });
  await Bun.$`${process.execPath} install --lockfile-only`.cwd(repo).quiet();
  await publish({
    ...titles("v1"),
    "contract.ts":
      'import {Type} from "typebox"; export const settings=Type.Object({separator:Type.String({default:" "})})',
    "package.json": JSON.stringify({
      dependencies: { greeting: "file:./greeting" },
      scripts: { postinstall: `touch ${root}/script-ran` },
    }),
  });
  const from = `file://${repo}`;
  expect(await call("install", from)).toMatchObject({
    title: "v1 from a package",
    errors: [],
  });
  expect(existsSync(join(root, "script-ran"))).toBe(false);
  expect((await call("install", from)).result).toEqual({
    refused: "You already have a plugin called greeter.",
  });
  const updatesTo = async (title: string, result: object, ...args: boolean[]) =>
    expect(await call("update", "greeter", ...args)).toMatchObject({
      title: `${title} from a package`,
      result,
    });
  const edit = (title: string) => write(plugin("greeter"), titles(title));
  write(plugin("outer"), {
    "server.ts": `export default ({ wrap }) => wrap("agent.title", (next) => (text, about) => "Outer " + next(text, about));`,
  });
  await run("apply", "outer");
  edit("edited");
  await updatesTo("Outer edited", { newer: false });
  expect((await call("list")).title).toBe("Outer edited from a package");
  await call("remove", "outer", false);
  edit("committed");
  at = plugin("greeter");
  await git("commit", "-qam", "mine");
  at = repo;
  await updatesTo("committed", { newer: false });
  await publish(titles("v2"));
  edit("kept");
  await updatesTo("committed", { newer: true, changed: "server.ts" });
  await updatesTo("kept", {}, false);
  edit("offline");
  renameSync(repo, `${repo}-moved`);
  const refused = expect.stringContaining("Git couldn't copy it") as string;
  await updatesTo("offline", { refused });
  renameSync(`${repo}-moved`, repo);
  await updatesTo("v2", { newer: true }, true);
  for (const version of ["v3", "v4"]) {
    await publish(titles(version));
    const updated = await call("update", "greeter");
    expect(updated.title).toBe(`${version} from a package`);
  }
  const builds = () => readdirSync(join(root, "plugin_builds", "greeter"));
  expect(builds()).toHaveLength(2);

  const mine = join(plugin("greeter"), "server.ts");
  writeFileSync(mine, "mine");
  await publish({ "server.ts": "export default (" });
  expect(await call("update", "greeter")).toMatchObject({
    title: "v4 from a package",
    result: { newer: true, changed: "server.ts" },
  });
  const kept = { result: { newer: true, changed: "its Git history" } };
  at = plugin("greeter");
  await git("stash");
  expect(await call("update", "greeter")).toMatchObject(kept);
  await git("branch", "aside", "stash@{0}");
  await git("stash", "drop");
  expect(await call("update", "greeter")).toMatchObject(kept);
  await git("restore", "--source=aside", "server.ts");
  at = repo;
  expect(await call("update", "greeter", true)).toMatchObject({
    title: "v4 from a package",
    errors: [expect.stringContaining("Couldn't update: server.ts:1:16")],
  });
  expect(readFileSync(mine, "utf8")).toBe("mine");
  await publish(titles("v8"));
  expect(await call("update", "greeter", true)).toMatchObject({
    title: "v8 from a package",
    errors: [],
  });
  expect(readFileSync(mine, "utf8")).toContain("v8");

  const saved = join(root, "plugin_data", "greeter", "saved");
  writeFileSync(saved, "");
  expect((await call("remove", "greeter", false)).title).toBe("built in");
  expect(existsSync(saved)).toBe(true);
  expect(existsSync(plugin("greeter"))).toBe(false);
  expect(await call("install", repo)).toMatchObject({
    title: "v8 from a package",
  });
  await call("remove", "greeter", true);
  expect(existsSync(saved)).toBe(false);
  expect(existsSync(join(repo, "server.ts"))).toBe(true);

  const signIns: (string | null)[] = [];
  let hangs = false;
  const host = Bun.serve({
    port: 0,
    fetch({ headers }) {
      signIns.push(headers.get("authorization"));
      if (hangs) return new Promise<Response>(() => {});
      return new Response(null, {
        status: 401,
        headers: { "www-authenticate": "Basic" },
      });
    },
  });
  const address = `${host.url.href}plugin`;
  expect((await call("install", address)).result).toEqual({
    refused: expect.stringContaining("Git couldn't copy it"),
  });
  const unreachable = "http://localhost:1/plugin?private_token=secret";
  expect((await call("install", unreachable)).result).toEqual({
    refused: expect.stringMatching(
      /unable to access 'its address(?![^]*secret)/,
    ),
  });
  expect(new Set(signIns)).toEqual(new Set([null]));
  for (const refused of [
    "--upload-pack=x",
    address.replace("//", "//me@"),
    "ssh://me:secret@host/plugin",
  ])
    expect((await call("install", refused)).result).toEqual({
      refused: expect.stringContaining("Enter a Git address"),
    });
  hangs = true;
  const asked = signIns.length;
  const installing = start("call", JSON.stringify(["install", address]));
  await until(() => signIns.length > asked);
  installing.kill("SIGKILL");
  await installing.exited;
  expect(readdirSync(join(root, "plugins"))).not.toEqual([]);
  expect((await run("list")).said).toMatchObject({ on: {}, errors: [] });
  expect(readdirSync(join(root, "plugins"))).toEqual([]);
  await host.stop(true);
}

// Feature: #4411 a plugin is installed from Git or a folder, updated and removed
test("a plugin from Git or a folder is updated without losing changes made here, and removed", async () => {
  await installsUpdatesAndRemoves();
}, 60_000);
