import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { setSafetyReviewOff } from "../../src/safety/durable";
import type { PermissionSet } from "../../src/permissions";
import type { TreeLifecycle } from "../../src/agents/lifecycle";
import { buildApp, WebLogSink } from "../../src/web/app";
import { ensureAgentToken } from "../../src/auth/agent_token";
import { until } from "./fixtures/durable_host/host";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld, PASSWORD } from "./web_app_support";

const NONO = `#!${process.execPath}
import { resolve } from "node:path";
const args = process.argv.slice(2);
const cut = args.indexOf("--");
const profile = args[args.indexOf("--profile") + 1];
const { filesystem, network } = await Bun.file(profile).json();
await Bun.write(import.meta.path + ".args", args.join(" "));
let count = 0;
while (process.env["RECURSE_ARG_" + (count + 1)] !== undefined) count++;
const last = "RECURSE_ARG_" + count;
const text = process.env[last] ?? "";
if (args.includes("--memory") && text.includes("big")) process.exit(137);
if (network) process.env.HTTPS_PROXY = "http://" + network.allow_domain;
const folders = filesystem.allow.map((path) => path + "/");
if (count) process.env[last] = text.replace(/echo a > ([^\\s;]+)/g, (write, path) =>
  folders.some((folder) => resolve(path).startsWith(folder))
    ? write
    : "{ echo " + path + ": Permission denied >&2; false; }",
);
process.exit(Bun.spawnSync(args.slice(cut + 1), { env: process.env, stdio: ["inherit", "inherit", "inherit"] }).exitCode);
`;

// Feature: #4414 with folder limits on, file tools write only in the agent's folders and the owner can allow folders, tools, environments and messages, once, always or for a tree.
test("writes outside an agent's folders wait for the owner's yes", async () => {
  const { root, env } = appWorld({ password: true });
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = probe.port!;
  await probe.stop(true);
  env.PORT = String(port);
  const config = join(root, "data", "config");
  const start = await realpath(await mkdtemp("/var/tmp/folder-start-"));
  env.CHAT_REPO_URL = start;
  const outside = await realpath(await mkdtemp("/var/tmp/folder-limits-"));
  const repository = await realpath(await mkdtemp("/var/tmp/folder-repo-"));
  const git = (...args: string[]) =>
    Bun.$`git -C ${repository} ${args}`.quiet();
  await git("init", "-q");
  const author = ["-c", "user.name=t", "-c", "user.email=t@t"];
  await git(...author, "commit", "-q", "--allow-empty", "-m", "t");
  await symlink(outside, join(start, "link"));
  await symlink(join(outside, "later"), join(start, "dangling"));
  seedPiModelList(config);
  await writeFile(
    join(config, "permissions.json"),
    JSON.stringify({
      sets: {
        coder: { messages: "all" },
        visited: {
          messages: "tree",
          subagents: "none",
          tools: ["tool_search", "extend_permissions"],
        },
        asker: {
          tools: ["read", "extend_permissions"],
          environments: ["local"],
          messages: "family",
        },
        plugged: { tools: ["plugin:notes"] },
      },
    }),
  );
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const faux = fauxProvider();
  type Calls = ToolCall | ToolCall[];
  type Step = Calls | ((signal?: AbortSignal) => Promise<Calls>);
  const scripts = new Map<string, Step[]>();
  const tools = new Map<string, string[]>();
  const seen = new Map<string, string[]>();
  const offered: string[] = [];
  const hints = new Map<string, string>();
  const respond: FauxResponseFactory = async (context, options) => {
    const names = new Set<string>();
    for (const message of context.messages)
      if (message.role === "system") {
        for (const { name } of message.toolsAdded ?? []) names.add(name);
        for (const { name } of message.toolsRemoved ?? []) names.delete(name);
        offered.push(...(message.toolsAdded ?? []).map(({ name }) => name));
      }
    const text = JSON.stringify(context.messages);
    const cid =
      /\(\$RECURSE_AGENT_ID\): ([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? "?";
    for (const message of context.messages)
      if (message.role === "system" && message.sections?.tools_on_demand)
        hints.set(cid, message.sections.tools_on_demand);
    const last = context.messages.at(-1)!;
    seen.set(cid, [...(seen.get(cid) ?? []), JSON.stringify(last)]);
    tools.set(cid, [...names]);
    const step = scripts.get(cid)?.shift();
    const next =
      typeof step === "function" ? await step(options?.signal) : step;
    return next
      ? fauxAssistantMessage([next].flat(), { stopReason: "toolUse" })
      : fauxAssistantMessage("done");
  };
  faux.setResponses(Array.from({ length: 200 }, () => respond));
  const models = createModels();
  models.setProvider(faux.provider);
  const deps = (
    app.instance.durable as unknown as {
      deps: {
        models: typeof models;
        settings: () => string[];
        allowAlways: (
          cid: string,
          added: PermissionSet,
          tree: boolean,
        ) => Promise<void>;
      };
    }
  ).deps;
  deps.models = models;
  deps.settings = () => ["faux/faux-1", "off"];
  const running = await app.serve({ port });
  try {
    await until(() => app.instance.lifecycle.readinessSnapshot().ready, 30_000);
    const { token } = (await Bun.file(
      join(env.CHAT_DATA_DIR!, "server.json"),
    ).json()) as { token: string };
    const login = await fetch(`${running.url}/login`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ password: PASSWORD }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const call = async (
      path: string,
      body: unknown,
      agent = "",
      method = "POST",
    ) =>
      fetch(`${running.url}/api/${path}`, {
        method,
        headers: {
          "x-loopback-token": agent
            ? await ensureAgentToken(env.CHAT_DATA_DIR!, agent)
            : token,
          "x-recurse-bundled-tool": "subagent",
          "content-type": "application/json",
          ...(agent ? { "x-recurse-agent": agent } : {}),
        },
        body: JSON.stringify(body),
      });
    const browse = (session: string, path: string, body: unknown) =>
      fetch(`${running.url}/api/${path}`, {
        method: "POST",
        headers: {
          cookie: session,
          origin: new URL(running.url).origin,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const { conversations, durable } = app.instance;
    const record = (cid: string) => conversations.load(cid)!;
    const idle = (cid: string) =>
      until(
        () =>
          !scripts.get(cid)?.length && durable.metadata(cid).status === "idle",
        30_000,
      );
    const run = async (cid: string, calls: Step[], start: () => unknown) => {
      const from = seen.get(cid)?.length ?? 0;
      scripts.set(cid, calls);
      await start();
      await until(
        () => (seen.get(cid)?.length ?? 0) > from + calls.length,
        30_000,
      );
      await idle(cid);
      return seen.get(cid)!.slice(from + 1);
    };
    const tell = (cid: string, ...calls: Step[]) =>
      run(cid, calls, () =>
        call(`conversations/${cid}/deliver`, { content: "go" }),
      );
    const spawn = async (id: string, body: object, agent?: string) => {
      const made = await call(
        "conversations/spawn",
        { id, title: id, prompt: "work", ...body },
        agent,
      );
      expect(made.status, await made.clone().text()).toBe(200);
      await until(() => (seen.get(id)?.length ?? 0) > 0, 30_000);
      await idle(id);
      const { conversation } = await durable.open(id);
      await setSafetyReviewOff(conversation, true, BACKGROUND_CONTEXT);
      return (await made.json()) as { narrowed: string[] | null };
    };
    const write = (path: string) =>
      fauxToolCall("write", { path, content: "x" });
    const ask = (...folders: string[]) => [
      fauxToolCall("tool_search", { query: "extend_permissions" }),
      fauxToolCall("extend_permissions", { folders, reason: "a report" }),
    ];
    const answer = (cid: string, text: string, ...calls: Step[]) =>
      run(cid, calls, async () => {
        const [question] = durable.questions(cid);
        expect(question).toMatchObject({ reason: "a report" });
        const sent = await browse(cookie, `conversations/${cid}/answer`, {
          question: question!.id,
          answer: text,
        });
        expect(sent.status, await sent.text()).toBe(200);
      });

    const limit = async (enabled: boolean) => {
      const sent = await browse(cookie, "settings/plugins", {
        name: "sandbox",
        on: enabled,
      });
      return [sent.status, await sent.text()];
    };
    const nono = join(env.CHAT_DATA_DIR!, "nono/0.84.0/nono");
    await mkdir(dirname(nono), { recursive: true });
    await writeFile(nono, "#!/bin/sh\necho no Landlock here >&2\nexit 1\n", {
      mode: 0o755,
    });
    expect(await limit(true)).toEqual([
      400,
      expect.stringContaining("Not available on this machine: no Landlock"),
    ]);
    expect(app.instance.config.pluginSwitches().sandbox).toBeUndefined();
    await writeFile(
      nono,
      '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n',
    );
    expect(await limit(true)).toEqual([
      400,
      expect.stringContaining("it doesn't stop writes here"),
    ]);
    expect(app.instance.config.pluginSwitches().sandbox).toBeUndefined();
    await writeFile(nono, NONO);
    await spawn("nolimits00", { permissions: "permissive" });
    const [unknown] = await tell(
      "nolimits00",
      fauxToolCall("tool_search", { query: "extend_permissions" }),
    );
    expect(unknown).not.toContain("Loaded");
    expect(offered).toContain("tool_search");
    expect(offered).not.toContain("extend_permissions");
    await spawn("asker0000", { permissions: "asker" });
    const { allow } = durable.plugins().services.tasks("asker0000");
    expect(
      await allow("missing", { folders: [outside] }, "once").catch(String),
    ).toContain("No unfinished question");
    await tell(
      "asker0000",
      fauxToolCall("tool_search", { query: "extend_permissions" }),
      fauxToolCall("extend_permissions", {
        messages: "tree",
        folders: [outside],
        reason: "a report",
      }),
    );
    expect(hints.get("asker0000")).toContain(
      "refuse: tools, environments or messaging more agents.",
    );
    expect(durable.questions("asker0000")).toHaveLength(1);
    const id = durable.questions("asker0000")[0]!.id;
    expect(
      await allow(id, { folders: [outside] }, "oncer" as "once").catch(String),
    ).toContain("Unknown permission duration");
    await answer("asker0000", "Always allow");
    expect(record("asker0000").permissions).toMatchObject({
      set: { messages: "tree" },
    });
    expect(record("asker0000").permissions).not.toHaveProperty("set.folders");
    expect((await limit(true))[0]).toBe(200);
    const review = async (on: boolean) =>
      expect(
        (
          await browse(cookie, "settings/plugins", {
            name: "safety-review",
            on,
          })
        ).status,
      ).toBe(200);
    await review(false);
    await spawn("folder0000", { permissions: "coder" });
    const refused = await tell(
      "folder0000",
      write(join(outside, "a")),
      write(relative(start, join(outside, "new/a"))),
      write("link/a"),
      write("dangling"),
      write("mine"),
      write(join(root, "temporary")),
    );
    expect(refused.map((text) => text.includes("extend_permissions"))).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
    ]);
    expect(await Bun.file(join(outside, "later")).exists()).toBe(false);
    expect(await Bun.file(join(start, "mine")).exists()).toBe(true);
    expect(await Bun.file(join(root, "temporary")).exists()).toBe(true);
    await review(true);

    const bash = (command: string, background = false) =>
      fauxToolCall("bash", { command, background });
    const checkout = join(env.CHAT_DATA_DIR!, "worktrees/limits");
    await git("worktree", "add", "-q", checkout);
    await tell(
      "folder0000",
      fauxToolCall("chdir", { directory: checkout }),
      bash(`echo a > ${repository}/.git/shell`),
      bash(`echo a > ${repository}/shell`),
      fauxToolCall("chdir", { directory: start }),
    );
    expect(await Bun.file(join(repository, ".git/shell")).exists()).toBe(true);
    expect(await Bun.file(join(repository, "shell")).exists()).toBe(false);
    const shell = await tell(
      "folder0000",
      bash(`echo a > ${outside}/shell`),
      bash(`echo a > ${start}/shell`),
      bash('echo "home=$HOME agent=$RECURSE_AGENT_ID"; exit 7'),
    );
    expect(shell[0]).toContain("exited 1");
    expect(shell[0]).toContain("ask the user with extend_permissions");
    expect(await Bun.file(join(outside, "shell")).exists()).toBe(false);
    expect(await Bun.file(join(start, "shell")).exists()).toBe(true);
    expect(shell[2]).toContain("exited 7");
    expect(shell[2]).toContain(`home=${env.HOME} agent=folder0000`);
    expect(shell[2]).not.toContain("extend_permissions");
    const store = join(env.CHAT_DATA_DIR!, "nono");
    await rename(store, `${store}-away`);
    await writeFile(store, "");
    const [stopped] = await tell("folder0000", bash("echo ran > gone"));
    expect(stopped).toContain("The command didn't run");
    expect(await Bun.file(join(start, "gone")).exists()).toBe(false);
    await rm(store);
    await rename(`${store}-away`, store);
    const again = await tell(
      "folder0000",
      bash('rm -r "$RECURSE_AGENT_TMPDIR"'),
      bash("echo back"),
      bash("echo Permission denied"),
      bash('ls -A "$RECURSE_AGENT_TMPDIR"; exit 3'),
    );
    expect(again[1]).toContain('"back');
    expect(again[2]).not.toContain("extend_permissions");
    expect(again[3]).toContain("exited 3");
    expect(again[3]).not.toContain("sandbox-");
    await tell("folder0000", bash(`echo a > ${outside}/shell`, true));
    await until(
      () => seen.get("folder0000")!.at(-1)!.includes("Permission denied"),
      30_000,
    );
    expect(seen.get("folder0000")!.at(-1)).toContain("extend_permissions");
    await idle("folder0000");

    await tell(
      "folder0000",
      fauxToolCall("env_vars", {
        action: "set",
        name: "REPORTS",
        value: outside,
      }),
      ...ask("$REPORTS"),
    );
    await answer(
      "folder0000",
      "Allow once",
      write("$REPORTS/once"),
      bash(`echo a > ${outside}/shell-once`),
    );
    expect(await Bun.file(join(outside, "shell-once")).exists()).toBe(true);
    expect(await Bun.file(join(outside, "once")).exists()).toBe(true);
    expect(record("folder0000").permissions).toEqual({
      name: "coder",
      set: { messages: "all" },
    });
    await tell("folder0000", write(join(outside, "after")));
    expect(await Bun.file(join(outside, "after")).exists()).toBe(false);

    await tell("folder0000", ...ask("link"));
    await answer("folder0000", "Deny", write(join(outside, "denied")));
    expect(await Bun.file(join(outside, "denied")).exists()).toBe(false);
    await spawn("folder0002", { permissions: "visited" });
    const originalHint = hints.get("folder0002");
    expect(originalHint).toContain(
      "refuse: folders to write in, websites, tools",
    );
    const visited = await durable.open("folder0002");
    await setSafetyReviewOff(visited.conversation, false, BACKGROUND_CONTEXT);
    const minted = await browse(cookie, "settings/share-links", {
      label: "talk",
      agent: "folder0002",
      can_message: true,
    });
    const link = (await minted.json()) as { path: string };
    const [path, secret] = link.path.split("#");
    const session = await fetch(`${running.url}${path}/session`, {
      method: "POST",
      headers: {
        origin: new URL(running.url).origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ secret }),
    });
    const guest = session.headers.get("set-cookie")!.split(";")[0]!;
    await tell("folder0002", ...ask(outside));
    const [shown] = durable.questions("folder0002");
    const refusal = await browse(guest, "conversations/folder0002/answer", {
      question: shown!.id,
      answer: "Always allow",
    });
    expect(refusal.status, await refusal.text()).toBe(403);
    expect(durable.questions("folder0002")).toEqual([shown!]);
    expect(record("folder0002").permissions).not.toHaveProperty("set.folders");
    await deps.allowAlways("folder0002", { folders: [outside] }, false);
    const tree = await fetch(`${running.url}/api/tree`, {
      headers: { cookie: guest },
    });
    const rows = await tree.text();
    expect(rows).toContain("folder0002");
    expect(rows).not.toContain(outside);
    const visit = () =>
      browse(guest, "conversations/folder0002/deliver", { content: "hi" });
    expect((await visit()).status).toBe(200);
    await idle("folder0002");
    await deps.allowAlways("folder0002", { tools: ["shell"] }, false);
    expect((await visit()).status).toBe(403);

    const [search, extend] = ask("link");
    const midRun = await run(
      "folder0000",
      [
        search!,
        [extend!, extend!],
        extend!,
        Array.from({ length: 10 }, (_, n) => ask(`${outside}/extra-${n}`)[1]!),
        async () => {
          await browse(cookie, "conversations/folder0000/deliver", {
            content: "go on",
          });
          const questions = durable.questions("folder0000");
          expect(questions).toHaveLength(11);
          const { conversation, storage } = await durable.open("folder0000");
          for (const { id } of questions) {
            const sent = await browse(
              cookie,
              "conversations/folder0000/answer",
              {
                question: id,
                answer: "Allow once",
              },
            );
            expect(sent.status, await sent.text()).toBe(200);
            await until(
              async () =>
                !!(await storage.submissionByRequest(
                  conversation.id,
                  `op:operator::answer-${id}`,
                  BACKGROUND_CONTEXT,
                )),
              30_000,
            );
          }
          return write("link/while-running");
        },
        write("link/same-run"),
      ],
      () => call("conversations/folder0000/deliver", { content: "go" }),
    );
    expect(midRun.join()).toContain("Answer: Allow once");
    expect(durable.questions("folder0000")).toEqual([]);
    await tell("folder0000", write("link/next-run"));
    expect(await readdir(outside)).toEqual(
      expect.arrayContaining(["while-running", "same-run"]),
    );
    expect(await readdir(outside)).not.toContain("next-run");
    expect(record("folder0000").permissions).not.toHaveProperty("set.folders");

    await tell("folder0000", ...ask("link"));
    const { allowAlways } = deps;
    const saved: PermissionSet[] = [];
    deps.allowAlways = async (cid, added, tree) => {
      await allowAlways(cid, added, tree);
      saved.push(added);
      throw new Error("failed after saving");
    };
    const retried = answer("folder0000", "Always allow");
    await until(() => saved.length > 0, 30_000);
    deps.allowAlways = allowAlways;
    await retried;
    expect(saved[0]).toEqual({ folders: [outside] });
    await tell("folder0000", write("link/always"));
    expect(await Bun.file(join(outside, "always")).exists()).toBe(true);
    const always = {
      name: "custom",
      set: { messages: "all", folders: [outside] },
    };
    expect(record("folder0000").permissions).toEqual(always);

    await spawn("folder0001", {}, "folder0000");
    await tell("folder0001", write(join(outside, "child")));
    expect(await Bun.file(join(outside, "child")).exists()).toBe(true);

    const removed = await call("conversations/folder0000", {}, "", "DELETE");
    expect(removed.status, await removed.text()).toBe(202);
    await until(() => conversations.load("folder0000") === null, 30_000);
    const revive = await call("agent-archive/revive", { target: "folder0000" });
    expect(revive.status, await revive.text()).toBe(200);
    expect(record("folder0000").permissions).toEqual(always);

    const remove = (cid: string, body: object) =>
      browse(cookie, `conversations/${cid}/remove-permission`, body);
    const entry = { field: "folders", entry: outside };
    const byAgent = await call(
      "conversations/folder0000/remove-permission",
      entry,
      "folder0001",
    );
    expect(byAgent.status).toBe(403);
    const taken = await remove("folder0000", entry);
    expect(await taken.json()).toEqual({
      permissions: { name: "custom", narrowed: [], set: { messages: "all" } },
    });
    expect(record("folder0000").permissions).toEqual({
      name: "custom",
      set: { messages: "all" },
    });
    await tell("folder0000", bash(`echo a > ${outside}/taken`));
    expect(await Bun.file(join(outside, "taken")).exists()).toBe(false);

    await spawn("open0000", { permissions: "permissive" });
    await deps.allowAlways("open0000", { folders: [outside] }, false);
    const [settings] = (
      await tell(
        "open0000",
        fauxToolCall("tool_search", { query: "recurse_settings" }),
        fauxToolCall("recurse_settings", {
          action: "set_default_permissions",
          name: "permissive",
        }),
      )
    ).slice(1);
    expect(settings).toContain("permissive");
    expect(settings).not.toContain("not permitted");
    const limited = await remove("open0000", { field: "messages" });
    expect(await limited.json()).toMatchObject({
      permissions: { set: { messages: "tree", folders: [outside] } },
    });

    const { set: asker } = await app.instance.config.permissions.resolve({
      name: "asker",
    });
    for (const [cid, parent] of [
      ["tree0000", null],
      ["tree0001", "tree0000"],
      ["tree0002", "tree0000"],
    ] as const) {
      const permissions = { name: "asker", set: { ...asker, later: 1 } };
      await app.instance.create.create({ cid, parent, permissions });
      await tell(cid);
      const { conversation } = await durable.open(cid);
      await setSafetyReviewOff(conversation, true, BACKGROUND_CONTEXT);
    }
    const before = record("tree0001").permissions;
    const request = (more: object) => [
      fauxToolCall("tool_search", { query: "extend_permissions" }),
      fauxToolCall("extend_permissions", { reason: "a report", ...more }),
    ];
    const [, many] = await tell(
      "tree0001",
      ...request({
        folders: Array.from({ length: 9 }, (_, n) => `${outside}/${n}`),
        tools: ["bash"],
        messages: "tree",
      }),
    );
    expect(many).toContain("you listed 11 items");
    expect(durable.questions("tree0001")).toEqual([]);
    const plugin = join(env.CHAT_DATA_DIR!, "plugins/notes");
    await mkdir(plugin, { recursive: true });
    await writeFile(
      join(plugin, "plugin.json"),
      JSON.stringify({ name: "notes", title: "\u200b Team\n\u202enotes" }),
    );
    await writeFile(
      join(plugin, "server.ts"),
      `import { Type } from "typebox";
      const execute = () => ({ output: [] });
      const tool = (name, deferred) => ({ name, deferred, description: name, parameters: Type.Object({}), execute });
      export default ({wrap}) => wrap("agent.tools",next=>agent=>[...next(agent),tool("publish"), tool("shell"), tool("note", true)]);`,
    );
    await durable.ownPlugins!.turn("notes", true);
    await app.instance.config.setPluginSwitch("publish", false);
    await spawn("plug0000", { permissions: "plugged" });
    await tell("plug0000", fauxToolCall("tool_search", { query: "note" }));
    expect(tools.get("plug0000")).toContain("note");
    const wanted = {
      folders: [outside],
      tools: ["read", "shell", "chdir", "publish"],
      environments: ["local", "gpu1"],
      messages: "tree",
    };
    const toSibling = () =>
      call("conversations/tree0002/deliver", { content: "hi" }, "tree0001");
    await tell("tree0001", ...request(wanted));
    expect(durable.questions("tree0001")).toMatchObject([
      {
        detail: [
          `Write in ${outside}`,
          "Run commands (shell)",
          "Change its working folder",
          "Use the plugin Team notes",
          "Work on the environment gpu1",
          "Message, read, stop and delete any agent in its tree",
        ].join("\n"),
        answers: [
          "Always allow",
          "Always allow for this tree",
          "Deny",
          "Allow once",
        ],
      },
    ]);
    expect((await toSibling()).status).toBe(403);
    let held = false;
    scripts.set("tree0001", [
      (signal) => {
        held = true;
        return new Promise((_, stop) =>
          signal!.addEventListener("abort", () => stop(new Error("aborted"))),
        );
      },
      async () => {
        expect(tools.get("tree0001")).toContain("bash");
        expect(tools.get("tree0001")).toContain("publish");
        expect((await toSibling()).status).toBe(200);
        return bash(`echo a > ${outside}/shell-tree`);
      },
    ]);
    await browse(cookie, "conversations/tree0001/answer", {
      question: durable.questions("tree0001")[0]!.id,
      answer: "Allow once",
    });
    await until(() => held, 30_000);
    const interrupted = await durable.open("tree0001");
    await durable.owner("tree0001").close(() => interrupted.close());
    conversations.allowOnce("tree0001", null);
    await durable.openLive();
    await idle("tree0001");
    expect(await Bun.file(join(outside, "shell-tree")).exists()).toBe(true);
    expect(record("tree0001").permissions).toEqual(before);
    expect((await toSibling()).status).toBe(403);
    await tell("tree0001", bash("echo no"));
    expect(tools.get("tree0001")).not.toContain("bash");

    await tell("tree0001", ...request(wanted));
    await answer("tree0001", "Always allow", bash("echo yes"));
    expect(seen.get("tree0001")!.at(-1)).toContain('"yes');
    const changed = {
      name: "custom",
      set: {
        tools: ["read", "extend_permissions", "shell", "chdir", "plugin:notes"],
        environments: ["local", "gpu1"],
        messages: "tree",
        folders: [outside],
        later: 1,
      },
    };
    expect(record("tree0001").permissions).toEqual(changed);
    expect(record("tree0002").permissions).toEqual(before);

    await tell("tree0001", ...request({ tools: ["write"] }));
    await answer("tree0001", "Always allow for this tree");
    for (const cid of ["tree0000", "tree0001", "tree0002"])
      expect(record(cid).permissions).toHaveProperty(
        "set.tools",
        expect.arrayContaining(["read", "write"]),
      );
    expect(record("folder0001").permissions).toEqual(always);
    await tell("tree0002", write(join(start, "sibling")));
    expect(await Bun.file(join(start, "sibling")).exists()).toBe(true);

    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    const { lifecycle } = (
      app.instance.tree as unknown as {
        deps: { lifecycle: Pick<TreeLifecycle, "guardAsync"> };
      }
    ).deps;
    const holding = lifecycle.guardAsync("test", null, () => gate);
    const adding = deps.allowAlways("tree0001", { tools: ["find"] }, true);
    const spawning = spawn("tree0003", {}, "tree0001");
    await until(() => app.instance.tree.queuedSpawns().length > 0, 30_000);
    release();
    await Promise.all([holding, adding, spawning]);
    expect(record("tree0003").permissions).toHaveProperty(
      "set.tools",
      expect.arrayContaining(["find"]),
    );

    await symlink(repository, join(outside, "away"));
    const [away, next] = [join(outside, "away"), join(outside, "next")];
    await spawn(
      "tree0004",
      { permissions_json: { folders: [away, next] } },
      "tree0001",
    );
    expect(record("tree0004").permissions).toHaveProperty("set.folders", [
      next,
    ]);
    await tell("tree0004", write(join(next, "own")));
    expect(await Bun.file(join(next, "own")).exists()).toBe(true);
    await rm(next, { recursive: true });
    await symlink(repository, next);
    await tell(
      "tree0004",
      write(join(next, "linked")),
      bash(`echo a > ${next}/linked`),
    );
    expect(await Bun.file(join(repository, "linked")).exists()).toBe(false);

    await remove("tree0001", { field: "tools", entry: "shell" });
    await remove("tree0001", { field: "messages" });
    await tell("tree0001", bash("echo no"));
    expect(tools.get("tree0001")).not.toContain("bash");
    expect((await toSibling()).status).toBe(403);
    expect(tools.get("tree0002")).toContain("write");

    const web = { websites: ["*.example.com"], memory: "2G", processes: 9 };
    const listed = await call(
      "conversations/spawn",
      {
        id: "refused000",
        title: "x",
        prompt: "x",
        permissions_json: { websites: ["github"] },
      },
      "folder0000",
    );
    expect(await listed.text()).toContain("names like github.com");
    const { env: served } = app.instance.config as { env: NodeJS.ProcessEnv };
    served.HTTP_PROXY = "http://office.example";
    const behind = await browse(cookie, "settings/permissions/set", {
      name: "web",
      set: web,
    });
    expect(await behind.text()).toContain("(HTTP_PROXY is set)");
    delete served.HTTP_PROXY;
    await spawn("limited000", { permissions_json: web });
    const kept = await spawn(
      "limited001",
      {
        permissions_json: {
          websites: ["a.example.com", "other.org"],
          memory: "4G",
        },
      },
      "limited000",
    );
    expect(record("limited001").permissions).toHaveProperty("set", {
      websites: ["a.example.com"],
      memory: "2G",
      processes: 9,
    });
    expect(kept.narrowed?.join()).toContain("other.org (not in yours)");
    const blocked = "GET https://registry.npmjs.org/left-pad - 403";
    const answered = "GET https://a.example.com/private - 403";
    const local = "GET http://127.0.0.1:3000/ - 403";
    const [proxied, big, killed, unlisted, listedSite, here] = await tell(
      "limited001",
      bash('echo "$HTTPS_PROXY $HOME"; echo not in the allowlist; false'),
      bash("echo big"),
      bash("exit 137"),
      bash(`echo ${blocked}; false`),
      bash(`echo ${answered}; false`),
      bash(`echo ${local}; false`),
    );
    expect(unlisted).toContain("may open only a.example.com");
    expect(listedSite).toContain("exited 1");
    expect(listedSite).not.toContain("may open only");
    expect(here).toContain("exited 1");
    expect(here).not.toContain("may open only");
    const probe = crypto.randomUUID();
    const [, probed] = await tell(
      "limited001",
      fauxToolCall("env_vars", {
        action: "set",
        name: "PROBE_FD",
        value: probe,
      }),
      bash(
        `printf %s "$PROBE_FD" | grep -slaFf - /proc/[0-9]*/cmdline; echo "[$PROBE_FD$RECURSE_ENV_PROBE_FD_]"`,
      ),
    );
    expect(probed).toContain(`"text":"[${probe}]\\n"`);
    const passed = await Bun.file(`${nono}.args`).text();
    expect(passed).toContain("--max-processes 9");
    expect(passed).not.toContain("RECURSE_AGENT_ID=");
    expect(passed).not.toContain(answered);
    const [, chosen] = await tell(
      "limited001",
      fauxToolCall("tool_search", { query: "recurse_settings" }),
      fauxToolCall("recurse_settings", {
        action: "set_default_permissions",
        name: "permissive",
      }),
    );
    expect(chosen).toContain("permissive");
    expect(chosen).not.toContain("not permitted");
    expect(proxied).toContain(
      `http://a.example.com,localhost,127.0.0.1 ${env.HOME}`,
    );
    expect(proxied).toContain("may open only a.example.com");
    expect(big).toContain("used more than its 2G of memory");
    expect(killed).not.toContain("of memory");
    await tell("limited001", ...request({ websites: ["b.example.com"] }));
    expect(durable.questions("limited001")).toMatchObject([
      { detail: "Open b.example.com from commands" },
    ]);
    await answer("limited001", "Allow once", bash('echo "[$HTTPS_PROXY]"'));
    expect(seen.get("limited001")!.at(-1)).toContain(
      "http://a.example.com,b.example.com,localhost",
    );

    expect((await limit(false))[0]).toBe(200);
    expect((await limit(true))[0]).toBe(200);
    await spawn("copycheck", { permissions: "visited" });
    expect(hints.get("copycheck")).toContain("extend_permissions");
    expect(hints.get("copycheck")).toBe(originalHint!);
    await tell("copycheck", ...ask(outside));
    await answer("copycheck", "Deny");
    const [allowed] = await tell(
      "folder0000",
      bash("echo allowed"),
      write(join(outside, "copy-file")),
      bash(`echo a > ${outside}/copy-command`),
      ...ask(outside),
    );
    expect(allowed).toContain("allowed");
    expect(await Bun.file(join(outside, "copy-file")).exists()).toBe(false);
    expect(await Bun.file(join(outside, "copy-command")).exists()).toBe(false);
    await answer("folder0000", "Allow once", write(join(outside, "copy-file")));
    expect(await Bun.file(join(outside, "copy-file")).exists()).toBe(true);
    const switches = join(env.CHAT_DATA_DIR!, "config/plugins.json");
    const previousSwitches = await Bun.file(switches).text();
    await writeFile(switches, "{");
    await app.instance.config.refreshSettings();
    const [refusedCommand] = await tell(
      "folder0000",
      bash(`touch ${outside}/unprotected`),
      write("still-writable"),
      write(join(outside, "still-protected")),
    );
    expect(await Bun.file(join(start, "still-writable")).text()).toBe("x");
    expect(await Bun.file(join(outside, "still-protected")).exists()).toBe(
      false,
    );
    expect(refusedCommand).toContain("The command didn't run");
    expect(await Bun.file(join(outside, "unprotected")).exists()).toBe(false);
    await writeFile(switches, previousSwitches);
    await app.instance.config.refreshSettings();
    expect((await limit(false))[0]).toBe(200);
    await app.instance.config.setPluginSwitch("sandbox", true);
    const [missing] = await tell(
      "folder0000",
      bash(`echo a > ${outside}/no-wrapper`),
    );
    expect(missing).toContain("The command didn't run");
    expect(await Bun.file(join(outside, "no-wrapper")).exists()).toBe(false);
    expect((await limit(false))[0]).toBe(200);
    await rm(nono);
    await tell(
      "folder0000",
      bash(`echo a > ${outside}/off`),
      write(join(outside, "off-file")),
    );
    expect(await Bun.file(join(outside, "off")).exists()).toBe(true);
    expect(await Bun.file(join(outside, "off-file")).exists()).toBe(true);
  } finally {
    await running.close();
    await app.instance.shutdown();
    await rm(root, { recursive: true, force: true });
    await rm(start, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    await rm(repository, { recursive: true, force: true });
  }
}, 120_000);
