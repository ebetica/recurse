import { expect } from "bun:test";
import { cp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect as browserExpect } from "playwright/test";
import * as artifacts from "../../src/extensions/plugins/artifacts";
import { tests as artifactHistory } from "./test_artifact_history";
import {
  postArtifactComment,
  submitArtifactComments,
} from "./artifact_support";
import {
  openPage,
  postFixture,
  rootAgentId,
  runBrowserTests,
  screenshot,
  captureErrors,
  type BrowserTest,
} from "./harness";
import { gotoRoot, openSettingsPanel, waitForLayout } from "./app_page";
import { openDetail, showCategory } from "./settings_support";
import { expectHitCorners } from "./page_checks";

export const tests: BrowserTest[] = [
  ...artifactHistory,
  // Regression: #3397 Artifact section links must scroll the document without changing the route.
  async function test_artifact_section_links(browser, base) {
    const paragraphs = Array.from(
      { length: 35 },
      (_, i) => `Paragraph ${i}.\n\n`,
    ).join("");
    const { agent, id, version } = await postFixture(
      base,
      "seed-artifact-sections",
      {
        markdown:
          "# Section links\n\nFind the browser control examples below.\n\n" +
          "[First](#browser-control-first) · [Second](#browser-control-first-1) · [Named](#named-anchor) · [Explicit](#explicit-anchor)\n\n" +
          paragraphs +
          "## Browser Control: First!\n\n[Top](#section-links) · [Open second](#artifact=$ARTIFACT&section=browser-control-first-1)\n\n" +
          paragraphs +
          "## Browser Control: First!\n\n[Top](#section-links) · [Unknown](#artifact=$ARTIFACT&section=unknown) · [Empty](#artifact=$ARTIFACT&section=)\n\n" +
          '<a name="named-anchor"></a>\n\n### Named destination\n\n<p id="explicit-anchor">Explicit destination</p>\n\n' +
          paragraphs,
      },
    );
    for (const width of [1280, 390]) {
      const phone = width === 390;
      const options = {
        viewport: { width, height: 844 },
        isMobile: phone,
        hasTouch: phone,
      };
      const missing = await browser.newPage(options);
      await missing.goto(`${base}#agent=${agent}&artifact=unknown-artifact`);
      await browserExpect(
        missing.locator(".artifact-notice", {
          hasText: "Artifact not found. Check the link or ask for a new one.",
        }),
      ).toBeVisible();
      await missing.close();

      const context = await browser.newContext(options);
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      const page = await context.newPage();
      const errors = captureErrors(page);
      await page.goto(`${base}#agent=${agent}`);
      const originalUrl = page.url();
      const sectionLink = page
        .locator(`a[href="#artifact=${id}&section=browser-control-first-1"]`)
        .first();
      await sectionLink.click();
      const doc = page.locator('.pane-body[data-pane="report"] .report-doc');
      const second = doc
        .getByRole("heading", { name: "Browser Control: First!", exact: true })
        .nth(1);
      const inScroller = async (target: typeof second) => {
        await browserExpect
          .poll(() =>
            target.evaluate((element) => {
              let scroller = element.parentElement!;
              while (
                scroller.parentElement &&
                scroller.scrollHeight <= scroller.clientHeight
              )
                scroller = scroller.parentElement;
              const bounds = scroller.getBoundingClientRect();
              const rect = element.getBoundingClientRect();
              return (
                rect.top >= Math.max(0, bounds.top) &&
                rect.bottom <=
                  Math.min((globalThis as any).innerHeight, bounds.bottom)
              );
            }),
          )
          .toBe(true);
      };
      await second.waitFor();
      await inScroller(second);
      expect(page.url()).toBe(originalUrl);
      const copy = page.getByRole("button", { name: "Copy link", exact: true });
      await copy.waitFor();
      await browserExpect(copy).toHaveAttribute("title", "Copy link");
      if (phone) {
        await doc.getByRole("link", { name: "Top", exact: true }).last().tap();
        await browserExpect(page.locator("body")).not.toHaveClass(
          /\bpane-chrome-hidden\b/,
        );
        await expectHitCorners(copy);
      }
      if (process.env.ARTIFACT_LINK_SHOTS)
        await page.screenshot({
          path: `${process.env.ARTIFACT_LINK_SHOTS}/artifact-toolbar-${width}.png`,
        });
      await page.evaluate(
        (value) => navigator.clipboard.writeText(value),
        `Clipboard before copying at ${width}px`,
      );
      if (phone) await copy.tap();
      else await copy.press("Enter");
      await browserExpect(
        page.locator(".artifact-copy-status", {
          hasText: "Share link copied (view only, 7 days)",
        }),
      ).toBeInViewport();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      expect(copied).toMatch(
        new RegExp(`^${base}shared/[^/?#]+\\?artifact=${id}#[^#]+$`),
      );
      const landing = `${base}#agent=${agent}&artifact=${id}&view=artifact`;
      const recipient = await browser.newContext(options);
      const linked = await recipient.newPage();
      const listGate = Promise.withResolvers<void>();
      await linked.route(/\/api\/artifacts\?/, async (route) => {
        await listGate.promise;
        await route.continue();
      });
      try {
        await linked.goto(copied);
        await linked.waitForURL(`${landing}&version=${version}`);
        await linked
          .locator(`.agent.selected[data-id="${agent}"]`)
          .waitFor({ state: "attached" });
        await linked
          .locator(
            `#messages a[href="#artifact=${id}&section=browser-control-first-1"]`,
          )
          .waitFor({ state: "attached" });
      } finally {
        listGate.resolve();
      }
      const picker = linked.locator("#artifact-picker");
      await browserExpect(picker).toBeVisible();
      await browserExpect(picker.locator("option:checked")).toHaveText(
        "Section links",
      );
      await linked
        .locator(".report-doc")
        .getByText("Find the browser control examples below.", { exact: true })
        .waitFor();
      const section = await recipient.newPage();
      await section.goto(`${landing}&section=browser-control-first-1`);
      await inScroller(
        section
          .locator(".report-doc")
          .getByRole("heading", {
            name: "Browser Control: First!",
            exact: true,
          })
          .nth(1),
      );
      await recipient.close();
      await page.bringToFront();
      if (process.env.RECURSE_BROWSER_SCREENSHOT_DIR)
        await page.screenshot({
          path: `${process.env.RECURSE_BROWSER_SCREENSHOT_DIR}/artifact-section-${width}.png`,
        });
      await doc.getByRole("link", { name: "Open second", exact: true }).click();
      await inScroller(second);
      const chatTop = await page
        .locator("#scroll")
        .evaluate((element) => element.scrollTop);
      for (const [link, selector] of [
        ["First", "h2 >> nth=0"],
        ["Second", "h2 >> nth=1"],
        ["Named", "h3"],
        ["Explicit", "#explicit-anchor"],
      ]) {
        await doc
          .getByRole("link", { name: "Top", exact: true })
          .last()
          .click();
        await inScroller(doc.locator("h1"));
        await doc.getByRole("link", { name: link, exact: true }).click();
        await inScroller(doc.locator(selector!));
        expect(page.url()).toBe(originalUrl);
        expect(
          await page
            .locator("#scroll")
            .evaluate((element) => element.scrollTop),
        ).toBe(chatTop);
      }
      await doc.getByRole("link", { name: "Top", exact: true }).last().click();
      for (const name of ["Unknown", "Empty"]) {
        await doc.getByRole("link", { name, exact: true }).click();
        await inScroller(doc.locator("h1"));
      }
      expect(context.pages().length).toBe(1);
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #4242 Leaving the standalone reader for the same Doc hid Edit until reload.
  async function test_doc_reader_to_workspace(browser, base) {
    const { agent, id } = await postFixture(base, "seed-artifact-sections", {
      markdown: "# Survey\n\nField notes",
    });
    const url = `${base}#agent=${agent}&artifact=${id}`;
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        isMobile: phone,
        hasTouch: phone,
      });
      const errors = captureErrors(page);
      const edit = page.getByRole("button", { name: "Edit", exact: true });
      await page.goto(`${url}&view=artifact`);
      await browserExpect(page.locator(".report-doc h1")).toHaveText("Survey");
      await browserExpect(edit).toBeHidden();
      expect(await page.goto(url)).toBeNull();
      await browserExpect(edit).toBeVisible();
      await expectHitCorners(edit, { scroll: false });
      await screenshot(page, `doc-workspace-${width}`);
      const editor = "**/static/plugins/artifacts/*/*.js";
      const release = Promise.withResolvers<void>();
      await page.route(editor, async (route) => {
        await release.promise;
        await route.continue();
      });
      try {
        const loading = page.waitForRequest(editor);
        if (phone) await edit.tap();
        else await edit.click();
        await loading;
        await browserExpect(
          page.getByRole("textbox", { name: "Doc text" }),
        ).toHaveCount(0);
        expect(await page.goto(`${url}&section=survey`)).toBeNull();
      } finally {
        release.resolve();
      }
      await browserExpect(
        page.getByRole("textbox", { name: "Doc text" }),
      ).toContainText("Field notes");
      expect(errors).toEqual([]);
      await page.close();
    }
  },
  async function test_artifact_only_link(browser, base) {
    const { agent, id } = await postFixture(base, "seed-artifact-sections", {
      markdown:
        "# Only view\n\n[Open second](#artifact=$ARTIFACT&section=second)\n\n" +
        "Line.\n\n".repeat(40) +
        "## Second\n\nEnd.\n",
    });
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        isMobile: phone,
        hasTouch: phone,
      });
      const page = await context.newPage();
      const errors = captureErrors(page);
      await page.goto(`${base}#agent=${agent}&artifact=${id}&view=artifact`);
      const doc = page.locator('.pane-body[data-pane="report"] .report-doc');
      await browserExpect(doc.locator("h1")).toHaveText("Only view");
      for (const hidden of ["#sidebar", "#composer", "#messages"])
        await browserExpect(page.locator(hidden)).toBeHidden();
      await browserExpect(
        page.getByRole("button", { name: "All artifacts" }),
      ).toBeHidden();
      expect(
        await page
          .locator('.pane-col[data-pane="report"] .pane-powerbar')
          .evaluate((bar) => bar.getBoundingClientRect().top),
      ).toBe(0);
      await doc.getByRole("link", { name: "Open second", exact: true }).click();
      await browserExpect(doc.locator("h2")).toBeInViewport();
      expect(page.url()).toContain("view=artifact");
      await browserExpect(page.locator("#sidebar")).toBeHidden();
      const openApp = page.getByRole("button", {
        name: "Show conversation",
        exact: true,
      });
      if (phone) {
        await doc.locator("h1").scrollIntoViewIfNeeded();
        await browserExpect(page.locator("body")).not.toHaveClass(
          /\bpane-chrome-hidden\b/,
        );
      }
      if (process.env.ARTIFACT_LINK_SHOTS)
        await page.screenshot({
          path: `${process.env.ARTIFACT_LINK_SHOTS}/artifact-only-${width}.png`,
        });
      await expectHitCorners(openApp, {
        scroll: false,
        horizontalInset: 12,
        verticalInset: 4,
      });
      await openApp.click();
      await browserExpect(openApp).toHaveCount(0);
      expect(page.url()).not.toContain("view=artifact");
      await browserExpect(doc.locator("h1")).toHaveText("Only view");
      await browserExpect(
        page.getByRole("button", { name: "Close Artifacts" }),
      ).toBeVisible();
      if (!phone) await browserExpect(page.locator("#composer")).toBeVisible();
      const full = await context.newPage();
      await full.goto(`${base}#agent=${agent}&artifact=${id}`);
      await browserExpect(
        full.locator(".report-doc h1", { hasText: "Only view" }),
      ).toBeVisible();
      await browserExpect(full.locator("body")).not.toHaveClass(
        /\bartifact-only\b/,
      );
      await browserExpect(
        full.getByRole("button", { name: "Show conversation" }),
      ).toHaveCount(0);
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #4402 a link that was still opening replaced the Artifact picked from the menu. Feature: #4361 an Artifact opens from any conversation and outlives the agent that made it.
  async function test_artifact_outlives_its_agent(browser, base, data) {
    const store = {
      artifactsDir: join(data, "data", "artifact_repos"),
      trashDir: join(data, "data", "trash"),
    };
    for (const width of [1280, 412]) {
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: width === 412,
        permissions: ["clipboard-read", "clipboard-write"],
      });
      try {
        const newAgent = async (title: string) => {
          const made = await page.request.post(`${base}api/conversations`, {
            data: { parent: null },
          });
          const { id } = (await made.json()) as { id: string };
          const renamed = await page.request.post(
            `${base}api/conversations/${id}/rename`,
            { data: { title } },
          );
          expect(renamed.ok()).toBe(true);
          return id;
        };
        const maker = await newAgent(`Plan writer ${width}`);
        const reader = await newAgent(`Reader ${width}`);
        const make = async (title: string, entry: string, text: string) => {
          const item = await artifacts.create(store, { owner: maker, title });
          await writeFile(join(String(item.repo_path), entry), text);
          await artifacts.publish(store, maker, String(item.id));
          return String(item.id);
        };
        const doc = await make(
          "Shared plan",
          "index.md",
          "# Shared plan\n\nAlpha step.\n\nBeta step.\n\nGamma step.\n",
        );
        const app = await make(
          "Lunch picker",
          "index.html",
          `<button onclick="recurse.send('pizza').then(() => 'Sent', (error) => error.message).then((text) => (status.textContent = text))">Send choice</button><button onclick="throw new Error('No lunch')">Pick nothing</button><output id="status"></output>`.replaceAll(
            "status.textContent",
            "document.querySelector('#status').textContent",
          ),
        );
        const notes = await make("Notes", "index.md", "# Notes\n");
        const pane = page.locator('.pane-body[data-pane="report"]');
        const heading = pane.locator(".report-doc").getByRole("heading", {
          name: "Shared plan",
          exact: true,
        });
        const makerLine = pane.locator(".artifact-maker");
        const open = async (hash: string) => {
          await page.goto("about:blank");
          await page.goto(`${base}#${hash}`);
        };
        const comment = async (passage: string, note: string) => {
          await postArtifactComment(
            page,
            width === 412 ? "touch" : "mouse",
            passage,
            note,
          );
          await browserExpect
            .poll(async () =>
              (
                (await (
                  await page.request.get(
                    `${base}api/artifacts/${doc}/comments?agent=${maker}`,
                  )
                ).json()) as { comments: { text: string }[] }
              ).comments.some((item) => item.text === note),
            )
            .toBe(true);
        };
        const submitTo = async (agent: string, note: string) => {
          const sent = page.waitForRequest(
            (request) =>
              request.method() === "POST" &&
              request.url().endsWith(`/${agent}/deliver`) &&
              request.postDataJSON().content.includes(note),
          );
          await submitArtifactComments(page, width === 412 ? "touch" : "mouse");
          const request = await sent;
          expect(request.postDataJSON().content).toContain(note);
          expect(request.postDataJSON().content).toContain(
            `artifact_repos/${maker}/${doc}`,
          );
          expect((await request.response())!.ok()).toBe(true);
        };

        const frame = page.locator("iframe.artifact-embed-page").contentFrame();
        const breakApp = async (notice: string) => {
          await frame.getByRole("button", { name: "Pick nothing" }).click();
          await browserExpect(
            page.locator(".artifact-errors .artifact-notice"),
          ).toHaveText(notice);
        };

        await open(`agent=${reader}&artifact=${app}`);
        await breakApp(`Error sent to Plan writer ${width}`);
        await open(`agent=${reader}&artifact=${doc}`);
        await heading.waitFor();
        await browserExpect(makerLine).toHaveText(
          `From Plan writer ${width}. Comments go to that agent.`,
        );
        await screenshot(page, `artifact-maker/other-agent-${width}`);
        await comment("Alpha step", "Split this step");
        await submitTo(maker, "Split this step");
        await comment("Alpha step", "Kept while the agent is unreadable");
        await page.route(
          `**/${maker}/deliver`,
          (route) => route.fulfill({ status: 404, json: {} }),
          { times: 1 },
        );
        const delivery = (ok: boolean) =>
          page.waitForResponse(
            (response) =>
              response.url().endsWith(`/${maker}/deliver`) &&
              response.ok() === ok,
          );
        const refused = delivery(false);
        const delivered = delivery(true);
        await submitArtifactComments(page, width === 412 ? "touch" : "mouse");
        await refused;
        expect((await delivered).request().postDataJSON().content).toContain(
          "Kept while the agent is unreadable",
        );
        await browserExpect(makerLine).toHaveText(
          `From Plan writer ${width}. Comments go to that agent.`,
        );
        await open(`agent=${maker}&artifact=${doc}`);
        await heading.waitFor();
        const reading = Promise.withResolvers<void>();
        const listed = Promise.withResolvers<void>();
        await page.route("**/api/artifacts?*", async (route) => {
          reading.resolve();
          await listed.promise;
          await route.continue();
        });
        await page.goto(`${base}#agent=${maker}&artifact=${app}`);
        await reading.promise;
        await page.locator("#artifact-picker").selectOption(notes);
        listed.resolve();
        await pane.getByRole("heading", { name: "Notes" }).waitFor();
        await page.unrouteAll({ behavior: "wait" });
        await open(`agent=${maker}&artifact=${doc}`);
        await heading.waitFor();
        await comment("Alpha step", "Submitted beside the maker");
        const makerDelivery = `**/${maker}/deliver`;
        await page.route(makerDelivery, (route) => route.abort());
        const undelivered = page.waitForEvent("requestfailed", (request) =>
          request.url().endsWith(`/${maker}/deliver`),
        );
        await submitArtifactComments(page, width === 412 ? "touch" : "mouse");
        await undelivered;
        await open(`agent=${reader}&artifact=${doc}`);
        await heading.waitFor();
        await comment("Beta step", "Kept while the agent goes");
        const held = Promise.withResolvers<void>();
        await page.route("**/api/artifacts?*", async (route) => {
          await held.promise;
          await route.continue();
        });
        expect(
          (await page.request.delete(`${base}api/conversations/${maker}`)).ok(),
        ).toBe(true);
        await browserExpect
          .poll(async () =>
            (
              (await (await page.request.get(`${base}api/tree`)).json()) as {
                id: string;
              }[]
            ).some((row) => row.id === maker),
          )
          .toBe(false);
        await page.unroute(makerDelivery);
        await browserExpect(makerLine).toHaveText(
          "From another agent. Comments go to that agent.",
        );
        const earlier = page.waitForResponse(
          (response) =>
            response.ok() &&
            response.url().endsWith(`/${reader}/deliver`) &&
            response
              .request()
              .postDataJSON()
              .content.includes("Submitted beside the maker"),
        );
        void page
          .waitForResponse(
            (response) =>
              response.url().endsWith(`/${maker}/deliver`) &&
              response.status() === 404,
          )
          .then(() => held.resolve());
        await submitTo(reader, "Kept while the agent goes");
        await earlier;
        await browserExpect(makerLine).toHaveText(
          `From a deleted agent. Comments go to Reader ${width}.`,
        );
        await comment("Gamma step", "Written after the agent went");
        await open(`agent=${reader}`);
        await page
          .locator(`.agent.selected[data-id="${reader}"]`)
          .waitFor({ state: "attached" });
        await page.evaluate((hash) => {
          (globalThis as any).location.hash = hash;
        }, `agent=${maker}&artifact=${doc}`);
        await heading.waitFor();
        await browserExpect(makerLine).toHaveText(
          `From a deleted agent. Comments go to Reader ${width}.`,
        );
        await screenshot(page, `artifact-maker/deleted-agent-${width}`);
        await submitTo(reader, "Written after the agent went");
        await page
          .getByRole("button", { name: "Copy link", exact: true })
          .click();
        await page
          .getByText("Link copied. Only you can open it.", { exact: true })
          .waitFor();
        await open(
          new URL(
            await page.evaluate(() => navigator.clipboard.readText()),
          ).hash.slice(1),
        );
        await heading.waitFor();

        await open(`agent=${reader}&artifact=${app}`);
        await browserExpect(makerLine).toHaveText(
          "From a deleted agent. This App can’t send messages.",
        );
        await frame.getByRole("button", { name: "Send choice" }).click();
        await browserExpect(frame.locator("#status")).toHaveText(
          "The agent that made this App was deleted, so it can’t take messages.",
        );
        await breakApp(
          "Not sent: The agent that made this App was deleted, so it can’t take messages.",
        );

        await open(`agent=${reader}`);
        await openSettingsPanel(page);
        await showCategory(page, "agents");
        await openDetail(page, /^Artifacts /);
        const row = page
          .getByRole("region", { name: "Artifacts" })
          .getByRole("link", { name: "Shared plan", exact: true });
        await expectHitCorners(row);
        await screenshot(page, `artifact-maker/settings-${width}`);
        await row.click();
        await heading.waitFor();
        await browserExpect(page.locator("#settings-overlay")).toBeHidden();
        await page
          .getByRole("button", { name: "Delete artifact", exact: true })
          .click();
        await page.getByRole("button", { name: "Delete", exact: true }).click();
        await pane
          .getByText("Deleted “Shared plan”", { exact: true })
          .waitFor();
        const revived = await page.request.post(
          `${base}api/agent-archive/revive`,
          { data: { target: maker } },
        );
        expect(revived.ok()).toBe(true);
        const kept = await page.request.get(
          `${base}api/artifacts?agent=${maker}`,
        );
        expect(
          ((await kept.json()) as { artifacts: { id: string }[] }).artifacts
            .map((item) => item.id)
            .sort(),
        ).toEqual([app, notes].sort());
        expect(errors.filter((error) => !error.includes("No lunch"))).toEqual(
          [],
        );
      } finally {
        await context.close();
      }
    }
  },
  // Feature: #4431 every Artifact is listed, older ones as the list is scrolled.
  async function test_artifact_lists_load_older_on_scroll(browser, base, data) {
    const store = {
      artifactsDir: join(data, "data", "artifact_repos"),
      trashDir: join(data, "data", "trash"),
    };
    const total = 230;
    const source = {
      path: "index.md",
      bytes: new TextEncoder().encode("# Plan\n"),
    };
    const seedMany = async (owner: string) => {
      const seed = await artifacts.create(store, {
        owner,
        title: "Plan 000",
        source,
      });
      const repo = String(seed.repo_path);
      const config = await readFile(join(repo, ".git", "config"), "utf8");
      await rm(join(repo, ".git", "recurse-info.json"), { force: true });
      const ids: string[] = [];
      for (let index = 0; index < total; index++) {
        const id = index ? `plan-${owner}-${index}` : seed.id;
        const git = join(store.artifactsDir, owner, id, ".git");
        if (index) await cp(repo, join(git, ".."), { recursive: true });
        await writeFile(
          join(git, "config"),
          config.replace("Plan 000", `Plan ${String(index).padStart(3, "0")}`),
        );
        const time = new Date(Date.UTC(2026, 0, 1) - index * 60_000);
        await utimes(join(git, artifacts.GIT_REF), time, time);
        ids.push(id);
      }
      await artifacts.listArtifacts(store, owner, { limit: total });
      return ids;
    };
    const create = async (title: string) =>
      String(
        (
          await (
            await fetch(`${base}api/conversations`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ parent: null, title }),
            })
          ).json()
        ).id,
      );
    const gone = await create("Deleted maker");
    await seedMany(gone);
    expect(
      (await fetch(`${base}api/conversations/${gone}`, { method: "DELETE" }))
        .ok,
    ).toBe(true);
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const owner = await create(`Planner ${width}`);
      const ids = await seedMany(owner);
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 800 },
        touch: phone,
      });
      await page.goto(`${base}#agent=${owner}`);
      await openSettingsPanel(page);
      await showCategory(page, "agents");
      await openDetail(page, /^Artifacts 230/);
      const links = page
        .getByRole("region", { name: "Artifacts" })
        .getByRole("link");
      await browserExpect(links).toHaveCount(100);
      await screenshot(page, `artifact-list/settings-${width}`);
      for (const count of [200, total]) {
        await links.last().scrollIntoViewIfNeeded();
        await browserExpect(links).toHaveCount(count);
      }
      expect(new Set(await links.allTextContents()).size).toBe(total);
      await page.goto("about:blank");
      const picker = page.locator("#artifact-picker");
      const other = await artifacts.create(store, {
        owner: await create("Other maker"),
        title: "Theirs",
        source,
      });
      if (phone) {
        const older = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const rest = Promise.withResolvers<void>();
        const limited = (limit: number) => (url: URL) =>
          url.pathname === "/api/artifacts" &&
          url.searchParams.get("limit") === String(limit);
        await page.route(limited(400), async (route) => {
          await rest.promise;
          await route.continue();
        });
        await page.route(
          limited(200),
          async (route) => {
            const response = await route.fetch();
            older.resolve();
            await release.promise;
            await route.fulfill({ response }).catch(() => {});
          },
          { times: 1 },
        );
        await page.goto(`${base}#agent=${owner}&artifact=${other.id}`);
        await page.getByRole("button", { name: "Edit", exact: true }).tap();
        await page
          .getByRole("textbox", { name: "Doc text" })
          .getByText("Plan", { exact: true })
          .tap();
        await older.promise;
        await page.route(
          (url) => url.pathname === "/api/artifacts/revision",
          async (route) => {
            await rest.promise;
            await route.continue();
          },
        );
        const saved = page.waitForResponse(
          `${base}api/artifacts/${other.id}/edit`,
        );
        const read = page.waitForResponse(
          async (response) =>
            new URL(response.url()).pathname === "/api/artifacts" &&
            !response.url().includes("limit=") &&
            (await response.json()).artifacts.some(
              (item: { id: string; version: string }) =>
                item.id === other.id && item.version !== other.version,
            ),
        );
        await page.keyboard.press("End");
        await page.keyboard.insertText(" B");
        await page.keyboard.press("Control+s");
        const { version } = await (await saved).json();
        await browserExpect(page.locator(".doc-mode [role=status]")).toHaveText(
          "Saved",
        );
        await (await read).finished();
        await page.evaluate(
          () =>
            new Promise((done) =>
              requestAnimationFrame(() => requestAnimationFrame(done)),
            ),
        );
        release.resolve();
        await browserExpect(picker.locator("option")).toHaveCount(201);
        const download = await page
          .locator(".artifact-download")
          .getAttribute("href");
        rest.resolve();
        expect(download).toContain(version);
      } else {
        await page.goto(`${base}#agent=${owner}&artifact=${other.id}`);
        await browserExpect(picker).toHaveValue(String(other.id));
        const read = page.waitForResponse(
          (response: any) =>
            response.url().includes("/api/artifacts?") &&
            !response.url().includes("selected="),
        );
        await page.getByRole("button", { name: "Close Artifacts" }).click();
        await (await read).finished();
        await page.evaluate(
          () => new Promise((done) => requestAnimationFrame(done)),
        );
        await browserExpect(
          page.getByRole("button", { name: "Artifacts available" }),
        ).toHaveCount(0);
      }
      await page.goto(`${base}#agent=${owner}&artifact=${ids[220]}`);
      const options = picker.locator("option");
      await browserExpect(picker).toHaveValue(ids[220]!);
      if (phone) {
        await browserExpect(options).toHaveCount(total);
        await screenshot(page, `artifact-list/agent-${width}`);
      } else {
        await browserExpect(options).toHaveCount(102);
        await picker.selectOption({ label: "All artifacts" });
        const rows = page.locator(".artifact-list-item");
        await rows.first().hover();
        await page.mouse.wheel(0, 3000);
        await browserExpect(rows).toHaveCount(201);
        await artifacts.deleteArtifact(
          store,
          owner,
          ids[150]!,
          (await artifacts.get(store, owner, ids[150]!)).version!,
        );
        await artifacts.rename(store, owner, ids[215]!, "Plan 215 renamed");
        const late = join(store.artifactsDir, owner, ids[210]!);
        await writeFile(join(late, "index.md"), "# Newer\n");
        await artifacts.publish(store, owner, ids[210]!);
        await page.mouse.wheel(0, 20_000);
        await browserExpect(rows).toHaveCount(total - 1);
        expect(
          (
            await rows.evaluateAll((items: any[]) =>
              items.map((item) => item.dataset.artifactId),
            )
          ).sort(),
        ).toEqual(ids.filter((id) => id !== ids[150]).sort());
        await browserExpect(rows.first()).toHaveText("Plan 210");
        await screenshot(page, `artifact-list/agent-${width}`);
        await page
          .getByRole("button", { name: "Plan 215 renamed", exact: true })
          .click();
        await browserExpect(picker).toHaveValue(ids[215]!);
        await rm(join(store.artifactsDir, owner, ids[215]!), {
          recursive: true,
        });
        await page.getByRole("button", { name: "Refresh artifact" }).click();
        await browserExpect(picker).toHaveValue(ids[210]!);
      }
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #3319 visiting a conversation must not open its app Artifact.
  async function test_artifact_visit_requires_explicit_open(browser, base) {
    const { agent, id } = await postFixture(
      base,
      "seed-native-artifact-settings",
    );
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      try {
        await page.goto(`${base}#agent=${agent}`);
        await browserExpect(
          page.locator(".activity-group-summary .turn-summary"),
        ).toHaveText("Loaded a tool, used Artifacts, used Recurse settings");
        expect(
          await page.locator('.pane-col[data-pane="report"]').count(),
        ).toBe(0);
        await page.locator(".activity-group-toggle").click();
        await page.locator(".turn-series-toggle").click();
        await browserExpect(page.locator(".turn-tool-name")).toHaveText([
          "Load tool",
          "Artifact",
          "Recurse settings",
        ]);
        const tools = page.locator(".turn-tool");
        await tools.nth(1).locator(".turn-tool-head").click();
        await browserExpect(
          tools.nth(1).getByRole("region", { name: "Output", exact: true }),
        ).toContainText(id);
        await tools.nth(2).locator(".turn-tool-head").click();
        await browserExpect(
          tools
            .nth(2)
            .getByRole("region", { name: "Full arguments", exact: true }),
        ).toContainText('"themes"');
        await page.locator(`a[href="#artifact=${id}"]`).click();
        await browserExpect(page.locator(".report-doc h1")).toHaveText(
          "Native report",
        );
      } finally {
        await page.close();
      }
    }
    const app = await postFixture(base, "seed-artifact-app");
    for (const width of [1280, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: 844 },
      });
      const page = await context.newPage();
      await page.addInitScript((owner) => {
        const browser = globalThis as any;
        const read = browser.Response.prototype.arrayBuffer;
        browser.Response.prototype.arrayBuffer = async function () {
          const value = await read.call(this);
          const url = new URL(this.url);
          if (
            url.pathname === "/api/artifacts" &&
            url.searchParams.get("agent") === owner
          )
            browser.requestAnimationFrame(() => {
              browser.__artifactDiscoveryApplied = true;
            });
          return value;
        };
      }, rootAgentId());
      const discovery = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === "/api/artifacts" &&
          url.searchParams.get("agent") === rootAgentId()
        );
      });
      await gotoRoot(page, base);
      const link = page.locator(`a[href="#artifact=${app.id}"]`);
      await link.waitFor();
      const response = await discovery;
      expect(response.ok()).toBeTrue();
      const { artifacts: listing } = await response.json();
      expect(
        listing.some((item: { id: string }) => item.id === app.id),
      ).toBeTrue();
      await page.waitForFunction(
        () => (globalThis as any).__artifactDiscoveryApplied === true,
      );
      await waitForLayout(page);
      const pane = page.locator('.pane-col[data-pane="report"]');
      expect(await pane.count()).toBe(0);
      await link.click();
      const ready = () =>
        page
          .frameLocator("iframe.artifact-embed-page")
          .locator("body[data-ready]")
          .waitFor();
      await ready();
      expect(await pane.isVisible()).toBeTrue();
      await page.reload();
      await ready();
      expect(await pane.isVisible()).toBeTrue();
      await context.close();
    }
  },
];

if (import.meta.main) await runBrowserTests([["artifact-visit", tests]]);
