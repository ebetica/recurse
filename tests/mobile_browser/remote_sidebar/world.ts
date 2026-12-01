import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import type { Browser } from "playwright";
import { LOGIN, addServerCookie, startServer, stopServer } from "../harness";
import { enableTagSidebar } from "../sidebar_support";
import { apiClient } from "../api_client";
import { pickLevel4, seedRemoteLadder } from "./ladder";

export type RemoteWorld = Awaited<ReturnType<typeof startRemoteWorld>>;

export async function startRemoteWorld(browser: Browser, base: string) {
  const remote = await startServer({ auth: true });
  let omitTagSupport = false;
  const ingress = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("transfer-encoding")?.includes("chunked"))
        return new Response("Ingress does not accept chunked request bodies", {
          status: 500,
        });
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.delete("host");
      if (url.pathname === "/api/tree") headers.delete("if-none-match");
      const response = await fetch(
        remote.base.slice(0, -1) + url.pathname + url.search,
        {
          method: request.method,
          headers,
          body: request.body ? await request.arrayBuffer() : undefined,
          redirect: "manual",
        },
      );
      if (omitTagSupport && url.pathname === "/api/tree" && response.ok) {
        const nodes = (await response.json()) as any[];
        for (const node of nodes) if (node.agent) delete node.agent.tags;
        return Response.json(nodes);
      }
      return response;
    },
  });
  const remoteContext = await browser.newContext();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const remoteApi = apiClient(remoteContext.request, remote.base);
  const homeApi = apiClient(context.request, base);
  const page = await context.newPage();
  await page.clock.install();
  await page.addInitScript(() => {
    const w = globalThis as any;
    const original = w.fetch;
    w.fetch = async (...args: Parameters<typeof fetch>) => {
      const response = await original(...args);
      if (
        String(args[0]) !== "/api/backends" ||
        !w.sessionStorage.getItem("stallRemoteDiscovery") ||
        !response.body
      )
        return response;
      w.sessionStorage.removeItem("stallRemoteDiscovery");
      const reader = response.body.getReader();
      const signal = args[1]?.signal;
      return new Response(
        new ReadableStream({
          async start(controller) {
            const next = await reader.read();
            controller.enqueue(next.value.subarray(0, 1));
            w.remoteDiscoveryStalled = true;
            const abort = () => {
              w.remoteDiscoveryCancelled = true;
              controller.error(new DOMException("Aborted", "AbortError"));
              void reader.cancel().catch(() => {});
            };
            if (signal?.aborted) abort();
            else signal?.addEventListener("abort", abort, { once: true });
          },
          cancel: () => reader.cancel(),
        }),
        { status: response.status, headers: response.headers },
      );
    };
  });
  const responded = (suffix: string, method?: string) =>
    page.waitForResponse(
      (response) =>
        (!method || response.request().method() === method) &&
        response.url().endsWith(suffix),
    );
  const reply = async (text: string) => {
    await page.locator("#input").fill(`Reply only ${text}`);
    await page.locator("#send").click();
    await page.locator(".msg.assistant").filter({ hasText: text }).waitFor();
  };
  const cleanups: (() => unknown)[] = [];
  const defer = (cleanup: () => unknown) => cleanups.push(cleanup);
  const close = async () => {
    await context.close();
    await remoteContext.close();
    await ingress.stop(true);
    await stopServer(remote);
    for (const cleanup of cleanups.reverse()) await cleanup();
  };
  try {
    await addServerCookie(remoteContext, remote);
    await browserExpect
      .poll(async () =>
        (
          await remoteContext.request.get(remote.base + "__browser-test/ready")
        ).status(),
      )
      .toBe(200);
    const seed = await remoteApi.post("__browser-test/seed-provider-replay", {
      name: "openai-codex-read",
    });
    const { agent } = await seed.json();
    const hostileTitle =
      '<img src=x onerror="window.remoteTitleExecuted=true">';
    await remoteApi.post(`api/conversations/${agent}/rename`, {
      title: hostileTitle,
    });
    const remotePage = await remoteContext.newPage();
    await remotePage.goto(`${remote.base}#agent=${agent}`);
    await remotePage
      .locator("#input")
      .fill("Read live-seed.txt, then reply RECORDED_READ_OK.");
    await remotePage.locator("#send").click();
    await remotePage
      .locator(".msg.assistant")
      .filter({ hasText: "RECORDED_READ_OK" })
      .waitFor({ timeout: 60_000 });
    await browserExpect
      .poll(
        async () => (await remoteApi.get(`api/conversations/${agent}`)).status,
      )
      .toBe("idle");
    const root = remote.root;
    const files = await (
      await remoteApi.post("__browser-test/seed-files-pane")
    ).json();
    const artifact = await (
      await remoteApi.post("__browser-test/seed-artifact-app", {
        agent: root,
      })
    ).json();
    const writable = await (
      await remoteApi.post("api/conversations", { parent: root })
    ).json();
    await remoteApi.post(`api/conversations/${writable.id}/rename`, {
      title: "Remote actions",
    });
    const disposable = await (
      await remoteApi.post("api/conversations", { parent: root })
    ).json();
    const stopped = await (
      await remoteApi.post("__browser-test/seed-durable-stop")
    ).json();
    const ladder = await seedRemoteLadder(homeApi, remoteApi);
    const { remoteLadder, remoteDefault } = ladder;
    const pickRemoteLevel4 = (owner: "draft" | "conversation") =>
      pickLevel4(page, ladder, owner);
    const connected = await context.request.post(base + "api/backends", {
      data: { label: "Laptop", url: ingress.url.href, password: LOGIN },
    });
    expect(connected.status()).toBe(200);
    await enableTagSidebar(context, base, [
      "agent-desktop",
      "agent-mobile",
      "project",
    ]);
    await page.goto(base);
    const section = page.locator('.backend-section[data-backend="Laptop"]');
    const agentRow = (id: string) =>
      section.locator(`.agent[data-id="Laptop/${id}"]`);
    await section.locator("hr").waitFor();
    await section.locator("strong").filter({ hasText: "Laptop" }).waitFor();
    const create = section.getByRole("button", {
      name: "New agent on Laptop",
    });
    return {
      base,
      remote,
      remoteContext,
      context,
      page,
      remotePage,
      remoteApi,
      homeApi,
      responded,
      reply,
      agent,
      hostileTitle,
      root,
      files,
      artifact,
      writable,
      disposable,
      stopped,
      remoteLadder,
      remoteDefault,
      pickRemoteLevel4,
      section,
      agentRow,
      create,
      omitTags: (on: boolean) => {
        omitTagSupport = on;
      },
      defer,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
