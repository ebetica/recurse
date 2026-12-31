import { expect } from "bun:test";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import { PLUGINS_SKILL } from "../../src/extensions/plugins/own";
import {
  addServerCookie,
  openPage,
  runBrowserTests,
  startServer,
  stopServer,
  type BrowserTest,
} from "./harness";
import { openSettingsPanel, showAgentList, waitForLayout } from "./app_page";
import { expectHitCorners } from "./page_checks";

export const tests: BrowserTest[] = [
  // Feature: #4412 a user's plugins change open pages at once, a broken one gives Recurse's own parts back, and guests load only those marked for share links.
  async function test_page_plugins(browser) {
    const server = await startServer({ auth: true });
    const { base } = server;
    const request = (path: string, body?: unknown, cookie = server.cookie) =>
      fetch(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          cookie,
          "content-type": "application/json",
          origin: base.slice(0, -1),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const folder = join(server.data, "data", "plugins");
    const examples = join(import.meta.dir, "example_plugins");
    const agent = "plugin-history";
    await request("__browser-test/seed-durable-history", { agent });
    await request("__browser-test/durable-history-more", {
      agent,
      from: 70,
      to: 130,
    });
    cpSync(examples, folder, { recursive: true });
    const write = (name: string, web: string) => {
      mkdirSync(join(folder, name), { recursive: true });
      writeFileSync(
        join(folder, name, "plugin.json"),
        JSON.stringify({ name }),
      );
      writeFileSync(join(folder, name, "web.ts"), web);
    };
    const turn = async (name: string, action: "on" | "off" | "update") =>
      expect(
        (await request("api/settings/plugins/own", { name, action })).ok,
      ).toBe(true);

    const desktop = await openPage(browser, {
      viewport: { width: 1280, height: 860 },
    });
    const phone = await openPage(browser, {
      viewport: { width: 412, height: 860 },
      touch: true,
    });
    const guest = await openPage(browser, {
      viewport: { width: 412, height: 860 },
      touch: true,
    });
    const openAgent = async (page: Page, id: string) => {
      await page.goto("about:blank");
      await page.goto(`${base}#agent=${id}`);
    };
    const answer = (page: Page, n: number) =>
      page.getByText(`Answer ${n}`, { exact: true });
    const own = desktop.page.getByRole("group", { name: "Your plugins" });
    const plugin = (name: string) => own.getByRole("switch", { name });
    const update = (name: string) =>
      own
        .locator(":scope > div")
        .filter({ has: desktop.page.getByRole("switch", { name }) })
        .getByRole("button", { name: "Update" });
    const openPlugins = async (page = desktop.page) => {
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="plugins"]').click();
    };
    try {
      const link = (await (
        await request("api/settings/share-links", { label: "Review", agent })
      ).json()) as { path: string };
      await guest.page.goto(`${base}${link.path.slice(1)}`);
      await answer(guest.page, 129).waitFor();
      const guestCookie = (await guest.context.cookies())
        .map(({ name, value }) => `${name}=${value}`)
        .join("; ");

      for (const { context, page } of [desktop, phone]) {
        await addServerCookie(context, server);
        await page.goto(`${base}#agent=${agent}`);
        await answer(page, 129).waitFor();
      }
      const opened = await phone.page.evaluate(() => performance.timeOrigin);
      write(
        "agent-read",
        `export default ({api})=>{
        globalThis.readAgent=id=>api("GET /agents/{id}/files",{id}).then(({files})=>files.length);
      }`,
      );
      await turn("agent-read", "on");
      await phone.page.waitForFunction(() => "readAgent" in window);
      await phone.page.route("**/static/*.js", (route) => route.abort());
      type Reader = typeof window & { readAgent(id: string): Promise<number> };
      const read = (id: string, page = phone.page) =>
        page.evaluate((id) => (window as Reader).readAgent(id), id);
      await expect(read("missing")).rejects.toThrow();
      await phone.page.unroute("**/static/*.js");
      const count = await read(agent);
      writeFileSync(
        join(folder, "agent-read", "plugin.json"),
        JSON.stringify({ name: "agent-read", guests: true }),
      );
      await turn("agent-read", "update");
      await guest.page.reload();
      await guest.page.waitForFunction(() => "readAgent" in window);
      expect(await read(agent, guest.page)).toBe(count);
      await expect(read(server.root, guest.page)).rejects.toThrow();
      await turn("agent-read", "off");
      const held = answer(phone.page, 115);
      await phone.page.mouse.move(200, 400);
      await phone.page.mouse.wheel(0, -300);
      await held.scrollIntoViewIfNeeded();
      await waitForLayout(phone.page);
      const place = () =>
        held.evaluate((element) =>
          Math.round(element.getBoundingClientRect().top),
        );
      const before = await place();
      const heldNode = (await held.elementHandle())!;
      const kept = (node: typeof heldNode) =>
        node.evaluate((element) => element.isConnected);

      write("guest-limits", "export default ()=>{}");
      writeFileSync(
        join(folder, "guest-limits", "server.ts"),
        'export default ({wrap})=>{wrap("request.guest",next=>next);wrap("tool.review",next=>next)}',
      );
      await openPlugins();
      await plugin("guest-limits").click();
      for (const name of ["Guest access", "Safety review"])
        await browserExpect(
          own.getByRole("img", { name, exact: true }),
        ).toBeVisible();
      await plugin("guest-limits").click();
      await browserExpect(plugin("guest-limits")).not.toBeChecked();
      await plugin("Stars").click();
      await browserExpect(plugin("Stars")).toBeChecked();
      const stars = phone.page.locator(".star");
      await browserExpect(stars.last()).toBeAttached();
      await waitForLayout(phone.page);
      expect(Math.abs((await place()) - before)).toBeLessThanOrEqual(1);
      expect(await kept(heldNode)).toBe(true);
      const star = phone.page
        .locator(".msg.assistant")
        .filter({ has: held })
        .locator(".star");
      await expectHitCorners(star);
      await star.tap();
      await browserExpect(star).toHaveText("★ Starred");
      await browserExpect(phone.page.locator(".starred")).toHaveCount(1);

      await plugin("Plain rows").click();
      await showAgentList(phone.page);
      const row = phone.page.locator(`#agent-list [data-id="${agent}"]`);
      await browserExpect(row.locator(".title")).toBeVisible();
      await browserExpect(row.locator(".time")).toHaveCount(0);
      await row.tap();
      await browserExpect(held).toBeInViewport();
      expect(await phone.page.evaluate(() => performance.timeOrigin)).toBe(
        opened,
      );

      const firstEvents = async (
        cookie: string,
        version = "?version=browser-e2e-current",
      ) => {
        const { body } = await request(
          `api/tree/events${version}`,
          undefined,
          cookie,
        );
        const reader = body!.getReader();
        const text = new TextDecoder().decode((await reader.read()).value);
        await reader.cancel();
        return text;
      };
      expect(await firstEvents(server.cookie)).toContain("event: page-plugins");
      expect(await firstEvents(server.cookie, "")).not.toContain(
        "page-plugins",
      );
      expect(await firstEvents(guestCookie)).not.toContain("plugins");
      const shell = await (await request("", undefined, guestCookie)).text();
      expect(shell).toContain('id="messages"');
      expect(shell).not.toContain('id="plugins"');
      const code = /\/(static\/plugins\/stars\/\w+\/web\.js)/
        .exec(
          await phone.page.evaluate(() =>
            performance
              .getEntriesByType("resource")
              .map(({ name }) => name)
              .join("\n"),
          ),
        )![1]!
        .split("\n")[0]!;
      expect((await request(code)).ok).toBe(true);
      for (const path of [code, "api/settings/plugins"])
        expect((await request(path, undefined, guestCookie)).ok).toBe(false);
      await guest.page.reload();
      await answer(guest.page, 129).waitFor();
      await browserExpect(guest.page.locator(".star")).toHaveCount(0);

      const source = join(folder, "stars/web.ts");
      const good = readFileSync(source, "utf8");
      writeFileSync(
        source,
        good.replace('"☆ Star"', "Symbol() as unknown as string"),
      );
      await update("Stars").click();
      await browserExpect(own.getByRole("alert")).toContainText(
        "message.footer",
      );
      await browserExpect(stars).toHaveCount(0);
      await browserExpect(held).toBeInViewport();
      await browserExpect(
        phone.page
          .getByRole("button", { name: /^View activity token usage/ })
          .last(),
      ).toBeAttached();
      await showAgentList(phone.page);
      const notice = phone.page.locator("#plugin-notice");
      await browserExpect(notice.getByRole("alert")).toHaveCount(1);
      await browserExpect(notice).toContainText("stars");
      const dismiss = notice.getByRole("button", { name: "Dismiss" });
      await expectHitCorners(dismiss);
      await dismiss.tap();
      await browserExpect(notice).toBeHidden();
      writeFileSync(source, good);
      await update("Stars").click();
      await browserExpect(own.getByRole("alert")).toHaveCount(0);
      await phone.page.reload();
      await browserExpect(phone.page.locator(".starred")).toHaveCount(1);

      let letGo = () => {};
      const waiting = new Promise<void>((resolve) => (letGo = resolve));
      await phone.page.route("**/plugins/stars/stars", async (route) => {
        await waiting;
        await route.abort();
      });
      const midway = phone.page.waitForRequest("**/plugins/stars/stars");
      await phone.page.reload({ waitUntil: "commit" });
      await midway;
      await phone.page.unroute("**/plugins/stars/stars");
      await phone.page.reload();
      letGo();
      await browserExpect(phone.page.locator(".starred")).toHaveCount(1);
      await browserExpect(phone.page.locator("#plugin-notice")).toBeHidden();

      const { page } = desktop;
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      write(
        "framed",
        `import { html } from "lit";
        export default ({ wrap }: any) => {
          const frame = (next: any) => (item: any, agent: string) =>
            html\`<div class="framed">\${next(item, agent)}</div>\`;
          wrap("message.link", (next: any) => (link: any) => {
            if (link.href !== "#check=field") return next(link);
            if (link.action === "show") link.anchor.textContent = "Check field notes";
            if (link.action === "open") {
              link.preventDefault();
              document.body.dataset.checked = link.href;
            }
          });
          wrap("message.reply", frame);
          wrap("message.tool", frame);
          wrap("composer.actions", () => () =>
            Array.from({ length: 6 }, (_, n) =>
              html\`<button type="button" class="btn quiet sm">Extra \${n}</button>\`));
        };`,
      );
      await turn("framed", "on");
      const reply = (await (
        await request("__browser-test/seed-markdown-reply", {
          markdown: `Opening words here.\n\n[Field notes](#check=field)\n\n${"More words follow. ".repeat(40)}\n\nClosing words here.`,
          stream: true,
          tokensPerSecond: 60,
        })
      ).json()) as { agent: string };
      await openAgent(page, reply.agent);
      await page.locator("#input:enabled").fill("Go on");
      await page.locator("#send").click();
      const opening = page.locator(".framed").getByText("Opening words here.");
      await page.locator(".framed").getByText("More words").waitFor();
      await opening.dblclick({ position: { x: 5, y: 5 } });
      const openingNode = (await opening.elementHandle())!;
      const selected = () => page.evaluate(() => String(getSelection()).trim());
      expect(await selected()).toBe("Opening");
      await page.getByText("Closing words here.").waitFor();
      expect(await kept(openingNode)).toBe(true);
      expect(await selected()).toBe("Opening");
      await page
        .getByRole("link", { name: "Check field notes" })
        .press("Enter");
      await browserExpect(page.locator("body")).toHaveAttribute(
        "data-checked",
        "#check=field",
      );
      expect(new URL(page.url()).hash).not.toContain("check=field");
      await request("__browser-test/release", { agent: reply.agent });

      const tools = (await (
        await request("__browser-test/seed-live-tools", { mode: "output" })
      ).json()) as { agent: string; outputGate: string };
      await openAgent(page, tools.agent);
      await page.locator("#input:enabled").fill("Run tools.");
      await page.locator("#send").click();
      await page
        .locator(".activity-group-toggle")
        .filter({ hasText: /running 1 command/i })
        .click();
      await page.getByTitle(/^Show activity: .*running \d+ command/i).click();
      const tool = page.locator(".framed .turn-tool");
      await tool.locator(".turn-tool-head").click();
      const detail = tool.getByRole("region", { name: "Full tool detail" });
      const detailNode = (await detail.elementHandle())!;
      writeFileSync(tools.outputGate, "");
      await browserExpect(detail).toContainText("latest-0");
      expect(await kept(detailNode)).toBe(true);
      await openAgent(phone.page, tools.agent);
      await browserExpect(
        phone.page.getByRole("button", { name: "Extra 0" }),
      ).toBeInViewport();
      await phone.page.locator("#input").fill("Next");
      await expectHitCorners(phone.page.locator("#send"));
      await phone.page.locator("#input").fill("");
      await turn("framed", "off");
      await browserExpect(page.locator(".framed")).toHaveCount(0);
      await browserExpect(
        page.getByRole("region", { name: "Full tool detail" }),
      ).toContainText("latest-0");

      const notesPlugin = `export default ({ wrap, repaint, pane }: any) => {
          let failed = false;
          wrap("message.footer", next => (...args) => {
            if (failed) throw Error("Notes footer failed");
            return next(...args);
          });
          const mark = (text: string) => (document.body.dataset.extra = text);
          const add = (part: string, item: object) =>
            wrap(part, (next: any) => (on: any) => [...next(on), item]);
          add("composer.commands", { name: "hello", description: "Say hello", run: (text: string) => mark("hello " + text) });
          add("page.shortcuts", { keys: ["y"], description: "wave", run: () => mark("waved") });
          const notes = {
            id: "chat", title: "Extra notes",
            badge: ({ listed }: any) => listed ? 2 : null,
            render: (body: HTMLElement, on: any) => {
              body.contentEditable = "true";
              body.onkeydown = event => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  pane("chat").tab(event.shiftKey ? "Second note" : "First note");
                }
              };
              body.ondblclick = () => { failed = true; repaint(); };
              body.textContent = "Notes from a plugin";
              on.controls("Notes for " + on.agentId);
            },
            guardClose: (body: HTMLElement, retry: () => void, updating?: boolean) => {
              if (body.textContent === "Guard error") throw Error("Guard failed");
              if (body.textContent !== "Still editing") return true;
              if (updating) body.dataset.blocked = body.dataset.rejected ? "failed" : "pending";
              mark("Waiting for save");
              body.addEventListener("input", retry, {once:true});
              return false;
            },
            leave: (body: HTMLElement) => mark("left: " + body.textContent),
            remember: {
              version: 1,
              save: (body: HTMLElement) => body.textContent,
              restore: (body: HTMLElement, on: object, text: string) => { if (text) body.textContent = text; },
            },
          };
          add("page.panes", { ...notes, tab: (key: string) => ({
            title: key, guardClose: notes.guardClose,
            render(body: HTMLElement, on: any) {
              notes.render(body, on);
              body.dataset.note = key;
              if (key === "First note") return new Promise((_, reject) =>
                body.addEventListener("reject-note", () => {
                  body.dataset.rejected = "true";
                  reject(Error("Note load failed"));
                }, {once: true}));
            },
          }) });
          add("settings.sections", { title: "Extra section", cat: "agents", build: (body: HTMLElement) => (body.textContent = "Built by a plugin") });
          wrap("composer.send", (next: any) => (text: string, agent: string) =>
            text === "Drop this" ? null : next(text + " Signed.", agent));
        };`;
      write("extras", notesPlugin);
      await turn("extras", "on");
      await openAgent(page, agent);
      const input = page.locator("#input:enabled");
      const extra = page.locator("body");
      await browserExpect(
        page.getByRole("button", { name: /^Extra notes/ }),
      ).toBeVisible();
      await input.fill("/hel");
      await page.getByRole("option", { name: /hello/ }).click();
      await browserExpect(extra).toHaveAttribute("data-extra", /^hello/);
      await input.fill("/hello there");
      await page.locator("#send").click();
      await browserExpect(extra).toHaveAttribute("data-extra", "hello there");
      await page.locator("#file-input").setInputFiles({
        name: "kept.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("kept"),
      });
      await browserExpect(page.locator(".attach-chip.file")).toBeVisible();
      await input.fill("Drop this");
      await page.locator("#send").click();
      await browserExpect(input).toHaveValue("Drop this");
      await page.getByRole("button", { name: "Remove kept.txt" }).click();
      await input.fill("Keep this.");
      await page.locator("#send").click();
      await page.getByText("Keep this. Signed.", { exact: true }).waitFor();
      await browserExpect(page.getByText("Drop this")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await page.keyboard.press("y");
      await browserExpect(extra).toHaveAttribute("data-extra", "waved");
      const notesButton = page.getByRole("button", {
        name: "Extra notes (2)",
        exact: true,
      });
      await notesButton.click();
      const note = page.getByText("Notes from a plugin", { exact: true });
      await browserExpect(page.getByText("Notes for " + agent)).toBeVisible();
      await note.fill("Remember this note");
      await page
        .getByRole("button", { name: "Close Extra notes", exact: true })
        .click();
      await browserExpect(page.getByText("Remember this note")).toHaveCount(0);
      await notesButton.click();
      const editing = page.getByText("Remember this note");
      const column = await page
        .locator('.pane-col[data-pane="plugin.extras.chat"]')
        .elementHandle();
      write(
        "extras",
        notesPlugin
          .replace("Extra notes", "Updated notes")
          .replace("Notes for ", "Updated notes for ")
          .replace(
            "guardClose:",
            'refresh(body: HTMLElement) { if (!body.dataset.tried) { body.dataset.tried="1"; throw Error("Note refresh failed"); } }, guardClose:',
          ),
      );
      await editing.fill("Still editing");
      await turn("extras", "update");
      await browserExpect(extra).toHaveAttribute(
        "data-extra",
        "Waiting for save",
      );
      await page.getByText("Still editing").fill("Remember this note");
      await browserExpect(
        page.getByText("Updated notes for " + agent),
      ).toBeVisible();
      await browserExpect(
        page.getByRole("tab", { name: "Updated notes", exact: true }),
      ).toBeVisible();
      await browserExpect(page.locator("#plugin-notice")).toContainText(
        "Note refresh failed",
      );
      await browserExpect(editing).toBeVisible();
      expect(await kept(column!)).toBe(true);
      await browserExpect(extra).toHaveAttribute(
        "data-extra",
        "left: Remember this note",
      );
      write(
        "extras",
        notesPlugin.replace(
          'body.contentEditable = "true";',
          'throw Error("Note render failed");',
        ),
      );
      await turn("extras", "update");
      await browserExpect(
        page.getByText("“extras” couldn’t draw this pane."),
      ).toBeVisible();
      write("extras", notesPlugin);
      await turn("extras", "update");
      await editing.fill("Still editing");
      await turn("extras", "off");
      await browserExpect(extra).toHaveAttribute(
        "data-extra",
        "Waiting for save",
      );
      await page.getByText("Still editing").fill("Saved before leaving");
      await browserExpect(extra).toHaveAttribute(
        "data-extra",
        "left: Saved before leaving",
      );
      await browserExpect(notesButton).toHaveCount(0);
      await turn("extras", "on");
      await browserExpect(page.getByText("Saved before leaving")).toBeVisible();
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="agents"]').click();
      await browserExpect(page.getByText("Built by a plugin")).toBeVisible();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: /^Explorer/ }).click();
      const explorer = page.locator('.pane-col[data-pane="explorer"]');
      const notes = page.locator('.pane-col[data-pane="plugin.extras.chat"]');
      await browserExpect(explorer).toBeVisible();
      await openAgent(page, agent);
      await browserExpect(notes).toHaveCount(1);
      await browserExpect(explorer).toBeVisible();
      await page.goto("about:blank");
      await turn("extras", "off");
      await openAgent(page, agent);
      await browserExpect(explorer).toBeVisible();
      await browserExpect(notes).toHaveCount(0);
      await page.goto("about:blank");
      await turn("extras", "on");
      await openAgent(page, agent);
      await browserExpect(notes).toHaveCount(1);
      await browserExpect(explorer).toBeVisible();
      await page.getByRole("tab", { name: "Extra notes", exact: true }).click();
      const draft = notes.locator("[contenteditable]");
      await draft.focus();
      await page.setViewportSize({ width: 412, height: 860 });
      await browserExpect(notes).toHaveClass(/mobile-active/);
      await draft.press("Enter");
      const item = page.getByRole("tab", { name: "First note", exact: true });
      const editor = page.locator('[data-note="First note"]');
      await editor.fill("Still editing");
      await page.setViewportSize({ width: 1280, height: 860 });
      await item.waitFor();
      await browserExpect(editor).toHaveText("Still editing");
      await editor.fill("Guard error");
      await page
        .getByRole("button", { name: "Close First note", exact: true })
        .click();
      await browserExpect(editor).toHaveText("Guard error");
      await editor.fill("Still editing");
      await editor.press("Shift+Enter");
      const second = page.locator('[data-note="Second note"]');
      await second.focus();
      await page.setViewportSize({ width: 412, height: 860 });
      await browserExpect(second).toBeVisible();
      await browserExpect(editor).toHaveText("Still editing");
      await second.press("Enter");
      await browserExpect(editor).toBeVisible();
      await page.goBack();
      await browserExpect(second).toBeVisible();
      await page.setViewportSize({ width: 1280, height: 860 });
      await page
        .getByRole("button", { name: "Close Second note", exact: true })
        .click();
      await item.click();
      await editor.focus();
      await page.setViewportSize({ width: 412, height: 860 });
      await browserExpect(editor).toBeVisible();
      await editor.press("Enter");
      await browserExpect(editor).toHaveText("Still editing");
      await page.setViewportSize({ width: 1280, height: 860 });
      await item.waitFor();
      await turn("extras", "off");
      await browserExpect(editor).toHaveAttribute("data-blocked", "pending");
      await editor.dispatchEvent("reject-note");
      await browserExpect(editor).toHaveAttribute("data-blocked", "failed");
      await browserExpect(editor).toHaveText("Still editing");
      await editor.fill("Saved");
      await browserExpect(item).toHaveCount(0);
      await openAgent(page, agent);
      await browserExpect(explorer).toBeVisible();
      await browserExpect(notes).toHaveCount(0);
      await turn("extras", "on");
      await browserExpect(item).toBeVisible();
      await page.goto("about:blank");
      write(
        "extras",
        notesPlugin.replace(
          "tab: (key: string) => (",
          "tab: (key: string) => key === 'First note' ? null : (",
        ),
      );
      await turn("extras", "update");
      await openAgent(page, agent);
      await browserExpect(explorer).toBeVisible();
      await browserExpect(notes).toHaveCount(1);
      await browserExpect(item).toHaveCount(0);
      await page.getByRole("tab", { name: "Extra notes", exact: true }).click();
      await draft.fill("Still editing");
      await draft.dblclick();
      await browserExpect(extra).toHaveAttribute(
        "data-extra",
        "Waiting for save",
      );
      await browserExpect(draft).toHaveText("Still editing");
      await draft.fill("Saved before skipping");
      await browserExpect(notes).toHaveCount(0);
      await browserExpect(extra).toHaveAttribute(
        "data-extra",
        "left: Saved before skipping",
      );
      await turn("extras", "off");
      await browserExpect(notes).toHaveCount(0);

      const tabsPlugin = (
        file: string,
      ) => `import { documentTabs } from "recurse/document-view";
        import { html } from "lit";
        export default ({ name, agent, signal, wrap }: any) => {
          const open = documentTabs("artifact", signal, () => ({
            agent: agent().id, path: "${file}.txt", url: "/api/version",
            comment: {id:name, version:"1", path:"${file}.txt"}
          }));
          wrap("message.footer", (next:any) => (...args:any[]) =>
            html\`<button @click=\${()=>open("one")}>\${name}</button>\${next(...args)}\`);
        }`;
      write("letters", tabsPlugin("first"));
      await turn("letters", "on");
      write("numbers", tabsPlugin("second"));
      await turn("numbers", "on");
      await openAgent(page, agent);
      const tabName = (name: string) =>
        page.getByRole("tab", { name: name + ".txt", exact: true });
      const fileButton = (name: string) =>
        page.getByRole("button", { name, exact: true }).last();
      await fileButton("numbers").waitFor();
      await fileButton("letters").click();
      await browserExpect(tabName("first")).toBeVisible();
      write("letters", tabsPlugin("new"));
      await turn("letters", "update");
      await tabName("new").waitFor();
      await page.getByRole("tab", { name: "Chat", exact: true }).click();
      await fileButton("numbers").click();
      await tabName("second").waitFor();
      await turn("numbers", "off");
      await tabName("second").waitFor({ state: "detached" });
      await tabName("new").waitFor();
      write(
        "letters",
        tabsPlugin("new").replace("agent().id", "agent().missing.id"),
      );
      await turn("letters", "update");
      await page
        .getByRole("tab", { name: "File unavailable", exact: true })
        .click();
      await browserExpect(
        page.getByText("Couldn’t open this file."),
      ).toBeVisible();
      await page
        .getByRole("button", { name: "Close File unavailable", exact: true })
        .click();
      await browserExpect(
        page.getByRole("tab", { name: "File unavailable", exact: true }),
      ).toHaveCount(0);
      await turn("letters", "off");

      write(
        "watcher",
        `export default ({ wrap }: any) => {
          wrap("message.footer", () => () => "Watched");
          let seen = 0;
          new MutationObserver(() => {
            throw new Error("Saw change " + ++seen);
          }).observe(document.body, { childList: true, subtree: true, characterData: true });
        };`,
      );
      await openAgent(page, agent);
      await answer(page, 129).waitFor();
      let reports = 0;
      page.on("request", (sent) => {
        if (sent.url().endsWith("/plugins/own/error")) reports++;
      });
      await turn("watcher", "on");
      await page
        .locator("#plugin-notice")
        .getByText(/Saw change/)
        .waitFor();
      await browserExpect(page.getByText("Watched")).toHaveCount(0);
      await input.fill("Still works");
      await browserExpect(input).toHaveValue("Still works");
      await input.fill("");
      await turn("watcher", "off");
      await browserExpect(page.locator("#plugin-notice")).toBeHidden();
      expect(reports).toBeGreaterThan(0);
      expect(reports).toBeLessThanOrEqual(3);
      expect(desktop.errors.join()).toContain("Saw change");
      await openAgent(page, agent);
      await answer(page, 129).waitFor();

      const guide = readFileSync(PLUGINS_SKILL, "utf8");
      write(
        "words",
        `import { html } from "lit";
        export default ({ wrap, settings }: any) =>
          wrap("message.footer", (next: any) => (message: any, agent: string) =>
            html\`<small>\${message.content.split(/\\s+/).length} \${settings.label}</small>\${next(message, agent)}\`);`,
      );
      writeFileSync(
        join(folder, "words", "contract.ts"),
        `import { Type } from "typebox";export const settings=Type.Object({label: Type.String({ title:"Count label", default:"words" })});`,
      );
      await openAgent(page, agent);
      const last = (await answer(page, 129).elementHandle())!;
      write(
        "late",
        `import { html } from "lit";
        export default async ({ wrap, fetch }: any) => {
          wrap("message.footer", () => () => html\`<i class="late"></i>\`);
          await fetch("/wait");
        };`,
      );
      let start = () => {};
      const started = new Promise<void>((resolve) => (start = resolve));
      await page.route("**/plugins/late/wait", async (route) => {
        await started;
        await route.fulfill({ body: "" });
      });
      const starting = page.waitForRequest("**/plugins/late/wait");
      await turn("late", "on");
      await starting;
      await turn("late", "off");
      await turn("words", "on");
      start();
      await browserExpect(page.getByText("2 words").last()).toBeVisible();
      await browserExpect(page.locator(".late")).toHaveCount(0);
      await openPlugins();
      const label = own.getByLabel("Count label");
      await browserExpect(label).toHaveValue("words");
      await label.fill("terms");
      write(
        "broken-footer",
        `export default ({wrap}) => wrap("message.footer", () => () => {throw Error("Broken footer")})`,
      );
      await turn("broken-footer", "on");
      await browserExpect(
        own.getByRole("alert").filter({ hasText: "Broken footer" }),
      ).toBeVisible();
      await browserExpect(label).toBeFocused();
      await browserExpect(label).toHaveValue("terms");
      await turn("broken-footer", "off");
      await label.press("Tab");
      await browserExpect(
        own.getByText("Saved", { exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await browserExpect(page.getByText("2 terms").last()).toBeVisible();
      await turn("words", "off");
      await browserExpect(page.getByText("2 terms")).toHaveCount(0);
      expect(await kept(last)).toBe(true);

      write("notice-list", "");
      for (const [, file, code] of guide.matchAll(
        /^`(\S+)`\n\n```\w+\n([^]*?)^```/gm,
      ))
        writeFileSync(join(folder, "notice-list", file!), code!);
      await turn("notice-list", "on");
      const quiet = page.getByLabel("Send none for agents titled");
      const openOptions = async () => {
        await openAgent(page, agent);
        await openSettingsPanel(page);
        await page.locator('#settings-nav button[data-cat="agents"]').click();
      };
      await openOptions();
      await browserExpect(quiet).toHaveValue("Quiet");
      const saved = "**/plugins/notice-list/quiet";
      await page.route(saved, (route) => route.abort());
      await quiet.fill("Lost");
      await quiet.press("Tab");
      await page.getByText("Not saved.").waitFor();
      await page.unroute(saved);
      const saving = page.waitForResponse(saved);
      await quiet.fill("Silent");
      await quiet.press("Tab");
      expect((await saving).ok()).toBe(true);
      await openOptions();
      await browserExpect(quiet).toHaveValue("Silent");
      await turn("notice-list", "off");

      await phone.page.goto(`${base}plugins/off`);
      await phone.page.getByRole("button", { name: "Turn all off" }).tap();
      await browserExpect(desktop.page.locator(".star")).toHaveCount(0);
      await browserExpect(
        desktop.page.locator(`#agent-list [data-id="${agent}"] .time`),
      ).toBeAttached();
      await phone.page.getByRole("button", { name: "Open Recurse" }).tap();
      await phone.page.locator(`#agent-list [data-id="${agent}"]`).waitFor();
      await phone.page.goto("about:blank");

      write("log", "export default () => {};");
      writeFileSync(
        join(folder, "log", "server.ts"),
        `export default ({ wrap }) => wrap("http.request", () => () => { throw new Error("Log file not found."); });`,
      );
      await turn("log", "on");
      for (let i = 0; i < 3; i++) await request("");
      await openAgent(page, agent);
      await openPlugins();
      await browserExpect(own.getByRole("alert")).toContainText(
        "Skipping this plugin’s changes after 3 errors",
      );
      await turn("log", "off");
      await desktop.page.goto("about:blank");
      const loop = `{
        const request = new XMLHttpRequest();
        request.open("GET", "/api/version?stuck", false);
        request.send();
        while (!request.responseText);
      }`;
      for (const stuck of [
        `() => ${loop}`,
        `({ wrap }: any) => wrap("message.footer", () => () => ${loop})`,
      ]) {
        write("stuck", `export default ${stuck};`);
        await turn("stuck", "update");
        const first = await phone.context.newPage();
        await first.goto(`${base}#agent=${agent}`);
        await answer(first, 129).waitFor();
        const frozen = new Promise<void>((resolve) => {
          void first.route("**/api/version?stuck", async (route) => {
            await route.fulfill({ body: "" });
            resolve();
          });
        });
        await turn("stuck", "on");
        await frozen;
        const next = await phone.context.newPage();
        await next.addInitScript(() => {
          const now = Date.now;
          Date.now = () => now() + 10_000;
        });
        await openAgent(next, agent);
        await answer(next, 129).waitFor();
        await showAgentList(next);
        const stopped = next.locator("#plugin-notice");
        await stopped.getByText(/stuck/).waitFor();
        await first.close();
        await openAgent(next, agent);
        await answer(next, 129).waitFor();
        await showAgentList(next);
        await stopped.getByText(/stuck/).waitFor();
        await next.goto(`${base}plugins/off`);
        await next.getByRole("button", { name: "Turn all off" }).tap();
        await next.getByRole("button", { name: "Open Recurse" }).tap();
        await next.locator(`#agent-list [data-id="${agent}"]`).waitFor();
        await browserExpect(stopped).toBeHidden();
        const again = next.waitForRequest("**/api/version?stuck");
        await turn("stuck", "on");
        await again;
        await turn("stuck", "off");
        await next.close();
      }

      const doc = (await (
        await request("__browser-test/seed-artifact-sections", {
          markdown: "# A copied page\n\nRead on.",
        })
      ).json()) as { agent: string; id: string };
      const copy = await desktop.context.newPage();
      const gate = Promise.withResolvers<void>();
      await copy.route("**/plugins/artifacts/*/web.js", async (route) => {
        await gate.promise;
        await route.continue();
      });
      const script = copy.waitForRequest("**/plugins/artifacts/*/web.js");
      await copy.goto(`${base}#agent=${doc.agent}&artifact=${doc.id}`, {
        waitUntil: "domcontentloaded",
      });
      await script;
      await copy.locator(`.agent.selected[data-id="${doc.agent}"]`).waitFor();
      gate.resolve();
      await copy.getByRole("heading", { name: "A copied page" }).waitFor();
      await copy.getByRole("button", { name: "Edit", exact: true }).click();
      await copy
        .getByRole("textbox", { name: "Doc text" })
        .getByText("Read on.")
        .waitFor();
      await copy.close();

      for (const { errors } of [desktop, phone, guest])
        expect(errors.filter((text) => !text.includes("Saw change"))).toEqual(
          [],
        );
    } finally {
      for (const { context } of [desktop, phone, guest]) await context.close();
      await stopServer(server);
    }
  },
  // Feature: #4442 a plugin's files replace Recurse's in the served page; guests, and a browser where that page breaks, get Recurse's own.
  async function test_plugin_replaces_page_files(browser) {
    const server = await startServer({ auth: true });
    const { base } = server;
    const request = (path: string, body?: unknown, cookie = server.cookie) =>
      fetch(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          cookie,
          "content-type": "application/json",
          origin: base.slice(0, -1),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const folder = join(server.data, "data", "plugins", "rows");
    const file = join(folder, "page/sidebar/agent-row.ts");
    mkdirSync(join(folder, "page/sidebar"), { recursive: true });
    writeFileSync(
      join(folder, "plugin.json"),
      JSON.stringify({ name: "rows" }),
    );
    const write = (more: string) =>
      writeFileSync(
        file,
        `import { html } from "lit";
        import * as original from "./agent-row.original.js";
        export * from "./agent-row.original.js";
        export const agentRowT: typeof original.agentRowT = (...args) =>
          html\`<div class="wrapped">\${original.agentRowT(...args)}</div>\`;
        ${more}`,
      );
    const change = (action: string) =>
      request("api/settings/plugins/own", { name: "rows", action });
    const errors = async () => {
      const reply = await request("api/settings/plugins");
      const { own } = (await reply.json()) as {
        own: { name: string; error: string | null }[];
      };
      return own.find((p) => p.name === "rows")!.error ?? "";
    };
    const agent = "plugin-history";
    await request("__browser-test/seed-durable-history", { agent });
    const { context, page } = await openPage(browser, {
      viewport: { width: 1280, height: 860 },
    });
    let loads = 0;
    page.on("request", (sent) => {
      if (sent.isNavigationRequest()) loads++;
    });
    const checked = () => page.waitForResponse("**/api/version");
    const wrapped = page.locator("#agent-list .wrapped");
    const rows = page.locator(`#agent-list [data-id="${agent}"]`);
    try {
      await addServerCookie(context, server);
      await page.goto(base);
      await rows.waitFor();
      write(
        'addEventListener("break", () => setInterval(() => { throw new Error("thrown later"); }));',
      );
      const hide = (hidden: boolean) =>
        page.evaluate((value) => {
          Object.defineProperty(document, "hidden", {
            configurable: true,
            value,
          });
          document.dispatchEvent(new Event("visibilitychange"));
        }, hidden);
      await hide(true);
      const version = Promise.withResolvers<void>();
      await page.route(`${base}api/version`, async (route) => {
        await version.promise;
        await route.continue();
      });
      writeFileSync(
        join(folder, "web.ts"),
        `export default () => {
        if (document.body.dataset.version === "browser-e2e-current") throw Error("old page");
      }`,
      );
      expect((await change("on")).status).toBe(200);
      const unexpected: string[] = [];
      page.on("request", (request) => {
        if (loads === 1 && /plugins\/(rows\/|own\/error)/.test(request.url()))
          unexpected.push(request.url());
      });
      const reconnect = page.waitForResponse(`${base}api/tree/events*`);
      const refreshed = page.waitForResponse(`${base}api/tree`);
      await hide(false);
      await reconnect;
      await refreshed;
      version.resolve();
      await wrapped.first().waitFor();
      expect(unexpected).toEqual([]);
      expect(await errors()).toBe("");
      expect(loads).toBe(2);
      await checked();
      await checked();
      expect(loads).toBe(2);

      await page.evaluate(() => dispatchEvent(new Event("break")));
      write("");
      expect((await change("update")).status).toBe(200);
      await browserExpect.poll(() => loads).toBe(3);
      await wrapped.first().waitFor();
      expect(await errors()).toBe("");

      const link = (await (
        await request("api/settings/share-links", { label: "Review", agent })
      ).json()) as { path: string };
      const guest = await openPage(browser, {
        viewport: { width: 412, height: 860 },
      });
      await guest.page.goto(`${base}${link.path.slice(1)}`);
      await guest.page.locator("#messages .msg").first().waitFor();
      const guestCookie = (await guest.context.cookies())
        .map(({ name, value }) => `${name}=${value}`)
        .join("; ");
      const shell = await (await request("")).text();
      const builds = /recurseOpening\.start\("(\w+)"/.exec(shell)![1]!;
      const script = /plugins\/_page\/(\w+)\/app\.js/.exec(shell)!;
      expect((await request(script[0])).status).toBe(200);
      expect((await request(script[0], undefined, guestCookie)).ok).toBe(false);
      for (const [path, cookie] of [
        ["", guestCookie],
        ["login", ""],
        ["plugins/off", server.cookie],
      ] as const)
        expect(
          await (await request(path, undefined, cookie)).text(),
        ).not.toContain("_page");

      write("export const agentRowT2: number = 'text';");
      expect(await (await change("update")).text()).toContain(
        "rows: web/sidebar/agent-row.ts(",
      );
      await page.reload();
      await wrapped.first().waitFor();

      await page.goto("about:blank");
      await context.addCookies([
        { name: "recurse_plugins", value: `${builds}.1000`, url: base },
      ]);
      await page.goto(base);
      await rows.waitFor();
      await browserExpect(wrapped).toHaveCount(0);
      await browserExpect.poll(errors).toContain("stopped responding");

      write('throw new Error("broken on purpose");');
      const broken = page.waitForEvent("pageerror", (error) =>
        error.message.includes("broken on purpose"),
      );
      expect((await change("update")).status).toBe(200);
      await broken;
      await browserExpect.poll(errors).toContain("broken on purpose");
      await rows.waitFor();
      await browserExpect(wrapped).toHaveCount(0);

      await page.goto("about:blank");
      write("");
      const drawing = join(folder, "page/thread-render");
      mkdirSync(drawing);
      writeFileSync(
        join(drawing, "turn-view.ts"),
        `import * as original from "./turn-view.original.js";
        export * from "./turn-view.original.js";
        export const visibleAssistant: typeof original.visibleAssistant =
          () => { throw new Error("no replies"); };`,
      );
      expect((await change("update")).status).toBe(200);
      await page.goto(`${base}#agent=${agent}`);
      await page.locator("#messages .msg.assistant").first().waitFor();
      await browserExpect(wrapped).toHaveCount(0);
      await browserExpect.poll(errors).toContain("no replies");

      rmSync(drawing, { recursive: true });
      expect((await change("update")).status).toBe(200);
      await wrapped.first().waitFor();
      expect(await errors()).toBe("");
      await request("plugins/off", {});
      await wrapped.first().waitFor({ state: "detached" });
      await rows.waitFor();
    } finally {
      await stopServer(server);
    }
  },
];

if (import.meta.main) await runBrowserTests([["page-plugins", tests]]);
