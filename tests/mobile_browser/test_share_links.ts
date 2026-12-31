import { expect } from "bun:test";
import { join } from "node:path";
import { expect as browserExpect } from "playwright/test";
import type { Page } from "playwright";
import {
  openPage,
  runBrowserTests,
  screenshot,
  startServer,
  stopServer,
  type BrowserTest,
} from "./harness";
import { gotoRoot, openSettingsPanel, showAgentList } from "./app_page";
import { openPhonePane } from "./pane_layout";
import { expectHitCorners, themeColors } from "./page_checks";
import { generateTheme, themePalettes } from "../../src/themes";
import { get, publish } from "../../src/extensions/plugins/artifacts";
import { addComment } from "../../src/extensions/plugins/artifacts/artifacts/index";
import { closeDetails, showCategory } from "./settings_support";

const git = async (cwd: string, ...args: string[]) => {
  const run = Bun.spawn(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  expect(await run.exited).toBe(0);
};

async function openPane(page: Page, width: number, pane: "explorer" | "diff") {
  if (width <= 700)
    await openPhonePane(page, pane === "explorer" ? "Explorer" : "Changes");
  else await page.locator(`.rail-btn[data-pane="${pane}"]`).click();
  await page.locator(`.pane-col[data-pane="${pane}"]`).waitFor();
}

export const tests: BrowserTest[] = [
  // Feature: #4063 guests open a share link, read its subtree with Explorer and Changes, and never see owner controls.
  async function test_share_link_guest_reads_subtree(browser) {
    const server = await startServer({ auth: true });
    const repo = join(server.data, "target-repo");
    await Bun.write(join(repo, "a.txt"), "base\n");
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "base");
    await Bun.write(join(repo, "a.txt"), "base\nguest can see this line\n");
    const ownerRequest = (path: string, body?: unknown) =>
      fetch(`${server.base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          cookie: server.cookie,
          "content-type": "application/json",
          origin: server.base.slice(0, -1),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    try {
      const { agent } = (await (
        await ownerRequest("__browser-test/seed-durable-rejected", {
          agent: "shared-failure",
          kind: "bad-request",
          errorMessage: '400: {"message":"Private provider detail"}',
        })
      ).json()) as { agent: string };
      await ownerRequest(`api/conversations/${agent}/rename`, {
        title: "Helper",
      });
      const payload = `<img src=x onerror="window.__guestXss=1"> payload`;
      expect(
        (
          await ownerRequest(`api/conversations/${agent}/deliver`, {
            content: payload,
          })
        ).ok,
      ).toBe(true);
      for (const width of [1280, 390]) {
        const link = (await (
          await ownerRequest("api/settings/share-links", {
            label: `Review ${width}`,
            agent: server.root,
          })
        ).json()) as { path: string };
        const secret = link.path.split("#")[1]!;
        const phone = width <= 700;
        const { context, page, errors } = await openPage(browser, {
          viewport: { width, height: 844 },
          touch: phone,
        });
        const refused: string[] = [];
        page.on("response", (response) => {
          if (response.status() === 401 || response.status() === 403)
            refused.push(`${response.status()} ${response.url()}`);
        });
        try {
          await page.goto(`${server.base}${link.path.slice(1)}`);
          await page.waitForURL(/#agent=/);
          expect(page.url()).toBe(
            `${server.base}#agent=${encodeURIComponent(server.root)}`,
          );
          expect(page.url()).not.toContain(secret);
          await showAgentList(page);
          await browserExpect(page.locator("#brand-name")).toHaveText(
            /^Shared link · .+/,
          );
          await page.locator(".agent").filter({ hasText: "Helper" }).click();
          await browserExpect(page.locator("#messages")).toContainText(payload);
          expect(await page.locator('#messages img[src="x"]').count()).toBe(0);
          expect(
            await page.evaluate(() => (globalThis as any).__guestXss),
          ).toBeUndefined();
          if (!phone) {
            await page.getByText("First answer.", { exact: true }).waitFor();
            await ownerRequest(`api/conversations/${agent}/deliver`, {
              content: "Rejected question",
            });
          }
          const failure = page.locator(".msg.assistant .error-note");
          await browserExpect(failure).toHaveText("400:");
          await browserExpect(failure).toHaveAttribute("title", "400:");
          const view = await context.request.get(
            `${server.base}api/conversations/${agent}/view`,
          );
          expect(view.ok()).toBeTrue();
          expect(await view.text()).not.toContain("Private provider detail");
          await openPane(page, width, "explorer");
          await browserExpect(
            page.locator('.pane-col[data-pane="explorer"] .explorer-row', {
              hasText: "a.txt",
            }),
          ).toBeVisible();
          await openPane(page, width, "diff");
          await browserExpect(
            page.locator('.pane-col[data-pane="diff"]'),
          ).toContainText("guest can see this line");
          await screenshot(page, `share-links/guest-${width}`);
          for (const absent of [
            "#settings-btn",
            "#new-top",
            "#new-list",
            "#input",
            "#model-trigger",
            "#trash-btn",
            "#takeover-btn",
            "#share-link-btn",
            ".diff-add-comment",
            ".diff-base-btn",
          ])
            await browserExpect(page.locator(absent)).toHaveCount(0);
          await page.keyboard.press("Escape");
          await page.keyboard.type("tt");
          await browserExpect(page.locator("#input")).toHaveCount(0);
          expect(refused).toEqual([]);
          expect(errors).toEqual([]);
        } finally {
          await context.close();
        }
      }
    } finally {
      await stopServer(server);
    }
  },
  // Regression: #4290 The guest send and stop test (#4066) injected a file while Attach was disabled.
  async function test_share_link_guest_sends_and_stops(browser) {
    const server = await startServer({ auth: true });
    try {
      const ownerRequest = (path: string, body: unknown) =>
        fetch(`${server.base}${path}`, {
          method: "POST",
          headers: {
            cookie: server.cookie,
            "content-type": "application/json",
            origin: server.base.slice(0, -1),
          },
          body: JSON.stringify(body),
        });
      const { agent } = (await (
        await ownerRequest("__browser-test/seed-durable-stop", {
          agent: "guest-talk",
          title: "Talk",
          permissions: {
            name: "guest-safe",
            set: { tools: ["artifact"], messages: "tree", subagents: "none" },
          },
        })
      ).json()) as { agent: string };
      const link = (await (
        await ownerRequest("api/settings/share-links", {
          label: "Chat",
          agent,
          can_message: true,
        })
      ).json()) as { path: string };
      const { context, page, errors } = await openPage(browser, {
        viewport: { width: 1280, height: 844 },
      });
      const refused: string[] = [];
      page.on("response", (response) => {
        if (response.status() === 401 || response.status() === 403)
          refused.push(`${response.status()} ${response.url()}`);
      });
      const tree = Promise.withResolvers<void>();
      await page.route("**/api/tree**", async (route) => {
        await tree.promise;
        await route.continue();
      });
      try {
        await page.goto(`${server.base}${link.path.slice(1)}`);
        await page.waitForURL(/\/name#agent=/);
        await page.getByLabel("Your name").fill("Visitor");
        await page.getByRole("button", { name: "Continue" }).click();
        await page.waitForURL(/\/#agent=/);
        const attach = page.getByRole("button", {
          name: "Add photos and files",
        });
        await browserExpect(attach).toBeDisabled();
        tree.resolve();
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser"),
          attach.click(),
        ]);
        await chooser.setFiles({
          name: "note.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("guest attachment"),
        });
        await browserExpect(page.locator("#attachments")).toContainText(
          "note.txt",
        );
        await page.locator("#input").fill("Please look at this");
        await page.locator("#send").click();
        const name = (await page.locator("#brand-name").textContent())!.replace(
          "Shared link · ",
          "",
        );
        const sent = page
          .locator("#messages .msg.user")
          .filter({ hasText: "Please look at this" });
        await browserExpect(sent).toContainText("note.txt");
        await browserExpect(page.locator("#messages")).toContainText(
          `${name} (shared link "Chat")`,
        );
        await page.locator("#send.stop").click();
        await page.locator("#send.stop.armed").click();
        await browserExpect(page.locator("#send.stop")).toHaveCount(0);
        await screenshot(page, "share-links/guest-message-1280");
        await page.setViewportSize({ width: 390, height: 844 });
        await browserExpect(page.locator("#input")).toBeVisible();
        await screenshot(page, "share-links/guest-message-390");
        await browserExpect(page.locator("#model-trigger")).toHaveCount(0);
        await browserExpect(page.locator("#send-menu")).toHaveCount(0);
        await page.getByRole("button", { name: "Back to agents" }).click();
        const rename = page.getByRole("link", {
          name: "Visitor, change your name",
        });
        await expectHitCorners(rename);
        await screenshot(page, "share-links/guest-list-390");
        await rename.click();
        await page.getByLabel("Your name").fill("Owner");
        await page.getByRole("button", { name: "Save" }).click();
        await browserExpect(page.locator("#brand-name")).toHaveText(
          "Shared link · Owner",
        );
        expect(refused).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        tree.resolve();
        await context.close();
      }
    } finally {
      await stopServer(server);
    }
  },
  // Regression: #4297 Copy link exposed the conversation; leaving phone layout could abort reopening the link (#4224, #4063).
  async function test_artifact_copy_link_shares_only_one_artifact(browser) {
    const server = await startServer({ auth: true });
    const ownerRequest = (path: string, body: unknown) =>
      fetch(`${server.base}${path}`, {
        method: "POST",
        headers: {
          cookie: server.cookie,
          "content-type": "application/json",
          origin: server.base.slice(0, -1),
        },
        body: JSON.stringify(body),
      });
    try {
      const { agent, id } = (await (
        await ownerRequest("__browser-test/seed-artifact-sections", {
          markdown:
            "# Shared report\n\nOnly this report is shared.\n\n## Field checks\n\n- [x] Record counts\n- [ ] Review results\n\n| Site | Count |\n| --- | ---: |\n| Lake | 12 |\n| Marsh | 8 |\n\n[Counts](counts.txt) and [Notes](notes.md)\n",
        })
      ).json()) as { agent: string; id: string };
      const dirs = {
        artifactsDir: join(server.data, "data", "artifact_repos"),
        trashDir: join(server.data, "data", "trash"),
      };
      const repo = String((await get(dirs, agent, id)).repo_path);
      await Bun.write(join(repo, "counts.txt"), "Lake: 12");
      await Bun.write(join(repo, "notes.md"), "# Field notes");
      await publish(dirs, agent, id);
      const owner = await openPage(browser, {
        viewport: { width: 1280, height: 844 },
        permissions: ["clipboard-read", "clipboard-write"],
      });
      const [name, value] = server.cookie.split(/=(.*)/s) as [string, string];
      await owner.context.addCookies([{ name, value, url: server.base }]);
      let copied = "";
      try {
        await owner.page.goto(`${server.base}#agent=${agent}&artifact=${id}`);
        await owner.page
          .getByRole("button", { name: "Edit", exact: true })
          .click();
        const edit = owner.page.getByRole("textbox", { name: "Doc text" });
        const summary = edit.getByText("Only this report is shared.");
        const image = await owner.page.evaluate(async () => {
          const canvas = document.createElement("canvas");
          canvas.width = 224;
          canvas.height = 88;
          const pen = canvas.getContext("2d")!;
          pen.fillStyle = "#dbece8";
          pen.fillRect(0, 0, 224, 88);
          pen.font = "15px sans-serif";
          pen.fillStyle = "#0c6557";
          pen.fillText("Lake", 12, 32);
          pen.fillText("Marsh", 12, 64);
          pen.fillRect(78, 16, 120, 20);
          pen.fillRect(78, 48, 80, 20);
          const data = canvas.toDataURL();
          const png = await (await fetch(data)).blob();
          await navigator.clipboard.write([
            new ClipboardItem({ "image/png": png }),
          ]);
          return data.split(",")[1]!;
        });
        await summary.click();
        await owner.page.keyboard.press("End");
        const nextSave = () =>
          owner.page.waitForResponse(
            (response) =>
              response.url().endsWith(`/api/artifacts/${id}/edit`) &&
              response.ok(),
          );
        const upload = Promise.withResolvers<void>();
        await owner.page.route(
          "**/api/attachments?**",
          async (route) => {
            await upload.promise;
            await route.continue();
          },
          { times: 1 },
        );
        try {
          await owner.page.keyboard.press("Control+v");
          await browserExpect(
            owner.page.getByText("Uploading image…", { exact: true }),
          ).toBeVisible();
          await owner.page
            .getByRole("button", { name: "Done", exact: true })
            .click();
          await browserExpect(
            owner.page.getByText(
              "Wait for the image upload, then choose Done.",
              { exact: true },
            ),
          ).toBeVisible();
          await browserExpect(edit).toBeEditable();
        } finally {
          upload.resolve();
        }
        await nextSave();
        await browserExpect(edit.locator("img")).toHaveJSProperty(
          "naturalWidth",
          224,
        );
        await screenshot(owner.page, "doc-pasted-1280");
        await owner.page.setViewportSize({ width: 412, height: 844 });
        await edit.getByText("Field checks", { exact: true }).first().click();
        await owner.page.keyboard.press("End");
        const picking = owner.page.waitForEvent("filechooser");
        const saved = nextSave();
        const more = owner.page.getByRole("combobox", {
          name: "More formatting",
        });
        await expectHitCorners(more);
        await more.click();
        await owner.page.keyboard.type("ins");
        await owner.page.keyboard.press("Enter");
        await (
          await picking
        ).setFiles({
          name: "Survey.png",
          mimeType: "image/png",
          buffer: Buffer.from(image, "base64"),
        });
        await saved;
        await browserExpect(edit.getByAltText("Survey")).toHaveJSProperty(
          "naturalWidth",
          224,
        );
        await screenshot(owner.page, "doc-picker-412");
        await owner.page.setViewportSize({ width: 1280, height: 844 });
        await owner.page.goto(
          `${server.base}#agent=${agent}&artifact=${id}&view=artifact`,
        );
        await owner.page.reload();
        await browserExpect(owner.page.locator(".report-doc img")).toHaveCount(
          2,
        );
        await owner.page
          .getByRole("button", { name: "Copy link", exact: true })
          .click();
        await browserExpect(
          owner.page.locator(".artifact-copy-status", {
            hasText: "Share link copied (view only, 7 days)",
          }),
        ).toBeVisible();
        copied = await owner.page.evaluate(() =>
          (globalThis as any).navigator.clipboard.readText(),
        );
        expect(owner.errors).toEqual([]);
      } finally {
        await owner.context.close();
      }
      expect(copied).toMatch(
        new RegExp(
          `^${server.base}shared/[a-f0-9]{16}\\?artifact=${id}#[a-f0-9]{64}$`,
        ),
      );
      const listed = (await (
        await fetch(`${server.base}api/settings/share-links`, {
          headers: { cookie: server.cookie },
        })
      ).json()) as {
        label: string;
        agent: { id: string };
        version: string;
        can_message: boolean;
      }[];
      expect(listed).toMatchObject([
        {
          label: "Section links",
          agent: { id: agent },
          can_message: false,
        },
      ]);
      const version = listed[0]!.version;
      await ownerRequest(`api/artifacts/${id}/comments?agent=${agent}`, {
        version,
        quote: "Only this report is shared.",
        text: "Check the counts",
      });
      await addComment(
        dirs,
        agent,
        id,
        {
          id: `agent.${agent}`,
          kind: "agent",
          name: "Owner",
          moderator: true,
        },
        {
          version,
          quote: "Only this report is shared.",
          text: "Counts checked",
        },
      );
      const landing = `${server.base}#agent=${agent}&artifact=${id}&view=artifact&version=${version}`;
      const { context, page, errors } = await openPage(browser, {
        viewport: { width: 1280, height: 844 },
      });
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.method() !== "GET" && request.url().includes("/comments"))
          writes.push(`${request.method()} ${request.url()}`);
      });
      try {
        await page.goto(copied);
        await browserExpect(
          page.locator(".report-doc").getByText("Only this report is shared."),
        ).toBeVisible();
        const cards = page.locator(".comment-thread");
        await browserExpect(cards.locator(".report-comment-body")).toHaveText([
          "Check the counts",
          "Counts checked",
        ]);
        await browserExpect(cards.locator(".report-comment-meta")).toHaveText([
          "Owner",
          "Owner · Agent",
        ]);
        await browserExpect(
          page.getByRole("button", { name: /^(Resolve|Reply)/ }),
        ).toHaveCount(0);
        await browserExpect(
          page.getByText(/couldn’t be marked sent/),
        ).toHaveCount(0);
        expect(writes).toEqual([]);
        const report = page.locator(".report-doc");
        await browserExpect(report.locator("img")).toHaveCount(2);
        for (const img of await report.locator("img").all())
          await browserExpect(img).toHaveJSProperty("naturalWidth", 224);
        await browserExpect(
          page.getByRole("button", { name: "Edit", exact: true }),
        ).toHaveCount(0);
        const other = (await (
          await ownerRequest("__browser-test/publish-review-artifact", {
            agent,
            markdown: "Private",
          })
        ).json()) as { id: string };
        for (const path of [
          `conversations/${agent}/view`,
          "tree",
          `conversations/${agent}`,
          `subagent-tool/conversations/${agent}/transcript`,
          `conversations/${agent}/files`,
          `conversations/${agent}/tree`,
          `conversations/${agent}/diff`,
          `artifacts/${other.id}/file?agent=${agent}&path=index.md`,
          `artifacts/${id}/versions?agent=${agent}`,
          `artifacts/revision?agent=${agent}`,
        ]) {
          const response = await page.request.get(`${server.base}api/${path}`);
          expect([403, 404], path).toContain(response.status());
        }
        await page.waitForURL(landing);
        await browserExpect(
          page.getByRole("button", { name: "Show conversation" }),
        ).toHaveCount(0);
        await page.keyboard.press("Escape");
        await browserExpect(
          page.locator("#sidebar, #pane-menu, #main"),
        ).toHaveCount(0);
        const checks = report.getByRole("button", {
          name: "Collapse Field checks",
        });
        await browserExpect(checks).toBeVisible();
        await browserExpect(
          report.getByRole("checkbox", { name: "Record counts" }),
        ).toBeDisabled();
        for (const width of [1280, 412]) {
          await page.setViewportSize({ width, height: 844 });
          await browserExpect(
            page.getByRole("button", { name: "Version history" }),
          ).toHaveCount(0);
          await browserExpect(
            page.getByText(/Shared version from/),
          ).toContainText(version.slice(0, 8));
          await browserExpect(page.locator(".artifact-download")).toBeVisible();
          await screenshot(page, `share-links/doc-${width}`);
          await expectHitCorners(checks);
          await checks.press("Enter");
          await browserExpect(report.locator("table")).toBeHidden();
          await report
            .getByRole("button", { name: "Expand Field checks" })
            .click();
          await browserExpect(report.locator("table")).toBeVisible();
        }
        await page.locator("#panes.overlay .report-doc").waitFor();
        const nextPath = page
          .waitForEvent("framenavigated", (frame) => frame === page.mainFrame())
          .then((frame) => new URL(frame.url()).pathname);
        await page.setViewportSize({ width: 1280, height: 844 });
        await page.locator("#panes:not(.overlay) .report-doc").waitFor();
        await browserExpect(page.locator("#input")).toHaveCount(0);
        expect(
          (
            await page.request.get(
              `${server.base}api/conversations/${server.root}/view`,
            )
          ).status(),
        ).toBe(403);
        expect(
          (
            await page.request.post(
              `${server.base}api/conversations/${agent}/deliver`,
              { data: { content: "hello" } },
            )
          ).status(),
        ).toBe(403);
        await page.goto(
          copied.replace("?", `?agent=${server.root}&view=full&`),
        );
        expect(await nextPath).toBe(new URL(copied).pathname);
        await page.waitForURL(landing);
        await browserExpect(report).toContainText(
          "Only this report is shared.",
        );
        await Bun.write(join(repo, "counts.txt"), "Later count");
        await Bun.write(join(repo, "notes.md"), "# Later notes");
        const later = (await (
          await ownerRequest("__browser-test/publish-review-artifact", {
            agent,
            id,
            markdown: "Updated report",
          })
        ).json()) as { version: string };
        expect(later.version).not.toBe(version);
        const file = `${server.base}api/artifacts/${id}/file?agent=${agent}&path=index.md`;
        expect(
          (await page.request.get(`${file}&version=${later.version}`)).status(),
        ).toBe(403);
        expect(await (await page.request.get(file)).text()).toContain(
          "Only this report is shared.",
        );
        await page.reload();
        await browserExpect(report).toContainText(
          "Only this report is shared.",
        );
        await browserExpect(report.getByAltText("Survey")).toHaveJSProperty(
          "naturalWidth",
          224,
        );
        for (const [name, path, text] of [
          ["Notes", "notes.md", "Field notes"],
          ["Counts", "counts.txt", "Lake: 12"],
        ] as const) {
          const link = report.getByRole("link", { name, exact: true });
          await browserExpect(link).toHaveAttribute("target", "_blank");
          const opened = page.waitForEvent("popup");
          await link.click();
          const tab = await opened;
          await browserExpect(tab.locator("body")).toContainText(text);
          const url = new URL(tab.url());
          expect(url.searchParams.get("path")).toBe(path);
          expect(url.searchParams.get("version")).toBe(version);
          await tab.close();
        }
        for (const hash of [
          `agent=${agent}`,
          `agent=${agent}&artifact=${other.id}`,
        ]) {
          await page.goto(`${server.base}#${hash}`);
          await browserExpect(report).toBeHidden();
          await browserExpect(
            page.getByText("This link only shares Section links"),
          ).toBeVisible();
        }
        const deck = (await (
          await ownerRequest("__browser-test/seed-slide-deck", {})
        ).json()) as { agent: string; id: string; version: string };
        const link = (await (
          await ownerRequest("api/settings/share-links", {
            label: "Slide review",
            agent: deck.agent,
            artifact: deck.id,
            version: deck.version,
          })
        ).json()) as { path: string };
        const settings: string[] = [];
        page.on("request", (request) => {
          const path = new URL(request.url()).pathname;
          if (path.startsWith("/api/settings/")) settings.push(path);
        });
        await page.goto(
          new URL(link.path.replace("#", `?artifact=${deck.id}#`), server.base)
            .href,
        );
        await browserExpect(
          page.locator("body.artifact-only .slide-stage img"),
        ).toHaveJSProperty("naturalWidth", 650);
        const { bg, text } = generateTheme(
          themePalettes.find((p) => p.name === "GitHub Light")!,
        );
        const [background, foreground] = await themeColors(page, bg!, text!);
        const stage = page.locator(".slide-stage");
        await browserExpect(stage.locator(".slide-canvas")).toHaveCSS(
          "background-color",
          background,
        );
        await browserExpect(stage.locator(".slide-element").first()).toHaveCSS(
          "color",
          foreground,
        );
        await page
          .getByRole("button", { name: "Present", exact: true })
          .click();
        await page.keyboard.press("ArrowRight");
        await browserExpect(page.locator(".slide-stage h1")).toHaveText(
          "Stream survey",
        );
        await page.keyboard.press("Escape");
        await browserExpect(page.locator("#input")).toHaveCount(0);
        expect(settings).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    } finally {
      await stopServer(server);
    }
  },
  // Feature: #4063 a revoked link ends the guest's open app on the expired-link page.
  async function test_share_link_revoked_inside_app(browser) {
    const server = await startServer({ auth: true });
    const ownerRequest = (method: string, path: string, body?: unknown) =>
      fetch(`${server.base}${path}`, {
        method,
        headers: {
          cookie: server.cookie,
          "content-type": "application/json",
          origin: server.base.slice(0, -1),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    try {
      const link = (await (
        await ownerRequest("POST", "api/settings/share-links", {
          label: "Soon revoked",
          agent: server.root,
        })
      ).json()) as { id: string; path: string };
      const { context, page } = await openPage(browser, {
        viewport: { width: 1280, height: 844 },
      });
      try {
        await page.goto(`${server.base}${link.path.slice(1)}`);
        await page.waitForURL(/#agent=/);
        await page.locator(".agent").first().waitFor();
        await ownerRequest("DELETE", `api/settings/share-links/${link.id}`);
        await page.evaluate(() => {
          (globalThis as any).location.hash = "agent=missing";
        });
        await browserExpect(
          page.getByText("This link has expired or was revoked."),
        ).toBeVisible();
      } finally {
        await context.close();
      }
    } finally {
      await stopServer(server);
    }
  },
  // Feature: #4063 Settings creates a share link, shows it once with Copy, lists it, then revokes it.
  async function test_settings_share_link_create_copy_revoke(browser, base) {
    for (const width of [1280, 390]) {
      const phone = width <= 700;
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: phone,
        permissions: ["clipboard-read", "clipboard-write"],
      });
      try {
        const created = (await (
          await context.request.post(`${base}api/conversations`, {
            data: { parent: null },
          })
        ).json()) as { id: string };
        await context.request.post(
          `${base}api/conversations/${created.id}/rename`,
          { data: { title: `Shared ${width}` } },
        );
        await gotoRoot(page, base);
        await page
          .locator(".agent")
          .filter({ hasText: `Shared ${width}` })
          .waitFor();
        await openSettingsPanel(page);
        await showCategory(page, "access");
        const section = page.locator(".share-links");
        await section.getByRole("button", { name: /^Create link/ }).click();
        const sheet = page.getByRole("region", { name: "Create link" });
        await sheet
          .getByLabel("Label", { exact: true })
          .fill(`Friend ${width}`);
        await sheet
          .getByLabel("Agent to share, with its messages and subagents")
          .selectOption({ label: `Shared ${width}` });
        await browserExpect(sheet.getByLabel("7 days")).toBeChecked();
        await sheet.getByLabel("30 days").check();
        await screenshot(page, `share-links/form-${width}`);
        await sheet.getByRole("button", { name: "Create link" }).click();
        await browserExpect(
          sheet.getByText("Copy this link now. It won't be shown again."),
        ).toBeVisible();
        const url = await sheet.getByLabel("New link").inputValue();
        expect(url).toMatch(/\/shared\/[a-f0-9]{16}#[a-f0-9]{64}$/);
        const copy = sheet.getByRole("button", { name: "Copy", exact: true });
        await copy.click();
        await browserExpect(sheet.getByText("Copied")).toBeVisible();
        await expectHitCorners(copy, { horizontalInset: 22 });
        expect(
          await page.evaluate(() =>
            (globalThis as any).navigator.clipboard.readText(),
          ),
        ).toBe(url);
        await screenshot(page, `share-links/created-${width}`);
        await closeDetails(page);
        const row = section
          .locator(".share-link-row")
          .filter({ hasText: `Friend ${width}` });
        await browserExpect(row).toContainText(
          `Shared ${width} · read only · expires in 30 days · not used yet`,
        );
        expect(await page.content()).not.toContain(url.split("#")[1]!);
        await screenshot(page, `share-links/row-${width}`);
        await row
          .getByRole("button", { name: `Revoke Friend ${width}` })
          .click();
        await page
          .getByRole("dialog", {
            name: `Revoke share link Friend ${width}? People using it lose access.`,
          })
          .getByRole("button", { name: "Revoke link" })
          .click();
        await browserExpect(row).toHaveCount(0);
        expect(
          await (
            await context.request.get(`${base}api/settings/share-links`)
          ).json(),
        ).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
];
if (import.meta.main) await runBrowserTests([["share-links", tests]]);
