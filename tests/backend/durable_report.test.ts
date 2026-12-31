import { afterEach, expect, test } from "bun:test";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type AssistantMessage,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ReportDoc } from "../../src/agents/durable/report";
import { DurableHost } from "../../src/agents/durable/host";
import { held, switchoverWorld, until } from "./fixtures/durable_host/host";
import {
  buildFaux,
  ready,
  reviewOff,
  world,
  closeInstances,
} from "./fixtures/instance/world";

afterEach(closeInstances);

// Regression: #3081 Report-cursor hydration does not replay earlier advances.
test("report cursor retains a bounded latest snapshot after repeated advances", async () => {
  const world = await switchoverWorld();
  const cid = "report-cursor";
  const host = world.instance.durable;
  const deliver = host.deps.report!;
  let hold = false;
  host.deps.report = (cid, report) =>
    hold ? Promise.resolve("hold") : deliver(cid, report);
  try {
    await world.instance.conversations.save({
      id: cid,
      backend: "durable",
      model: "recurse-test/scripted",
      effort: "off",
      workdir: world.root,
      status: "idle",
    });
    await host.send(cid, "Report the public cursor fixture.", "report:first");
    await until(() => host.runningCount() === 0);
    const opened = await host.open(cid);
    await opened.reporter!.kick();
    const first = await opened.harness.snapshot(
      ReportDoc,
      opened.conversation.id,
      context,
    );
    let last = first!.after;
    for (let i = 0; i < 32; i++) {
      const note = await opened.conversation.submit(
        {
          type: "write",
          requestId: `report:note:${i}`,
          entry: {
            kind: "recurse.note",
            model: [
              {
                role: "user",
                content: `Public report note ${i}.`,
                timestamp: Date.now(),
              },
            ],
          },
        },
        context,
      );
      await note.wait(context);
      await opened.reporter!.kick();
      last = Number(note.id);
    }
    const record = await opened.storage.findDocument(
      {
        kind: ReportDoc.definition.kind,
        scope: { kind: "conversation", conversationId: opened.conversation.id },
      },
      "current",
      context,
    );
    const stored = await opened.storage.document(
      record!.id,
      "current",
      context,
    );
    expect(world.requests.length).toBeGreaterThan(0);
    expect(stored!.value).toEqual({
      generation: first!.generation,
      after: last,
    });
    expect(stored!.deltasSinceBase).toBe(0);
    hold = true;
    await host.send(cid, "Retain this report across restart.", "report:held");
    await until(() => host.runningCount() === 0);
    await opened.reporter!.kick();
    expect(opened.reporter!.caughtUp).toBe(false);
    await host.close();
    const delivered: string[] = [];
    const recovered = new DurableHost({
      ...host.deps,
      report: async (_cid, report) => {
        delivered.push(report.requestId!);
        return "done";
      },
    });
    try {
      await recovered.openLive();
      expect(
        [...recovered.owners.keys()].filter((id) => recovered.hasSession(id)),
      ).toEqual([cid]);
      const active = await recovered.open(cid);
      await active.reporter!.kick();
      expect(delivered).toEqual(["report:held"]);
      const note = await active.conversation.submit(
        {
          type: "write",
          entry: { kind: "recurse.note", data: { text: "display only" } },
        },
        context,
      );
      await note.wait(context);
    } finally {
      await recovered.close();
    }
    const idle = new DurableHost(host.deps);
    try {
      await idle.openLive();
      expect(
        [...idle.owners.keys()].filter((id) => idle.hasSession(id)),
      ).toEqual([]);
    } finally {
      await idle.close();
    }
  } finally {
    await world.close();
  }
}, 30_000);

// Regression: #4241 a grandchild waiting hours on its own shell held its parent's report. (also Feature #2867 a child's report waits for its working subagents and wakes the parent once.)
test("a child's report waits while its subagents work, then wakes the parent once", async () => {
  const { env } = world();
  const { instance: initial, faux, logs, rebuild } = await buildFaux(env);
  const gates = new Map<string, ReturnType<typeof held>>();
  const gate = (
    name: string,
    answer: AssistantMessage = fauxAssistantMessage(`${name} done`),
  ) => {
    const step = held(answer);
    gates.set(name, step);
    return step;
  };
  const text = (message: any): string =>
    typeof message?.content === "string"
      ? message.content
      : (message?.content ?? []).map((p: any) => p.text ?? "").join("");
  const respond: FauxResponseStep = (context, ...rest) => {
    const last = text(
      [...context.messages].reverse().find((m) => m.role === "user"),
    );
    const waiting = /^WAIT-(\w+)$/m.exec(last)?.[1];
    const tail = context.messages.at(-1);
    if (tail?.role === "toolResult")
      return tail.toolName === "bash" && waiting
        ? gates.get(waiting)!.step(context, ...rest)
        : fauxAssistantMessage("shell left running");
    const name = /HOLD-(\w+)/.exec(last)?.[1];
    if (name) return gates.get(name)!.step(context, ...rest);
    if (last.includes("SHELL") || waiting)
      return fauxAssistantMessage(
        fauxToolCall("bash", { command: "sleep 600", background: true }),
        { stopReason: "toolUse" },
      );
    return fauxAssistantMessage("child reply");
  };
  faux.setResponses(Array.from({ length: 200 }, () => respond));
  let instance = initial;
  await ready(instance);
  const family = async (name: string) => {
    const create = (title: string, parent?: string) =>
      instance.create
        .create({ title: `${name} ${title}`, parent })
        .then((conv) => String(conv.id));
    const parent = await create("parent");
    const child = await create("child", parent);
    return { parent, child, grandchild: await create("grandchild", child) };
  };
  const send = (cid: string, message: string, sender: string | null) =>
    instance.delivery.deliver(cid, message, {
      origin: sender === null ? "operator" : "agent",
      sender,
    });
  const reports = async (parent: string, child: string) =>
    ((await instance.durable.view(parent, { limit: 200 })).blocks as any[])
      .filter((block) => block.role === "user" && block.sender === child)
      .map((block) => block.text.replace(/^(\[recurse-[^\n]*\n)+/, ""));
  const heldLog = (child: string, from = 0) =>
    logs
      .slice(from)
      .some(
        (line) =>
          line.includes("event=durable_report_held") &&
          line.includes(`cid=${child}`),
      );
  const quiet = async (...cids: string[]) => {
    for (const cid of cids) {
      const conv = instance.conversations.load(cid);
      if (conv && !conv.reap_deferred)
        await (await instance.durable.open(cid)).reporter?.kick();
    }
    return instance.durable.runningCount() === 0;
  };
  const onlyReport = async (f: Awaited<ReturnType<typeof family>>) => {
    await until(async () => (await reports(f.parent, f.child)).length > 0);
    await until(() => quiet(f.parent, f.child, f.grandchild));
    const sent = await reports(f.parent, f.child);
    expect(sent).toHaveLength(1);
    return sent[0];
  };
  const afterGrandchild =
    "(turn started by an agent message; received 1 from you; 1 earlier turn ended)\nchild reply";
  try {
    const a = await family("finish");
    const [g1, c1] = [gate("g1"), gate("c1")];
    await send(a.grandchild, "HOLD-g1", a.child);
    await g1.started;
    await send(a.child, "HOLD-c1", a.parent);
    await c1.started;
    await send(a.child, "user steer", null);
    await send(a.child, "sibling note", "outsider");
    await send(a.child, "parent follow-up", a.parent);
    c1.release();
    await until(() => heldLog(a.child));
    expect(await reports(a.parent, a.child)).toEqual([]);
    g1.release();
    expect(await onlyReport(a)).toBe(
      "(turn started by an agent message; received 1 from the user, 2 from you, 1 agent; 1 earlier turn ended)\nchild reply",
    );

    const p = await family("app");
    const fromApp = (message: string) =>
      instance.delivery.deliver(p.child, message, {
        origin: "app",
        sender: "app.lunch",
        senderTitle: "Lunch picker",
      });
    await fromApp("HOLD-app");
    await gate("app").started;
    await fromApp("second choice");
    gates.get("app")!.release();
    expect(await onlyReport(p)).toBe(
      "(turn started by an App message; received 1 App)\nchild reply",
    );

    for (const end of ["error", "abort", "delete"] as const) {
      const f = await family(end);
      const g = gate(
        end,
        end === "error"
          ? fauxAssistantMessage("", {
              stopReason: "error",
              errorMessage: "400: OpenAI API error (401) for alice@example.com",
            })
          : undefined,
      );
      await send(f.grandchild, `HOLD-${end}`, f.child);
      await g.started;
      await send(f.child, "report back", f.parent);
      await until(() => heldLog(f.child));
      expect(await reports(f.parent, f.child)).toEqual([]);
      if (end === "error") g.release();
      if (end === "abort")
        expect(await instance.durable.stop(f.grandchild)).toBe(true);
      if (end === "delete") await instance.reap.requestReap(f.grandchild, null);
      expect(await onlyReport(f)).toBe(afterGrandchild);
      if (end === "error") {
        const [failure] = await reports(f.child, f.grandchild);
        expect(failure).toContain(
          "rejected the API key. Check it in Settings.",
        );
        expect(failure).not.toContain("alice@example.com");
      }
    }

    const s = await family("shell");
    await reviewOff(instance, s.grandchild);
    await send(s.grandchild, "SHELL", s.child);
    expect(await onlyReport(s)).toBe(
      "(turn started by an agent message)\nchild reply",
    );
    expect(instance.durable.shells(s.grandchild).active_count).toBe(1);
    expect(heldLog(s.child)).toBe(false);

    const shellConfig = instance.durable.deps.shellConfig;
    for (const [hours, held] of [
      [1, false],
      [0.25, true],
    ] as const) {
      const name = held ? "short" : "long";
      const w = await family(`wait ${name}`);
      await reviewOff(instance, w.grandchild);
      instance.durable.deps.shellConfig = {
        ...shellConfig,
        scheduleSeconds: [hours * 3600],
      };
      const waitCall = gate(
        name,
        fauxAssistantMessage(fauxToolCall("wait", {}), {
          stopReason: "toolUse",
        }),
      );
      await send(w.grandchild, `WAIT-${name}`, w.child);
      await waitCall.started;
      await send(w.child, "report back", w.parent);
      await until(() => heldLog(w.child));
      expect(await reports(w.parent, w.child)).toEqual([]);
      waitCall.release();
      await until(async () =>
        (
          (await instance.durable.view(w.grandchild, { limit: 200 }))
            .blocks as any[]
        ).some((block) => block.name === "wait" && block.running),
      );
      if (held) {
        const from = logs.length;
        await send(w.child, "report again", w.parent);
        await until(() => heldLog(w.child, from));
        expect(await reports(w.parent, w.child)).toEqual([]);
      } else {
        await until(async () => (await reports(w.parent, w.child)).length > 0);
        expect(instance.durable.reportHolds.settled(w.grandchild)).toBe(false);
      }
      await send(w.grandchild, "stop waiting", w.child);
      await until(() => quiet(w.parent, w.child, w.grandchild));
      expect(await reports(w.parent, w.child)).toEqual(
        held
          ? [
              "(turn started by an agent message; received 2 from you; 2 earlier turns ended)\nchild reply",
            ]
          : [
              "(turn started by your message)\nchild reply",
              "(turn started by an agent message)\nchild reply",
            ],
      );
    }
    instance.durable.deps.shellConfig = shellConfig;

    const r = await family("restart");
    await send(r.grandchild, "HOLD-restart", r.child);
    await gate("restart").started;
    await send(r.child, "report back", r.parent);
    await until(() => heldLog(r.child));
    expect(await reports(r.parent, r.child)).toEqual([]);
    await instance.shutdown();
    const resumed = gate("restart");
    const from = logs.length;
    instance = await rebuild();
    await ready(instance);
    await resumed.started;
    await until(() => heldLog(r.child, from));
    expect(await reports(r.parent, r.child)).toEqual([]);
    resumed.release();
    expect(await onlyReport(r)).toBe(afterGrandchild);
  } finally {
    for (const step of gates.values()) step.release();
    await instance.shutdown();
  }
}, 120_000);
