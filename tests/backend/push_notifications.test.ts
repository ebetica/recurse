import { expect, test } from "bun:test";
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
  type ECDH,
} from "node:crypto";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { buildApp, WebLogSink } from "../../src/web/app";
import type { DurableHostDeps } from "../../src/agents/durable/host";
import type { RuntimeLogRecord } from "../../src/observability/runtime_logging";
import {
  piAgentDir,
  preparePiAgentDir,
  resolveRoots,
} from "../../src/local_roots";
import { appWorld } from "./web_app_support";
import { parseSubscription } from "../../src/push_notifications";
import {
  buildFaux,
  closeInstances,
  ready,
  world,
} from "./fixtures/instance/world";
import { fauxHost, until } from "./fixtures/durable_host/host";

type Rec = Record<string, unknown>;

const b64 = (text: string) => new Uint8Array(Buffer.from(text, "base64url"));
const text = (value: string) => new TextEncoder().encode(value);
const join8 = (...parts: Uint8Array[]) =>
  new Uint8Array(parts.flatMap((part) => [...part]));

function decrypt(body: Uint8Array, ua: ECDH, auth: Uint8Array): string {
  const salt = body.subarray(0, 16);
  const asPublic = body.subarray(21, 21 + body[20]!);
  const sealed = body.subarray(21 + body[20]!);
  const ikm = new Uint8Array(
    hkdfSync(
      "sha256",
      new Uint8Array(ua.computeSecret(asPublic)),
      auth,
      join8(
        text("WebPush: info\0"),
        new Uint8Array(ua.getPublicKey()),
        asPublic,
      ),
      32,
    ),
  );
  const derive = (label: string, size: number) =>
    new Uint8Array(
      hkdfSync("sha256", ikm, salt, text(`Content-Encoding: ${label}\0`), size),
    );
  const cipher = createDecipheriv(
    "aes-128-gcm",
    derive("aes128gcm", 16),
    derive("nonce", 12),
  );
  cipher.setAuthTag(sealed.subarray(-16));
  const plain = join8(
    new Uint8Array(cipher.update(sealed.subarray(0, -16))),
    new Uint8Array(cipher.final()),
  );
  expect(plain.at(-1)).toBe(2);
  return new TextDecoder().decode(plain.subarray(0, -1));
}

function verifyVapid(header: string, publicKey: string, audience: string) {
  const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(header) ?? [];
  expect(key).toBe(publicKey);
  const [head, claims, signature] = token!.split(".");
  const point = b64(publicKey);
  const signer = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: Buffer.from(point.slice(1, 33)).toString("base64url"),
      y: Buffer.from(point.slice(33)).toString("base64url"),
    },
  });
  expect(
    verify(
      "sha256",
      text(`${head}.${claims}`),
      { key: signer, dsaEncoding: "ieee-p1363" },
      b64(signature!),
    ),
  ).toBe(true);
  expect(JSON.parse(Buffer.from(b64(head!)).toString())).toEqual({
    typ: "JWT",
    alg: "ES256",
  });
  const claimed = JSON.parse(Buffer.from(b64(claims!)).toString());
  expect(claimed.aud).toBe(audience);
  expect(claimed.exp).toBeGreaterThan(Date.now() / 1000);
  expect(claimed.sub).toBe("mailto:recurse@localhost");
}

function pushFixture() {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = new Uint8Array(randomBytes(16));
  const pushes: { path: string; headers: Rec; body: Uint8Array }[] = [];
  const pushService = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      pushes.push({
        path,
        headers: Object.fromEntries(request.headers),
        body: new Uint8Array(await request.arrayBuffer()),
      });
      return new Response(null, { status: path === "/gone" ? 410 : 201 });
    },
  });
  const device = (path: string) => ({
    endpoint: `http://127.0.0.1:${pushService.port}${path}`,
    keys: {
      p256dh: ua.getPublicKey().toString("base64url"),
      auth: Buffer.from(auth).toString("base64url"),
    },
  });

  return { ua, auth, pushes, pushService, device };
}

// Regression: #4198 provider error text leaked an email
test("provider failure sentences protect the thread, parent report and push notification", async () => {
  const { instance, faux } = await buildFaux(world().env);
  const { ua, auth, pushes, pushService, device } = pushFixture();
  try {
    await ready(instance);
    await instance.notifications.subscribe(
      parseSubscription(device("/device"), "https://localhost"),
    );
    for (const [prefix, expected] of [
      [
        "401: OpenAI API error (400)",
        "The configured API key was rejected. Check it in Settings.",
      ],
      [
        "400: OpenAI API error (401)",
        "rejected the API key. Check it in Settings.",
      ],
      [
        "400: OpenAI API error (400)",
        "400: OpenAI API error (400) for [redacted]",
      ],
      ["Request refused", "Request refused for [redacted]"],
    ] as const) {
      const errorMessage =
        prefix +
        " for alice@example.com token=exampleSecret123 token example123 API key example456";
      const failure = () =>
        fauxAssistantMessage("", { stopReason: "error", errorMessage });
      faux.setResponses([failure, failure]);
      const parent = String(
        (await instance.create.create({ title: "Parent" })).id,
      );
      const child = String(
        (await instance.create.create({ title: "Child", parent })).id,
      );
      await instance.delivery.deliver(child, "Report back", {
        origin: "agent",
        sender: parent,
      });
      await until(() => pushes.length > 0);
      const notice = JSON.parse(decrypt(pushes.shift()!.body, ua, auth));
      const row = async (owner: boolean) =>
        (await instance.durable.view(child, { owner })).blocks.find(
          (row) => row.role === "assistant",
        );
      const thread = await row(true);
      const report = (await instance.durable.view(parent)).blocks.find(
        (row) => row.sender === child,
      )?.text;
      expect(notice.cid).toBe(parent);
      expect((await row(false))?.error_detail).toBeNull();
      expect(thread?.error_detail).toContain("alice@example.com");
      for (const sentence of [thread?.error, report, notice.body]) {
        expect(sentence).toContain(expected);
        expect(sentence).not.toMatch(
          /alice@example\.com|exampleSecret123|example123|example456/,
        );
      }
    }
  } finally {
    pushService.stop(true);
    await closeInstances();
  }
}, 30_000);

// Regression: #2903 finished notices wait for owned shells, then notify once; #3766 a stopped run keeps an earlier held reply's unread dot; #4108 workers showed unread dots for replies to their parent
test("finished notices wait for shells and descendants; top-level and taken-over agents push once per device, children and removed devices get none", async () => {
  const { ua, auth, pushes, pushService, device } = pushFixture();
  const rfcUa = createECDH("prime256v1");
  rfcUa.setPrivateKey(b64("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"));
  expect(
    decrypt(
      b64(
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
      ),
      rfcUa,
      b64("BTBZMqHH6r4Tts7J_aSIgg"),
    ),
  ).toBe("When I grow up, I want to be a watermelon");
  const { root, env } = appWorld();
  const fixture = fauxHost(join(root, "faux"));
  const beta = Promise.withResolvers<void>();
  const slowly = Promise.withResolvers<void>();
  const later = Promise.withResolvers<void>();
  const stuck = Promise.withResolvers<void>();
  const started = new Set<string>();
  const behind = Promise.withResolvers<void>();
  const during = Promise.withResolvers<void>();
  const asking = Promise.withResolvers<void>();
  let folder = "/srv/reports";
  let quiet = false;
  const reply: FauxResponseFactory = async (request) => {
    fixture.faux.appendResponses([reply]);
    const last = JSON.stringify(request.messages.at(-1)?.content);
    if (last.includes("<message>")) return fauxAssistantMessage("Title");
    if (last.includes("Done")) return fauxAssistantMessage("Parent read it");
    if (last.includes("say shell") || last.includes("say monitor"))
      return fauxAssistantMessage(
        fauxToolCall("bash", {
          command: `while [ ! -e '${join(root, "finish-shell")}' ]; do sleep 0.01; done; echo finished`,
          background: true,
          monitor: last.includes("say monitor"),
        }),
        { stopReason: "toolUse" },
      );
    if (last.includes("say question")) {
      const [load, ask] = [
        fauxToolCall("tool_search", { query: "extend_permissions" }),
        fauxToolCall("extend_permissions", {
          folders: [folder],
          reason: "a report",
        }),
      ].map((call) => fauxAssistantMessage(call, { stopReason: "toolUse" }));
      const asked: FauxResponseFactory = async (...args) => {
        if (folder === "/srv/drafts") await asking.promise;
        return reply(...args);
      };
      fixture.faux.setResponses([ask!, asked]);
      return load!;
    }
    const word = /say (\w+)/.exec(last)?.[1];
    if (word === "fail")
      return fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Request refused",
      });
    if (word === "beta") await beta.promise;
    if (word === "slowly") await slowly.promise;
    if (word === "hush") await later.promise;
    if (word === "stuck") await stuck.promise;
    if (word === "behind" || word === "during") started.add(word);
    if (word === "behind") await behind.promise;
    if (word === "during") await during.promise;
    if (word === "silent" || word === "hush" || (quiet && !word))
      return fauxAssistantMessage([]);
    return fauxAssistantMessage(`**Done**: ${word}\nsecond line`);
  };
  fixture.faux.setResponses([reply]);
  const logs: string[] = [];
  const sink = new WebLogSink(() => {});
  sink.write = (record: RuntimeLogRecord) => void logs.push(record.message);
  const config = join(env.CHAT_DATA_DIR!, "config");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "plugins.json"), '{"sandbox":true}');
  const app = await buildApp({ env, sink });
  const fake = (fixture.host as unknown as { deps: DurableHostDeps }).deps;
  const { durable } = app.instance;
  const deps = (durable as unknown as { deps: DurableHostDeps }).deps;
  Object.assign(deps, {
    models: fake.models,
    settings: fake.settings,
    agentEnv: fake.agentEnv,
    promptSnapshot: fake.promptSnapshot,
    titleSettings: () => ["faux/faux-1", "off"],
  });
  const reportRun = deps.report!;
  let reportPaused = Promise.withResolvers<void>();
  let reportReleased = Promise.withResolvers<void>();
  deps.report = async (cid, report) => {
    const outcome = await reportRun(cid, report);
    if (report.requestId?.startsWith("pause-report")) {
      reportPaused.resolve();
      await reportReleased.promise;
    }
    return outcome;
  };
  const running = await app.serve({ port: 0 });
  const api = async (path: string, body?: object, headers: Rec = {}) =>
    fetch(`${running.url}${path}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  const json = async (path: string, body?: object) =>
    (await (await api(path, body)).json()) as Rec;
  const file = join(
    await piAgentDir(resolveRoots(env), preparePiAgentDir),
    "recurse-push.json",
  );
  const reported = (cid: string) =>
    logs.filter(
      (line) =>
        line.includes("event=durable_report_delivered") && line.includes(cid),
    ).length;
  const logged = (event: string, cid: string) =>
    logs.some((line) => line.includes(`event=${event}`) && line.includes(cid));
  const agent = async (title: string, parent?: string) => {
    const cid = String((await json("/api/conversations", { parent }))!.id);
    await json(`/api/conversations/${cid}/rename`, { title });
    return cid;
  };
  const treeRow = async (cid: string) =>
    ((await (await api("/api/tree")).json()) as Rec[]).find(
      (row) => row.id === cid,
    );
  const unread = async (cid: string) => (await treeRow(cid))?.unread;
  const acknowledge = async (cid: string) => {
    const abort = new AbortController();
    const response = await fetch(
      `${running.url}/api/conversations/${cid}/events?viewing=true`,
      { signal: abort.signal },
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await reader.read();
    abort.abort();
    await reader.cancel().catch(() => {});
    await until(() => !app.instance.notifications.hasViewer(cid));
    expect(await unread(cid)).toBe(false);
  };
  const say = async (cid: string, word: string) => {
    const before = reported(cid);
    expect(
      (
        await api(`/api/conversations/${cid}/deliver`, {
          content: `say ${word}`,
        })
      ).status,
    ).toBe(200);
    await until(() => reported(cid) > before);
  };
  try {
    await until(async () => (await json("/api/status")).ready === true);
    const manifest = (await json("/manifest.webmanifest")) as {
      icons: { src: string; sizes: string; type: string; purpose: string }[];
    };
    for (const icon of manifest.icons)
      expect(icon.src).toMatch(/\?v=[0-9a-f]{12}$/);
    expect(
      manifest.icons.map((icon) => ({
        ...icon,
        src: icon.src.split("?")[0],
      })),
    ).toEqual([
      {
        src: "/static/brand/app-icon.svg",
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any",
      },
      {
        src: "/static/brand/app-icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/static/brand/app-icon-maskable-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "maskable",
      },
      {
        src: "/static/brand/app-icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/static/brand/app-icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ]);
    const settings = await json("/api/settings/notifications");
    expect(Object.keys(settings)).toEqual(["public_key"]);
    const publicKey = String(settings.public_key);
    expect(
      (
        await api(
          "/api/settings/notifications/devices",
          { subscription: device("/device") },
          { "x-recurse-agent": "intruder" },
        )
      ).status,
    ).toBe(403);
    expect(
      await json("/api/settings/notifications/devices", {
        subscription: device("/device"),
      }),
    ).toEqual({ subscribed: true });
    expect((await stat(file)).mode & 0o777).toBe(0o600);

    const top = await agent("Top agent");
    const treeAbort = new AbortController();
    const treeEvents = await fetch(`${running.url}/api/tree/events`, {
      signal: treeAbort.signal,
    });
    const treeReader = treeEvents.body!.getReader();
    await treeReader.read();
    try {
      await say(top, "alpha");
      const frame = new TextDecoder().decode((await treeReader.read()).value);
      expect(frame).toContain('event: changed\ndata: [""]');
      expect(await unread(top)).toBe(true);
    } finally {
      treeAbort.abort();
      await treeReader.cancel().catch(() => {});
    }
    await until(() => pushes.length === 1);
    const [first] = pushes;
    expect(first!.path).toBe("/device");
    expect(first!.headers).toMatchObject({
      "content-encoding": "aes128gcm",
      ttl: "86400",
    });
    verifyVapid(
      String(first!.headers.authorization),
      publicKey,
      `http://127.0.0.1:${pushService.port}`,
    );
    const notices = () =>
      pushes
        .filter((push) => push.path === "/device")
        .map((push) => JSON.parse(decrypt(push.body, ua, auth)));
    expect(notices()).toEqual([
      { cid: top, title: "Top agent", body: "Done: alpha" },
    ]);

    await acknowledge(top);
    const child = await agent("Child agent", top);
    expect(
      (
        await api(`/api/conversations/${child}/deliver`, {
          content: "say beta",
        })
      ).status,
    ).toBe(200);
    await until(() => durable.liveStatus(child)[0] === "running");
    await say(top, "whilechild");
    expect(await unread(top)).toBe(true);
    expect(pushes.length).toBe(1);
    beta.resolve();
    await until(() => reported(child) === 1 && pushes.length === 2);
    expect(await treeRow(child)).toMatchObject({
      error: false,
      unread: false,
    });
    await json(`/api/conversations/${child}/take-over`, { taken_over: true });
    await say(child, "gamma");
    await until(() => pushes.length === 3);
    expect(notices()).toEqual([
      { cid: top, title: "Top agent", body: "Done: alpha" },
      { cid: top, title: "Top agent", body: "Parent read it" },
      { cid: child, title: "Child agent", body: "Done: gamma" },
    ]);

    expect(await unread(top)).toBe(true);
    expect(await unread(child)).toBe(true);
    await acknowledge(child);
    const grandchild = await agent("Grandchild", child);
    await json(`/api/conversations/${grandchild}/deliver`, {
      content: "say slowly",
    });
    await until(
      () => app.instance.durable.liveStatus(grandchild)[0] === "running",
    );
    await json(`/api/conversations/${child}/deliver`, { content: "say eta" });
    await until(() => logged("durable_report_held", child));
    expect(pushes.length).toBe(3);
    expect(await unread(child)).toBe(false);
    slowly.resolve();
    await until(() => pushes.length === 4);
    expect(notices().at(-1)).toEqual({
      cid: child,
      title: "Child agent",
      body: "Parent read it",
    });

    await acknowledge(child);
    await json(`/api/conversations/${grandchild}/deliver`, {
      content: "say hush",
    });
    await until(() => durable.liveStatus(grandchild)[0] === "running");
    const heldBefore = logs.length;
    await json(`/api/conversations/${child}/deliver`, { content: "say theta" });
    await until(() =>
      logs
        .slice(heldBefore)
        .some(
          (line) =>
            line.includes("event=durable_report_held") && line.includes(child),
        ),
    );
    const childReports = reported(child);
    await json(`/api/conversations/${child}/deliver`, { content: "say stuck" });
    await until(() => durable.liveStatus(child)[0] === "running");
    expect(await durable.stop(child)).toBe(true);
    quiet = true;
    later.resolve();
    await until(() => reported(child) > childReports);
    expect(await unread(child)).toBe(true);
    await until(() => pushes.length === 5);
    quiet = false;
    stuck.resolve();

    await app.instance.durable.setSafetyReviewOff(top, true);
    await app.instance.config.setPluginSwitch("sandbox", false);
    for (const mode of ["shell", "monitor"]) {
      await acknowledge(top);
      const before = pushes.length;
      const beforeReports = reported(top);
      await say(top, mode);
      await until(() => app.instance.durable.reportHolds.settled(top));
      expect(app.instance.durable.shells(top).active_count).toBe(1);
      expect(pushes.length).toBe(before);
      expect(await unread(top)).toBe(true);
      await writeFile(join(root, "finish-shell"), "");
      await until(() => reported(top) >= beforeReports + 2);
      await until(() => pushes.length === before + 1);
      expect(app.instance.durable.shells(top).active_count).toBe(0);
      expect(notices().at(-1)?.cid).toBe(top);
      await unlink(join(root, "finish-shell"));
    }

    expect(
      await json("/api/settings/notifications/devices/remove", {
        endpoint: device("/device").endpoint,
      }),
    ).toEqual({ subscribed: false });
    await durable.send(top, "say silent", "pause-report");
    await reportPaused.promise;
    await json("/api/settings/notifications/devices", {
      subscription: device("/read"),
    });
    const { conversation, reporter } = await durable.open(top);
    const abort = new AbortController();
    const viewing = await fetch(
      `${running.url}/api/conversations/${top}/events?viewing=true`,
      { signal: abort.signal },
    );
    expect(viewing.status).toBe(200);
    const reader = viewing.body!.getReader();
    try {
      await reader.read();
      await durable.send(top, "say delayed", "delayed-report");
      await conversation.waitForIdle(context);
      await until(async () =>
        new TextDecoder()
          .decode((await reader.read()).value)
          .includes("**Done**: delayed"),
      );
    } finally {
      abort.abort();
      await reader.cancel().catch(() => {});
    }
    await until(() => !app.instance.notifications.hasViewer(top));
    reportReleased.resolve();
    await reporter!.kick();
    expect(await unread(top)).toBe(false);
    await until(
      () => !app.instance.tasks.names().includes(`agent-notification:${top}`),
    );
    expect(pushes.length).toBe(7);
    await json("/api/settings/notifications/devices/remove", {
      endpoint: device("/read").endpoint,
    });
    await say(top, "delta");
    expect(pushes.length).toBe(7);
    expect(await unread(top)).toBe(true);

    await json("/api/settings/notifications/devices", {
      subscription: device("/gone"),
    });
    await say(top, "epsilon");
    await until(async () => !(await readFile(file, "utf8")).includes("/gone"));
    expect(pushes.map((push) => push.path)).toEqual([
      "/device",
      "/device",
      "/device",
      "/device",
      "/device",
      "/device",
      "/device",
      "/gone",
    ]);
    expect(logs.join("\n")).toContain("status=410");
    await say(top, "zeta");
    expect(pushes.length).toBe(8);
    expect(JSON.parse(await readFile(file, "utf8")).devices).toEqual([]);

    await json("/api/settings/notifications/devices", {
      subscription: device("/viewer"),
    });
    const streams: AbortController[] = [];
    const view = async (cid: string, viewing = true) => {
      const abort = new AbortController();
      streams.push(abort);
      const response = await fetch(
        `${running.url}/api/conversations/${cid}/events?viewing=${viewing}`,
        { signal: abort.signal },
      );
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      return () => {
        abort.abort();
        void reader.cancel().catch(() => {});
      };
    };
    const beforeViews = pushes.length;
    try {
      const closeFirst = await view(top);
      const closeSecond = await view(top);
      expect(await unread(top)).toBe(false);
      await say(top, "viewed");
      expect(await unread(top)).toBe(false);
      await until(
        () => !app.instance.tasks.names().includes(`agent-notification:${top}`),
      );
      expect(pushes.length).toBe(beforeViews);
      expect(app.instance.notifications.hasViewer(top)).toBe(true);
      closeFirst();
      await say(top, "stillviewed");
      await until(
        () => !app.instance.tasks.names().includes(`agent-notification:${top}`),
      );
      expect(pushes.length).toBe(beforeViews);
      expect(
        await json(`/api/conversations/${top}/unread`, { unread: true }),
      ).toEqual({ unread: true });
      closeSecond();
      await until(() => !app.instance.notifications.hasViewer(top));
      expect(await unread(top)).toBe(true);
      const closeReopened = await view(top);
      expect(await unread(top)).toBe(false);
      closeReopened();
      await until(() => !app.instance.notifications.hasViewer(top));

      const other = await agent("Other conversation");
      await view(other);
      await view(top, false);
      expect(app.instance.notifications.hasViewer(other)).toBe(true);
      expect(app.instance.notifications.hasViewer(top)).toBe(false);
      await say(top, "elsewhere");
      await until(() => pushes.length === beforeViews + 1);
      expect(JSON.parse(decrypt(pushes.at(-1)!.body, ua, auth))).toEqual({
        cid: top,
        title: "Top agent",
        body: "Done: elsewhere",
      });
    } finally {
      for (const stream of streams) stream.abort();
    }
    await until(() => !app.instance.notifications.hasViewer(top));
    await say(top, "disconnected");
    await until(() => pushes.length === beforeViews + 2);
    await app.instance.config.setPluginSwitch("sandbox", true);
    await say(top, "question");
    await until(() => pushes.length === beforeViews + 3);
    expect(JSON.parse(decrypt(pushes.at(-1)!.body, ua, auth)).body).toBe(
      "Asks: Allow this agent to do this?",
    );
    await app.instance.delivery.deliver(top, "say relayed", {
      origin: "agent",
      sender: child,
    });
    await until(() => pushes.length === beforeViews + 4);
    expect(JSON.parse(decrypt(pushes.at(-1)!.body, ua, auth)).body).toBe(
      "Done: relayed",
    );
    await say(top, "answered");
    await until(() => pushes.length === beforeViews + 5);
    expect(JSON.parse(decrypt(pushes.at(-1)!.body, ua, auth)).body).toBe(
      "Done: answered",
    );

    const last = () => JSON.parse(decrypt(pushes.at(-1)!.body, ua, auth));
    const held = () =>
      logs.filter(
        (line) =>
          line.includes("event=durable_report_held") && line.includes(child),
      ).length;
    const heldRun = async (word: string) => {
      const before = held();
      await json(`/api/conversations/${child}/deliver`, {
        content: `say ${word}`,
      });
      await until(() => held() > before);
    };
    const work = async (word: string) => {
      await json(`/api/conversations/${grandchild}/deliver`, {
        content: `say ${word}`,
      });
      await until(() => started.has(word));
    };
    await work("behind");
    await heldRun("question");
    await until(() => pushes.length === beforeViews + 6);
    expect(last().body).toBe("Asks: Allow this agent to do this?");
    behind.resolve();
    await until(() => pushes.length === beforeViews + 7);
    expect(last()).toEqual({
      cid: child,
      title: "Child agent",
      body: "Parent read it",
    });

    folder = "/srv/drafts";
    await work("during");
    await heldRun("iota");
    const childDone = reported(child);
    const grandchildDone = reported(grandchild);
    await json(`/api/conversations/${child}/deliver`, {
      content: "say question",
    });
    await until(() => pushes.length === beforeViews + 8);
    expect(last().body).toBe("Asks: Allow this agent to do this?");
    during.resolve();
    await until(() => reported(grandchild) > grandchildDone);
    asking.resolve();
    await until(() => reported(child) > childDone);
    await until(
      () => !app.instance.tasks.names().includes(`agent-notification:${child}`),
    );
    expect(pushes.length).toBe(beforeViews + 8);

    reportPaused = Promise.withResolvers<void>();
    reportReleased = Promise.withResolvers<void>();
    const close = await view(top);
    await durable.send(top, "say silent", "pause-report-again");
    await reportPaused.promise;
    await durable.send(top, "say seen", "seen-report");
    await conversation.waitForIdle(context);
    close();
    await until(() => !app.instance.notifications.hasViewer(top));
    await durable.send(top, "say fail", "failed-report");
    await conversation.waitForIdle(context);
    reportReleased.resolve();
    await reporter!.kick();
    await until(
      () => !app.instance.tasks.names().includes(`agent-notification:${top}`),
    );
    expect(await unread(top)).toBe(false);
    expect(last().body).toContain("Failed: Request refused");
  } finally {
    beta.resolve();
    slowly.resolve();
    behind.resolve();
    during.resolve();
    asking.resolve();
    reportReleased.resolve();
    await running.close();
    await app.instance.shutdown();
    await Promise.all(app.detached);
    pushService.stop(true);
    await fixture.host.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
