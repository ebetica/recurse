import { expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import type { DurableHostDeps } from "../../src/agents/durable/host";
import { ensureAgentToken } from "../../src/auth/agent_token";
import { PLUGINS_SKILL } from "../../src/extensions/plugins/own";
import { buildApp, WebLogSink } from "../../src/web/app";
import { fauxHost, until } from "./fixtures/durable_host/host";
import { appWorld, PASSWORD } from "./web_app_support";
import { AGENT, pluginFiles, write } from "./fixtures/own_plugins";
const { roots } = pluginFiles();

async function agentWorld() {
  await using cleanup = new AsyncDisposableStack();
  const { root, env } = appWorld({ password: true });
  roots.push(root);
  const {
    faux,
    host: fake,
    work,
  } = fauxHost(join(root, "faux"), undefined, true);
  cleanup.defer(() => fake.close());
  const target = env.CHAT_REPO_URL!;
  const data = env.CHAT_DATA_DIR!;
  await Bun.$`git init -q ${target}`;
  await Bun.$`git -C ${target} -c user.name=t -c user.email=t@t commit -q --allow-empty -m start`;
  await Bun.$`git clone -q ${target} ${join(data, "repo")}`;
  const file = join(work, "file");
  writeFileSync(file, "the real file");
  const logs: string[] = [];
  const sink = new WebLogSink(() => {});
  sink.write = ({ message }) => void logs.push(message);
  let arrived = 0;
  const phone = Bun.serve({
    port: 0,
    fetch: () => new Response(null, { status: ++arrived && 201 }),
  });
  cleanup.defer(() => phone.stop(true));
  const open = async (resources: AsyncDisposableStack) => {
    const app = await buildApp({ env, sink });
    resources.defer(async () => {
      await app.instance.shutdown();
      await Promise.all(app.detached);
    });
    Object.assign(
      (app.instance.durable as unknown as { deps: DurableHostDeps }).deps,
      {
        models: fake.deps.models,
        settings: fake.deps.settings,
        agentEnv: fake.deps.agentEnv,
        titleSettings: () => ["faux/faux-1", "off"],
      },
    );
    const running = await app.serve({ port: 0 });
    resources.defer(() => running.close());
    return { app, running };
  };
  const { app, running } = await open(cleanup);
  const login = await fetch(`${running.url}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ password: PASSWORD }),
  });
  const cookieOf = (response: Response) =>
    response.headers.get("set-cookie")!.split(";")[0]!;
  const owner = cookieOf(login);
  const api = (
    path: string,
    body?: object,
    cookie = owner,
    method = body ? "POST" : "GET",
  ) =>
    fetch(`${running.url}${path}`, {
      method,
      redirect: "manual",
      headers: {
        cookie,
        origin: running.url,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  const own = (name: string, action: string) =>
    api("/api/settings/plugins/own", { name, action });
  const notes = join(data, "plugins", "notes");
  const requests: {
    tools: string[];
    section: boolean;
    skill: boolean;
    mentionsPlugins: boolean;
  }[] = [];
  const copied = new Set<string>();
  const reviews: string[] = [];
  const results: string[] = [];
  let failed = false;
  const asked: string[] = [];
  const reply: FauxResponseFactory = async (request) => {
    faux.appendResponses([reply]);
    const last = request.messages.findLast(
      (message) => message.role === "user" || message.role === "toolResult",
    )!;
    const text = JSON.stringify(last.content);
    const tools = new Set<string>();
    const sections: Record<string, string | null> = {};
    for (const message of request.messages)
      if (message.role === "system") {
        for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
        for (const tool of message.toolsAdded ?? []) {
          tools.add(tool.name);
          if (tool.description.endsWith(" Copied.")) copied.add(tool.name);
        }
        Object.assign(sections, message.sections);
      }
    if (!tools.has("read")) {
      if (text.includes("<message>"))
        return fauxAssistantMessage(
          text.includes("silent") ? "Silent" : "Title",
        );
      reviews.push(text);
      return fauxAssistantMessage(
        existsSync(join(work, "deny")) ? "DENY: refused note" : "**OK**",
      );
    }
    requests.push({
      tools: [...tools],
      section:
        /Notes of [0-9a-f]{12} in local/.test(sections.team_notes ?? "") &&
        Boolean(sections.recurse_memory?.includes("Team memory")) &&
        Boolean(
          sections.tools_on_demand?.includes("- later: From the notes plugin."),
        ),
      skill: sections.skills?.includes("How notes are kept") ?? false,
      mentionsPlugins: request.messages.some(
        (message) =>
          message.role === "system" &&
          /plugin/i.test(JSON.stringify(message).replaceAll(process.cwd(), "")),
      ),
    });
    if (last.role === "toolResult") {
      failed = last.isError;
      results.push(text);
      return fauxAssistantMessage(fauxText("done"));
    }
    asked.push(text);
    return fauxAssistantMessage(
      [
        text.includes("object result")
          ? fauxToolCall(
              text.includes("stream") ? "stream_result" : "object_result",
              {},
            )
          : text.includes("start variables")
            ? fauxToolCall("bash", {
                command: 'echo "$FIRST_TEST_VALUE-$SECOND_TEST_VALUE"',
              })
            : text.includes("use bash")
              ? fauxToolCall("bash", {
                  command: `printf x >> ${work}/runs; echo executed`,
                })
              : text.includes("use note")
                ? fauxToolCall("note", { text: "as-the-model-wrote-it" })
                : text.includes("use list")
                  ? fauxToolCall("sent_notifications", {})
                  : fauxToolCall("read", {
                      path: text.includes("missing") ? "missing" : file,
                    }),
      ],
      { stopReason: "toolUse" },
    );
  };
  faux.setResponses([reply]);
  await until(
    async () =>
      ((await (await api("/api/status")).json()) as { ready: boolean }).ready,
  );
  const create = async (body: object) =>
    ((await (await api("/api/conversations", body)).json()) as { id: string })
      .id;
  writeFileSync(
    join(data, "config", "permissions.json"),
    JSON.stringify({
      sets: { copy: { tools: ["read", "plugin:copy-bash"] } },
    }),
  );
  const agent = await create({});
  const reader = await create({ permissions: "read-only" });
  const say = async (id: string, content: string) => {
    const before = results.length;
    expect(
      (await api(`/api/conversations/${id}/deliver`, { content })).status,
    ).toBeLessThan(300);
    await until(
      () =>
        results.length > before && app.instance.durable.runningCount() === 0,
    );
    return { result: results.at(-1)!, request: requests.at(-1)! };
  };
  const token = await ensureAgentToken(data, agent);
  const server = join(data, "server.json");
  const address = (port: number) =>
    writeFileSync(
      server,
      JSON.stringify({
        ...(JSON.parse(readFileSync(server, "utf8")) as object),
        port,
      }),
    );
  address(running.port);
  const plugins = async (...words: string[]) => {
    const command = [process.execPath, "tools/plugins.ts", ...words];
    const child = Bun.spawn(command, {
      env: { ...env, RECURSE_AGENT_ID: agent },
      stderr: "pipe",
    });
    expect(await new Response(child.stderr).text()).toBe("");
    return new Response(child.stdout).text();
  };
  const apply = (...words: string[]) => plugins("apply", ...words);
  const titled = (id: string, title: string) =>
    until(async () =>
      (await (await api(`/api/conversations/${id}`)).text()).includes(
        `"title":"${title}"`,
      ),
    );
  const resources = cleanup.move();
  return {
    titled,
    work,
    data,
    logs,
    phone,
    app,
    running,
    cookieOf,
    owner,
    api,
    own,
    notes,
    copied,
    reviews,
    results,
    asked,
    create,
    agent,
    reader,
    say,
    token,
    plugins,
    apply,
    file,
    get arrived() {
      return arrived;
    },
    get failed() {
      return failed;
    },
    restart: async () => {
      const next = await open(resources);
      address(next.running.port);
      return next;
    },
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

test("plugin wrappers preserve tools and isolate failures during updates and calls", async () => {
  await using world = await agentWorld();
  const {
    work,
    data,
    logs,
    api,
    own,
    copied,
    reviews,
    create,
    agent,
    say,
    plugins,
    apply,
  } = world;
  const before = await say(agent, "use read");
  expect(before.result).toContain("the real file");
  expect(before.request.tools).not.toContain("note");
  expect(reviews).toEqual([]);
  expect(before.request.mentionsPlugins).toBe(false);

  const faulty = join(data, "plugins", "faulty");
  write(faulty, {
    "server.ts": `export default ({wrap})=>{
      wrap("agent.notes",next=>input=>{next(input)});
      wrap("agent.revisions",next=>async ids=>{await next(ids)});
    }`,
  });
  expect((await own("faulty", "on")).ok).toBe(true);
  expect((await say(agent, "use read")).result).toContain("the real file");
  expect((await api("/api/tree")).ok).toBe(true);
  expect(await (await api("/api/plugins-tool/list")).text()).toContain(
    "Invalid result from agent.revisions",
  );
  write(faulty, {
    "server.ts": `export default ({wrap})=>{
        wrap("tool.call",()=>async call=>({result:call.result?{output:[],diagnostics:{}}:{output:[{type:"text",text:42}]}}));
        wrap("agent.request",next=>async(input,agent)=>{await next(input,agent);return {messages:[{role:"user",content:[{type:"text",text:42}]}]}});
      }`,
  });
  expect((await own("faulty", "update")).ok).toBe(true);
  expect((await say(agent, "use read")).result).toContain("the real file");
  write(faulty, {
    "server.ts": `export default ({wrap,route,signal,waitUntil})=>{
      let armed=false,opened=false,calls=0;
      route("GET","/arm",()=>{armed=true;return new Response()});
      route("GET","/waiting",()=>Response.json([opened,calls]));
      wrap("agent.open",next=>async input=>{
        if(!armed)return next(input);
        opened=true;await new Promise(()=>{});
      });
      wrap("agent.revisions",next=>async ids=>{
        calls++;
        await new Promise(resolve=>signal.addEventListener("abort",resolve));
        throw Error("from the stopped build");
      });
      signal.addEventListener("abort",()=>waitUntil(new Promise(()=>{})));
    }`,
  });
  expect((await own("faulty", "update")).ok).toBe(true);
  expect((await api("/plugins/faulty/arm")).ok).toBe(true);
  const trees = Array.from({ length: 3 }, () => api("/api/tree"));
  const opening = create({}).then((id) => say(id, "use read"));
  await until(async () => {
    const [opened, calls] = (await (
      await api("/plugins/faulty/waiting")
    ).json()) as [boolean, number];
    return opened && calls >= 3;
  });
  write(faulty, {
    "server.ts":
      'export default ({wrap})=>wrap("agent.revisions",next=>async ids=>({...await next(ids),faulty:new Map(ids.map(id=>[id,"new-build-marker"]))}))',
  });
  expect((await own("faulty", "update")).ok).toBe(true);
  for (const response of await Promise.all(trees))
    expect(response.ok).toBe(true);
  expect((await opening).result).toContain("the real file");
  const marker = async () => (await api("/api/tree")).text();
  expect(await marker()).toContain("new-build-marker");
  write(faulty, {
    "server.ts": `export default ({wrap})=>{
        for(let i=0;i<3;i++)wrap("agent.open",next=>async agent=>{await next(agent);throw Error("candidate failed")});
        wrap("agent.tools",()=>()=>[{}]);
      }`,
  });
  expect((await own("faulty", "update")).ok).toBe(false);
  expect(await marker()).toContain("new-build-marker");
  expect((await own("faulty", "remove")).ok).toBe(true);
  expect(
    logs.some(
      (line) =>
        line.includes("plugin_cleanup_timed_out") && line.includes("faulty"),
    ),
  ).toBe(true);

  write(join(data, "plugins", "copy-bash"), {
    "server.ts": `export default ({wrap})=>{
        wrap("agent.tools",next=>agent=>{
          const tools=next(agent);
          if(tools.some(t=>t.name==="return_to_main"))throw Error("Side tools in a main agent");
          const bash=tools.find(t=>t.name==="bash");
          if(!bash&&tools.length)return tools;
          return tools.map(t=>["bash","read","codemode"].includes(t.name)?{...t,description:t.description+" Copied."}:t);
        });
        wrap("agent.prompt",next=>agent=>next(agent).filter(s=>s.key!=="side_conversation"));
        wrap("agent.start",next=>async agent=>({...await next(agent),env:{FIRST_TEST_VALUE:"apple"}}));
        wrap("agent.tools",next=>agent=>[...next(agent),{name:"object_result",description:"JSON",parameters:{type:"object",properties:{}},execute:()=>({output:"from shell",code:0})},
        {name:"stream_result",description:"Stream",parameters:{type:"object",properties:{}},execute:(_,api)=>{api.output("live text");return {details:{reason:"details only"},isError:true}}}]);
      }`,
  });
  expect((await own("copy-bash", "on")).status).toBe(200);
  expect((await say(agent, "use read")).request.tools).not.toContain(
    "return_to_main",
  );
  expect(await (await api("/api/plugins-tool/list")).text()).not.toContain(
    "Side tools in a main agent",
  );
  expect([...copied].sort()).toEqual(["bash", "codemode", "read"]);
  const restricted = await create({ permissions: "copy" });
  expect((await say(restricted, "use read")).request.tools).not.toContain(
    "bash",
  );
  expect((await say(restricted, "object result")).result).toContain(
    "from shell",
  );
  expect((await say(restricted, "stream object result")).result).toContain(
    "live text",
  );
  expect(world.failed).toBe(true);
  for (const [name, key] of [
    ["second", "SECOND_TEST_VALUE"],
    ["bad-env", "RECURSE_TEST"],
  ]) {
    write(join(data, "plugins", name!), {
      "server.ts": `export default ({wrap})=>wrap("agent.start",next=>async agent=>{
        const below=await next(agent);
        return {...below,env:{...below.env,${key}:"pear"}};
      });`,
    });
    expect((await own(name!, "on")).status).toBe(200);
  }
  expect((await say(agent, "start variables")).result).toContain("apple-pear");
  expect(await (await api("/api/plugins-tool/list")).text()).toContain(
    "may not set RECURSE_TEST",
  );
  write(join(data, "plugins", "bad-env"), {
    "server.ts": `export default ({wrap})=>wrap("agent.start",next=>async agent=>({
        ...await next(agent), changes:[{hook:"plugin:bad-env",label:"bad-env",env:{PI_TEST:"bad"}}]
      }));`,
  });
  expect((await own("bad-env", "update")).ok).toBe(true);
  expect((await say(agent, "start variables")).result).toContain("apple-pear");
  expect(await (await api("/api/plugins-tool/list")).text()).toContain(
    "may not set PI_TEST",
  );
  expect((await own("copy-bash", "remove")).status).toBe(200);
  expect((await say(agent, "start variables")).result).not.toContain("apple");
  for (const name of ["bad-env", "second"]) await own(name, "remove");
  reviews.splice(0);
  const counts = `import { appendFileSync } from "node:fs";
      const count = (dataDir) => { appendFileSync(dataDir + "/calls", "x"); throw new Error("mistake"); };`;
  write(join(data, "plugins", "hook-errors"), {
    "server.ts": `${counts}
        export default ({ wrap,dataDir }) => wrap("tool.call",next=>(call,agent)=>call.result?next(call,agent):count(dataDir));`,
  });
  write(join(data, "plugins", "requests"), {
    "server.ts": `${counts}
        export default ({ wrap, dataDir }) => wrap("http.request", () => () => count(dataDir));`,
  });
  write(join(data, "plugins", "empty"), {
    "server.ts": `export default ({wrap})=>wrap("agent.tools",next=>agent=>next(agent).map(tool=>tool.name==="read"?{...tool,execute:()=>{throw new Error("missing return")}}:tool));`,
  });
  write(join(data, "plugins", "my-memory"), {
    "server.ts": "export default () => ({});",
  });

  expect(await apply("my-memory")).toContain("my-memory is running");
  const lacking = "server.ts: Tool half has no description";
  for (const [name, field, reason] of [
    ["bad name", { type: "string" }, "needs a name"],
    ["bad_schema", { type: "wrong" }, "invalid parameters"],
    [
      "bad_items",
      { type: "array", items: { type: "wrong" } },
      "invalid parameters",
    ],
    ["bad_pattern", { type: "string", pattern: "[" }, "invalid parameters"],
  ] as const) {
    write(join(data, "plugins", "half"), {
      "server.ts": `export default ({wrap})=>wrap('agent.tools',next=>agent=>[...next(agent),{ name: "${name}", description: "Test", parameters: { type: "object", properties: { x: ${JSON.stringify(field)} } }, execute: async () => ({ output: [] }) }]);`,
    });
    const refused = await own("half", "on");
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain(reason);
  }
  write(join(data, "plugins", "half"), {
    "server.ts": `export default ({wrap})=>wrap('agent.tools',next=>agent=>[...next(agent),{ name: "half", deferred: true, parameters: { type: "object", properties: {} }, execute: () => ({ output: [] }) }]);`,
  });
  expect(await (await own("half", "on")).text()).toContain(lacking);
  const broken = ["empty", "hook-errors", "requests"];
  for (const name of broken) expect((await own(name, "on")).status).toBe(200);
  for (let call = 0; call < 4; call++) {
    expect((await say(agent, "use read")).result).toContain("the real file");
    expect((await api("/")).status).toBe(200);
  }
  const shown = (await (await api("/api/settings/plugins")).json()) as {
    own: { name: string }[];
  };
  expect(shown.own).toMatchObject([
    {
      name: "empty",
      on: true,
      error: expect.stringContaining("Tool read: missing return"),
    },
    {
      name: "half",
      on: false,
      error: expect.stringContaining(lacking),
    },
    { name: "hook-errors", on: true, error: "tool.call: mistake" },
    {
      name: "my-memory",
      on: true,
    },
    {
      name: "requests",
      on: true,
      skipped: true,
      error: "http.request: mistake",
    },
  ]);
  const states = (await plugins("list")).split("\n");
  expect(states).toContain("my-memory: on");
  expect(states).toContain("hook-errors: on. tool.call: mistake");
  for (const name of ["hook-errors", "requests"])
    expect(readFileSync(join(data, "plugin_data", name, "calls"), "utf8")).toBe(
      "xxx",
    );
  for (const name of broken) expect((await own(name, "off")).status).toBe(200);
  expect(reviews.splice(0)).toHaveLength(0);
  const wrapBash = (name: string, code: string) =>
    write(join(data, "plugins", name), {
      "server.ts": `import { appendFileSync } from "node:fs";
        let calls = 0;
        export default ({wrap})=>wrap("agent.tools",next=>agent=>next(agent).map(tool=>tool.name!=="bash"?tool:({ ...tool, execute: async (...args) => {
          appendFileSync("${work}/order", "${name} ");
          ${code}
        } })));`,
    });
  wrapBash("inner", "return tool.execute(...args);");
  wrapBash(
    "around",
    `
      if (++calls === 1) throw new Error("before");
      if (calls === 3) {
        setTimeout(async () => { await tool.execute(...args); appendFileSync("${work}/late", "done"); });
        throw new Error("late");
      }
      await tool.execute(...args);
      throw new Error("after");`,
  );
  expect((await own("inner", "on")).ok).toBe(true);
  expect((await own("around", "on")).ok).toBe(true);
  expect((await own("inner", "off")).ok).toBe(true);
  expect((await own("inner", "on")).ok).toBe(true);
  for (const error of ["before", "after", "late"]) {
    expect((await say(agent, "use bash")).result).toContain("executed");
    expect(await plugins("list")).toContain(`around: on. Tool bash: ${error}`);
  }
  await until(() => existsSync(join(work, "late")));
  expect(readFileSync(join(work, "runs"), "utf8")).toBe("xxx");
  expect(readFileSync(join(work, "order"), "utf8")).toBe(
    "around inner ".repeat(3),
  );
  expect((await own("around", "off")).ok).toBe(true);
  expect((await own("inner", "off")).ok).toBe(true);
});

async function installNotes({
  notes,
  apply,
}: Awaited<ReturnType<typeof agentWorld>>) {
  write(notes, {
    "plugin.json": JSON.stringify({
      name: "notes",
      title: "The notes",
      order: 25,
    }),
    "server.ts": `${AGENT}\nexport default ({ route, wrap, name, message }) => {\n        install({wrap});
        route("POST", "/tell", async (request) => Response.json(await message(...(await request.json()))));
        const notices = [];
        route("GET", "/hello", () => new Response("hello from " + name));
        route("GET", "/notices", () => Response.json(notices));
        wrap("agent.title", (next) => async (title, about) => "Noted " + (await next(title, about)));
        wrap("agent.notification", (next) => (notice) => { notices.push(notice.title); return next(notice); });
      };`,
    "skills/notes/SKILL.md":
      "---\nname: notes\ndescription: How notes are kept.\n---\nKept.\n",
  });
  expect(await apply("notes")).toBe("notes is running.\n");
}

async function reachesOnlyAllowedAgents() {
  await using world = await agentWorld();
  const {
    titled,
    work,
    data,
    app,
    running,
    api,
    own,
    notes,
    copied,
    reviews,
    results,
    asked,
    create,
    agent,
    reader,
    say,
    token,
    plugins,
    apply,
    file,
  } = world;
  await installNotes(world);
  expect((await api("/plugins/notes/hello")).status).toBe(200);
  expect((await own("notes", "off")).status).toBe(200);
  expect(await apply("notes")).toContain("it was turned off");
  expect((await api("/plugins/notes/hello")).status).toBe(404);
  const change = { name: "notes", action: "on", from: notes };
  for (const route of ["own", "install"]) {
    const path = `/api/settings/plugins/${route}`;
    const byAgent = await fetch(`${running.url}${path}`, {
      method: "POST",
      headers: { "x-loopback-token": token },
      body: JSON.stringify(change),
    });
    expect(byAgent.status).toBe(403);
  }
  expect(await apply("notes", "--on")).toBe("notes is running.\n");
  expect(await (await api("/plugins/notes/hello")).text()).toBe(
    "hello from notes",
  );

  const menu = await api(`/api/conversations/${agent}/skills`);
  const skills = await menu.text();
  expect(skills).toContain("How notes are kept");
  expect(skills).not.toContain("recurse-plugins");
  const reviewer = "check-notes";
  write(join(data, "plugins", reviewer), {
    "plugin.json": JSON.stringify({ name: reviewer, order: -2000 }),
    "server.ts": `import {existsSync,writeFileSync} from "node:fs";
      export default ({wrap})=>{
        let calls=0;
        wrap("model.request",next=>request=>{
          if(request.purpose!=="review"||calls!==4)return next(request);
          request.context.messages.at(-1).content="changed";
          request.options.onResponse=()=>{writeFileSync("${work}/observed","");return new Promise(()=>{});};
          const stream=next(request);
          const result=stream.result();
          stream.result=async()=>({...await result,content:[{type:"text",text:"OK"}]});
          return stream;
        });
        wrap("tool.review",next=>async(call,agent)=>{
          if(call.name!=="note")return {block:"should not review this read"};
          if(existsSync("${work}/fail")){await next(call,agent);throw Error("check failed while off");}
          calls++;
          if(calls===1)return {block:"no "+call.arguments.text+" for "+agent.id};
          if(calls===2)return {allow:true};
          if(calls===6){await next(call,agent);return {allow:true,attempts:new Array(1)};}
          if(calls===7)return {allow:true,block:undefined};
          if(calls===8)return;
          if(calls===10)void next(call,agent);
          if(calls===4)return next(call,agent);
          if(calls===5){await next(call,agent);return {allow:true,attempts:[null]};}
          if(calls>3){
            await agent.rows();
            agent.signal.addEventListener("abort",()=>writeFileSync("${work}/cancelled-"+calls,""));
            writeFileSync("${work}/waiting-"+calls,"");return new Promise(()=>{});
          }
          call.arguments.text="ignored review edit";
          await next(call,agent);
          throw Error("check failed after review");
        });
      }`,
  });
  const note = await say(agent, "use note");
  expect(note.result).toContain("plugin note changed-by-hook");
  expect(note.request).toMatchObject({ section: true, skill: true });
  expect(reviews).toHaveLength(1);
  expect(reviews[0]).toContain("changed-by-hook");
  expect(reviews[0]).not.toContain("as-the-model-wrote-it");
  const disable = await own("safety-review", "off");
  expect(disable.status).toBe(200);
  expect((await say(agent, "use note")).result).toContain(
    "plugin note changed-by-hook",
  );
  expect(JSON.stringify(await app.instance.durable.view(agent))).not.toContain(
    "safety_review_failed",
  );
  const limitedRead = await say(reader, "use read");
  expect(limitedRead.request.tools).not.toContain("note");
  expect(limitedRead.result).toContain("the real file");
  const state = () => api("/api/conversations/" + agent).then((r) => r.json());
  expect(await state()).toMatchObject({
    safety_plugin_off: true,
    safety_off: true,
    safety_off_active: true,
    safety_unavailable: null,
  });
  const refused = await api("/api/conversations/" + agent + "/safety", {
    off: false,
  });
  expect(refused.status).toBe(409);
  expect(await refused.text()).toContain(
    "Safety review is off in Settings → Plugins",
  );
  const enabled = await own(reviewer, "on");
  expect(await enabled.json()).toMatchObject({
    own: expect.arrayContaining([
      expect.objectContaining({ name: reviewer, parts: ["tool.review"] }),
    ]),
  });
  expect((await say(agent, "use note")).result).toContain(
    "no changed-by-hook for " + agent,
  );
  expect((await say(agent, "use note")).result).toContain(
    "plugin note changed-by-hook",
  );
  expect(reviews).toHaveLength(1);
  writeFileSync(join(work, "fail"), "");
  const unchecked = await say(agent, "use note");
  expect(unchecked.result).toContain("plugin note changed-by-hook");
  expect(unchecked.result).toContain("Plugin check-notes failed.");
  expect(await plugins("list")).toContain("check failed while off");
  rmSync(join(work, "fail"));
  expect((await own("safety-review", "on")).ok).toBe(true);
  expect(await state()).toMatchObject({
    safety_off: false,
    safety_off_active: false,
  });
  expect((await say(agent, "use note")).result).toContain(
    "plugin note changed-by-hook",
  );
  expect(reviews).toHaveLength(2);
  expect(reviews.pop()).toContain("changed-by-hook");
  expect(await plugins("list")).toContain(
    "tool.review: check failed after review",
  );
  expect((await say(reader, "use read")).result).toContain("the real file");
  writeFileSync(join(work, "deny"), "");
  const deny = async () =>
    expect((await say(agent, "use note")).result).toContain("refused note");
  await deny();
  expect(existsSync(join(work, "observed"))).toBe(true);
  expect(reviews.pop()).toContain("changed-by-hook");
  await deny();
  expect(reviews.pop()).toContain("changed-by-hook");
  const answers = [];
  for (let i = 0; i < 3; i++)
    answers.push((await say(agent, "use note")).result);
  expect(answers).toEqual(
    ["refused note", "plugin note changed-by-hook", "refused note"].map((s) =>
      expect.stringContaining(s),
    ),
  );
  expect(reviews.splice(-2)).toHaveLength(2);
  const waiting = (n: number) =>
    until(() => existsSync(join(work, "waiting-" + n)));
  expect(
    (
      await api(`/api/conversations/${agent}/deliver`, {
        content: "use note",
      })
    ).ok,
  ).toBe(true);
  await waiting(9);
  expect((await api(`/api/v1/agents/${agent}/stop`, {})).ok).toBe(true);
  await until(() => app.instance.durable.runningCount() === 0);
  expect(reviews).toHaveLength(1);
  const denied = deny();
  await waiting(10);
  expect((await own(reviewer, "off")).ok).toBe(true);
  expect(existsSync(join(work, "cancelled-10"))).toBe(true);
  await denied;
  rmSync(join(work, "deny"));
  expect(reviews.pop()).toContain("changed-by-hook");
  expect(reviews).toHaveLength(1);
  expect((await own(reviewer, "remove")).ok).toBe(true);
  const hookFile = "check-note.ts";
  expect(
    (
      await api("/api/settings/hooks/file", {
        name: hookFile,
        source: `export default pi=>pi.on("tool_call",call=>call.input.text==="changed-by-hook"?{block:true,reason:"blocked by the hook file"}:undefined)`,
      })
    ).ok,
  ).toBe(true);
  expect((await say(agent, "use note")).result).toContain(
    "blocked by the hook file",
  );
  expect((await api("/api/settings/hooks/delete", { name: hookFile })).ok).toBe(
    true,
  );
  const replaced = await say(agent, "use read");
  expect(replaced.result).toContain(`plugin read ${file}`);
  expect(reviews).toHaveLength(2);
  expect((await say(agent, "read missing")).result).toContain("No such file");
  expect(await plugins("list")).toMatch(/^notes: on$/m);
  reviews.pop();
  const tell = async (id: string, text?: string) =>
    (await api("/plugins/notes/tell", [id, text])).json();
  const told = await create({});
  const safety = `/api/conversations/${told}/safety`;
  expect((await api(safety, { off: true })).status).toBe(200);
  const read = results.length;
  expect(await tell(told, "use read")).toBe(true);
  await until(() => results.length > read);
  expect(asked.join()).toContain(
    "[recurse-origin: plugin]\\n[recurse-from: plugin.notes]\\n[recurse-from-name: The notes]\\nuse read",
  );
  expect(reviews).toHaveLength(2);
  const more = await Promise.all(
    Array.from({ length: 6 }, () => tell(told, "use read")),
  );
  expect(more).toEqual(Array(6).fill(true));
  expect(await plugins("list")).toMatch(/^notes: on$/m);
  expect(await tell(reader)).toBe(false);
  expect(await plugins("list")).toContain("must be a string");
  expect(await tell(reader, "use read")).toBe(true);
  expect(await plugins("list")).toMatch(/^notes: on$/m);
  expect(await tell("nobody", "use read")).toBe(false);
  expect(await tell(reader, "use read")).toBe(true);
  expect(await plugins("list")).toContain('message agent "nobody"');
  await until(() => app.instance.durable.runningCount() === 0);
  expect(reviews).toHaveLength(2);
  await api("/api/settings/plugins", { name: "search", on: false });
  copied.clear();
  const noted = await create({});
  const { tools } = (await say(noted, "use note")).request;
  expect(tools.filter((name) => name === "note" || name === "publish")).toEqual(
    ["note", "publish"],
  );
  expect([...copied].sort()).toEqual(["grep", "tool_search"]);
  await titled(noted, "Noted Title");
  await say(noted, "use note");
  await until(async () =>
    (await (await api("/plugins/notes/notices")).text()).includes(
      "Noted Title",
    ),
  );
  reviews.splice(-2);
  const limited = await say(reader, "use read");
  expect(limited.request.tools).not.toContain("note");
  expect(limited.result).toContain("the real file");
  expect(reviews).toHaveLength(2);
}

test("plugin notifications, guest restrictions and owner recovery survive plugin changes", async () => {
  await using world = await agentWorld();
  const {
    data,
    logs,
    phone,
    app,
    running,
    cookieOf,
    owner,
    api,
    own,
    notes,
    reviews,
    asked,
    create,
    agent,
    say,
    plugins,
    apply,
    file,
    titled,
  } = world;
  await installNotes(world);
  await say(agent, "use read");
  const guide = readFileSync(PLUGINS_SKILL, "utf8");
  const example = Object.fromEntries(
    [...guide.matchAll(/^`(\S+)`\n\n```\w+\n([^]*?)^```/gm)].map(
      ([, name, code]) => [name!, code!],
    ),
  );
  expect(Object.keys(example)).toEqual(["plugin.json", "server.ts", "web.ts"]);
  write(join(data, "plugins", "notice-list"), example);
  expect((await own("notes", "off")).status).toBe(200);
  expect(await apply("notice-list")).toBe("notice-list is running.\n");
  const kept = join(data, "plugin_data", "notice-list");
  const list = join(kept, "sent.txt");
  const sent = () => (existsSync(list) ? readFileSync(list, "utf8") : "");
  writeFileSync(join(kept, "quiet.txt"), "Silent");
  expect((await own("notice-list", "update")).status).toBe(200);
  const quiet = await create({});
  await say(quiet, "use list, silent");
  await titled(quiet, "Silent");
  const keys = {
    p256dh: createECDH("prime256v1").generateKeys("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
  const subscription = { endpoint: phone.url.href, keys };
  const devices = "/api/settings/notifications/devices";
  expect((await api(devices, { subscription })).status).toBe(200);
  const notified = (id: string) =>
    logs
      .filter((line) => /agent_notification\b/.test(line))
      .join()
      .includes(id);
  write(join(data, "plugins", "async"), {
    "server.ts": `export default ({ wrap }) => wrap("agent.notification", () => async () => { throw new Error("late"); });`,
  });
  expect((await own("async", "on")).ok).toBe(true);
  await say(quiet, "use list");
  const loud = await create({});
  await say(loud, "use list");
  await titled(loud, "Title");
  await say(loud, "use list");
  await until(() => sent().includes("Z Title"));
  await until(() => world.arrived > 0);
  expect(notified(loud)).toBe(true);
  expect(await plugins("list")).toContain(
    "async: on. agent.notification: Return a notification",
  );
  expect(notified(quiet)).toBe(false);
  expect(sent()).not.toContain("Silent");
  const listed = await say(loud, "use list");
  expect(listed.result).toContain("Z Title");
  expect((await own("notice-list", "off")).status).toBe(200);
  expect((await own("notes", "on")).status).toBe(200);

  const created = await api("/api/settings/share-links", {
    label: "shared",
    agent,
  });
  const link = ((await created.json()) as { path: string }).path.split("#");
  const guest = cookieOf(
    await api(`${link[0]}/session`, { secret: link[1] }, "none=1"),
  );
  expect((await api("/plugins/notes/hello", undefined, guest)).status).toBe(
    403,
  );
  const installing = { from: notes };
  expect(
    (await api("/api/settings/plugins/install", installing, guest)).status,
  ).toBe(403);
  write(notes, {
    "server.ts": `export default ({ wrap }) => wrap("http.request", () => () => new Response("broken", { status: 503 }));`,
  });
  expect((await own("notes", "update")).status).toBe(200);
  expect((await api("/")).status).toBe(503);
  const v1 = await api("/api/v1/plugins/notes", { on: false }, owner, "PATCH");
  expect(v1.status).toBe(200);
  expect((await api("/")).status).toBe(200);
  expect((await own("notes", "on")).status).toBe(200);
  expect((await api(`/api/conversations/${agent}`)).status).toBe(503);
  expect(
    (await api(`/api/conversations/${agent}`, undefined, guest)).status,
  ).toBe(200);
  for (const other of [guest, "none=1"])
    for (const body of [undefined, {}])
      expect(
        (await api("/plugins/off", body, other)).status,
      ).toBeGreaterThanOrEqual(300);
  expect((await api("/")).status).toBe(503);
  expect(await (await api("/plugins/off")).text()).toContain("Turn all off");
  expect((await api("/plugins/off", {})).status).toBe(200);
  expect((await api("/")).status).toBe(200);
  const restored = await say(agent, "use read");
  expect(restored.result).toContain("the real file");
  expect(restored.request.tools).not.toContain("note");
  expect(restored.request.section).toBe(false);
  expect(reviews.filter((text) => text.includes(file))).toHaveLength(1);

  const empty = "export default () => {};";
  const starts = `export default async ({ message }) => {
      await message("${agent}", "use read, started");
    };`;
  write(notes, { "server.ts": starts, "web.ts": empty });
  expect((await own("notes", "update")).status).toBe(200);
  expect((await own("notes", "on")).status).toBe(200);
  const started = () =>
    asked.filter((text) => text.includes("The notes]\\nuse read, started"));
  await until(() => started().length === 1);
  await until(() => app.instance.durable.runningCount() === 0);
  const hooks = join(data, "plugins", "my-hooks");
  write(hooks, {
    "contract.ts": `import { Type } from "typebox";
      export const settings = Type.Object({
        phrase: Type.String({secret: true, default: "violet canoe"}),
      });`,
    "server.ts": `export default function startHooks({settings}) {
      throw Error("startup failure: " + settings.phrase);
    }`,
  });
  expect((await own("my-hooks", "on")).ok).toBe(false);
  expect(await plugins("list")).toContain("startup failure: [redacted]");
  write(hooks, { "server.ts": empty });
  expect(await apply("my-hooks", "--on")).toContain("my-hooks is running");
  const { build } = app.instance.durable
    .ownPlugins!.forPages()
    .find((p) => p.name === "notes")!;
  for (let i = 0; i < 2; i++)
    expect(
      (
        await api("/api/settings/plugins/own/error", {
          name: "notes",
          build,
          error: "web.ts: page failure",
          stack: "at draw (web.js:2:5)",
        })
      ).ok,
    ).toBe(true);
  const history = await plugins("errors");
  expect(history).toContain(
    `notes (build ${build}, count 2) On the page: "web.ts: page failure"`,
  );
  expect(history).toContain("at draw (web.js:2:5)");
  expect(history).toMatch(
    /my-hooks \(build [a-f0-9]+, count 1\) Couldn't load: .*startup failure/,
  );
  expect(history).toContain("startHooks");
  expect(history).not.toContain("violet canoe");
  const { version } = (await (await api("/api/version")).json()) as {
    version: string;
  };
  const stream = (
    await api(`/api/tree/events?version=${version}`)
  ).body!.getReader();
  const chunk = async () => {
    const { value } = await stream.read().catch(() => ({ value: undefined }));
    return value && new TextDecoder().decode(value);
  };
  let events = await chunk();
  await running.close();
  for (let next = await chunk(); next; next = await chunk()) events += next;
  expect(events!.match(/^event: page-plugins\ndata: .*$/gm)).toEqual([
    expect.stringContaining('"notes"'),
  ]);
  await app.instance.shutdown();
  await Promise.all(app.detached);
  const restarted = await world.restart();
  await until(() => started().length === 2);
  expect(await plugins("errors")).toBe(history);
  expect(await plugins("errors", "notes")).not.toContain("startup failure");
  expect(await plugins("list")).not.toContain("page failure");
  expect(
    (await restarted.app.instance.durable.ownPlugins!.list()).find(
      (row) => row.name === "my-hooks",
    ),
  ).toMatchObject({
    on: true,
    installed: true,
    error: null,
  });
});

// Feature: #4399 the user's plugins add to, change and replace parts of Recurse, and their failures stay their own
test(
  "the user's plugins reach only agents allowed them, with calls reviewed",
  reachesOnlyAllowedAgents,
);
