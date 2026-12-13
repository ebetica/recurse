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
import { expectHitCorners } from "./page_checks";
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

async function openPane(page: Page, width: number, pane: string) {
  if (width <= 700) {
    await page.locator("#pane-fab").click();
    await page.locator(`#pane-menu [data-pane="${pane}"]`).click();
  } else await page.locator(`.rail-btn[data-pane="${pane}"]`).click();
  await page.locator(`.pane-col[data-pane="${pane}"]`).waitFor();
}

export const tests: BrowserTest[] = [
  // Feature: #4063 guests open a share link, read its subtree with Explorer and Changes, and never see operator controls.
  async function test_share_link_guest_reads_subtree(browser) {
    const server = await startServer({ auth: true });
    const repo = join(server.data, "target-repo");
    await Bun.write(join(repo, "a.txt"), "base\n");
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "base");
    await Bun.write(join(repo, "a.txt"), "base\nguest can see this line\n");
    const operator = (path: string, body?: unknown) =>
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
        await operator("__browser-test/seed-durable-rejected", {
          agent: "shared-failure",
          kind: "bad-request",
          errorMessage: '400: {"message":"Private provider detail"}',
        })
      ).json()) as { agent: string };
      await operator(`api/conversations/${agent}/rename`, {
        title: "Helper",
      });
      const payload = `<img src=x onerror="window.__guestXss=1"> payload`;
      expect(
        (
          await operator(`api/conversations/${agent}/deliver`, {
            content: payload,
          })
        ).ok,
      ).toBe(true);
      for (const width of [1280, 390]) {
        const link = (await (
          await operator("api/settings/share-links", {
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
            await operator(`api/conversations/${agent}/deliver`, {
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
  // Feature: #4066 a guest on a messaging link sends a message with a file and stops the run.
  async function test_share_link_guest_sends_and_stops(browser) {
    const server = await startServer({ auth: true });
    try {
      const operator = (path: string, body: unknown) =>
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
        await operator("__browser-test/seed-durable-stop", {
          agent: "guest-talk",
          title: "Talk",
          permissions: {
            name: "guest-safe",
            set: { tools: ["artifact"], messages: "tree", subagents: "none" },
          },
        })
      ).json()) as { agent: string };
      const link = (await (
        await operator("api/settings/share-links", {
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
      try {
        await page.goto(`${server.base}${link.path.slice(1)}`);
        await page.waitForURL(/#agent=/);
        await page.locator("#file-input").setInputFiles({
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
        expect(refused).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    } finally {
      await stopServer(server);
    }
  },
  // Feature: #4063 an operator's Copy link on an Artifact makes a read-only share link that opens only that Artifact's subtree.
  async function test_artifact_copy_link_shares_subtree(browser) {
    const server = await startServer({ auth: true });
    const operator = (path: string, body: unknown) =>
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
        await operator("__browser-test/seed-artifact-sections", {
          markdown: "# Shared report\n\nOnly this report is shared.\n",
        })
      ).json()) as { agent: string; id: string };
      const owner = await openPage(browser, {
        viewport: { width: 1280, height: 844 },
        permissions: ["clipboard-read", "clipboard-write"],
      });
      const [name, value] = server.cookie.split(/=(.*)/s) as [string, string];
      await owner.context.addCookies([{ name, value, url: server.base }]);
      let copied = "";
      try {
        await owner.page.goto(
          `${server.base}#agent=${agent}&artifact=${id}&view=artifact`,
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
        can_message: boolean;
      }[];
      expect(listed).toMatchObject([
        { label: "Section links", agent: { id: agent }, can_message: false },
      ]);
      const landing = `${server.base}#agent=${agent}&artifact=${id}&view=artifact`;
      const { context, page, errors } = await openPage(browser, {
        viewport: { width: 1280, height: 844 },
      });
      try {
        await page.goto(copied);
        await page.waitForURL(landing);
        await browserExpect(
          page.locator(".report-doc").getByText("Only this report is shared."),
        ).toBeVisible();
        await browserExpect(page.locator("#input")).toHaveCount(0);
        expect(
          (
            await page.request.get(
              `${server.base}api/conversations/${server.root}/view`,
            )
          ).status(),
        ).toBe(404);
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
        await page.waitForURL(landing);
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
    const operator = (method: string, path: string, body?: unknown) =>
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
        await operator("POST", "api/settings/share-links", {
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
        await operator("DELETE", `api/settings/share-links/${link.id}`);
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
        await showCategory(page, "remotes");
        const section = page.locator(".share-links");
        await browserExpect(section).toContainText(
          "Anyone with this link can read every message in this agent's subtree.",
        );
        await section.getByRole("button", { name: /^Create link/ }).click();
        const sheet = page.getByRole("region", { name: "Create link" });
        await sheet
          .getByLabel("Label", { exact: true })
          .fill(`Friend ${width}`);
        await sheet
          .getByLabel("Agent", { exact: true })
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
        await expectHitCorners(copy, phone ? 44 : 36, { horizontalInset: 22 });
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
