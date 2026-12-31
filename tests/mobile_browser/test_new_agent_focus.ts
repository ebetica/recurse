import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Response } from "playwright";
import { openPage, runBrowserTests, type BrowserTest } from "./harness";
import { gotoRoot, openSettingsPanel, startNewAgent } from "./app_page";
import { closeDetails, openDetail } from "./settings_support";
import { checkedHitPoint, checkedTap, expectHitCorners } from "./page_checks";

export const tests: BrowserTest[] = [
  // Regression: #3799 the new agent moves from Inbox to Active when its run starts after the row first appears; #2744 the sent message may paint after its new row is current. (also #2480 j moves the cursor without opening another conversation.; #2480 the displayed agent's trash cannot confirm another cursor's delete.; #2480 a vanished armed cursor must not confirm deletion of the displayed agent.; #3797 a vanished open agent leaves Delete disarmed.)
  async function test_keyboard_actions_follow_the_open_conversation(
    browser,
    base,
  ) {
    for (const width of [1280, 412]) {
      const context = await browser.newContext({
        viewport: { width, height: 800 },
      });
      const page = await context.newPage();
      const ids: string[] = [];
      for (let i = 0; i < 2; i++) {
        const response = await page.request.post(`${base}api/conversations`, {
          data: { parent: null },
        });
        expect(response.ok()).toBe(true);
        ids.push((await response.json()).id);
      }
      await page.goto(`${base}#agent=${ids[1]}`);
      const selected = page.locator('.agent[aria-current="page"]');
      await selected.waitFor();
      if (width === 1280) await selected.focus();
      await startNewAgent(page);
      await page.locator(".draft-row.cursor").waitFor();
      expect(
        await page.locator('.agent[data-id][aria-current="page"]').count(),
      ).toBe(0);
      expect(
        await page
          .locator("#input")
          .evaluate((input) => input.ownerDocument.activeElement === input),
      ).toBe(true);
      const created = page.waitForResponse(
        (response) =>
          response.url() === `${base}api/conversations` &&
          response.request().method() === "POST",
      );
      const finishedRows = new Set<string>();
      const runFinished = Promise.withResolvers<void>();
      let runningFor: string | undefined;
      const readTree = async (response: Response) => {
        if (new URL(response.url()).pathname !== "/api/tree") return;
        const body = await response.json().catch(() => null);
        const rows = Array.isArray(body) ? body : (body?.changed ?? []);
        for (const row of rows)
          if (row.status === "idle" && row.replied_at) finishedRows.add(row.id);
        if (runningFor && finishedRows.has(runningFor)) runFinished.resolve();
      };
      page.on("response", readTree);
      await page.locator("#input").fill("Focus newly created agent");
      await page.locator("#send").click();
      const response = await created;
      expect(response.ok()).toBe(true);
      const newId = (await response.json()).id as string;
      ids.push(newId);
      await page
        .locator(`.agent[data-id="${newId}"][aria-current="page"].cursor`)
        .waitFor();
      await page
        .locator("#messages:not([inert])", {
          hasText: "Focus newly created agent",
        })
        .waitFor();
      runningFor = newId;
      if (finishedRows.has(newId)) runFinished.resolve();
      await runFinished.promise;
      page.off("response", readTree);
      await page.waitForFunction((id) => {
        let section = "";
        for (const el of (globalThis as any).document.querySelectorAll(
          "#agent-list .tree-section-header, #agent-list .agent[data-id]",
        )) {
          if (el.dataset.section) section = el.dataset.section;
          else if (el.dataset.id === id) return section === "Inbox";
        }
        return false;
      }, newId);
      await page.locator("#input").press("Escape");
      if (width === 1280) await selected.focus();
      const order = await page
        .locator(".agent[data-id]")
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-id")!));
      const index = order.indexOf(newId);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(ids).toContain(order[index + 1]);
      expect(await selected.getAttribute("class")).toContain("cursor");
      await page.keyboard.press("j");
      const cursor = page.locator(".agent.cursor");
      let target = await cursor.getAttribute("data-id");
      expect(ids).toContain(target!);
      expect(target, JSON.stringify({ width, newId, ids, order, index })).toBe(
        order[index + 1],
      );
      expect(await selected.getAttribute("data-id")).toBe(newId);
      expect(new URL(page.url()).hash).toBe(`#agent=${newId}`);
      expect(await page.locator("#messages").textContent()).toContain(
        "Focus newly created agent",
      );
      if (width === 412) {
        await page.locator("#menu-btn").click();
        await page.waitForFunction(() => {
          const browser = globalThis as any;
          const rect = browser.document
            .querySelector("#sidebar")
            .getBoundingClientRect();
          return rect.left >= 0 && rect.right <= browser.innerWidth;
        });
      }
      const evidence = process.env.FOCUS_EVIDENCE_DIR;
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await page.screenshot({
          path: join(evidence, `cursor-after-j-${width}.png`),
        });
      }
      expect(await page.locator(".agent:focus").getAttribute("data-id")).toBe(
        target,
      );
      await page
        .locator("#messages:not([inert])")
        .waitFor({ state: "attached" });
      if (width === 1280) {
        await page.keyboard.press("d");
        await page.locator("#trash-btn").click();
        await page.locator(`.agent[data-id="${newId}"].cursor.armed`).waitFor();
        expect(await page.locator(`.agent[data-id="${target}"]`).count()).toBe(
          1,
        );
        await selected.focus();
        await page.keyboard.press("j");
        expect(await cursor.getAttribute("data-id")).toBe(target);
        await page.keyboard.press("d");
        const externalDelete = await page.request.delete(
          `${base}api/conversations/${target}`,
        );
        expect(externalDelete.ok()).toBe(true);
        await page
          .locator(`.agent[data-id="${target}"]`)
          .waitFor({ state: "detached" });
        await page
          .locator(`.agent[data-id="${newId}"].cursor:not(.armed)`)
          .waitFor();
        await selected.focus();
        await page.keyboard.press("d");
        await page.locator(`.agent[data-id="${newId}"].armed`).waitFor();
        await page.keyboard.press("Escape");
        await page.keyboard.press("j");
        target = await cursor.getAttribute("data-id");
        expect(ids).toContain(target!);
        expect(target).not.toBe(newId);
      }
      const deletion = page.waitForRequest(
        (request) => request.method() === "DELETE",
      );
      await page.keyboard.press("d");
      await page.keyboard.press("d");
      expect(new URL((await deletion).url()).pathname).toBe(
        `/api/conversations/${target}`,
      );
      await page.waitForFunction((id) => {
        const selected = (globalThis as any).document.querySelector(
          '.agent[aria-current="page"]',
        );
        return (
          selected &&
          selected.getAttribute("data-id") !== id &&
          selected.classList.contains("cursor")
        );
      }, target);
      if (width === 1280)
        expect(await page.locator(".agent:focus").getAttribute("data-id")).toBe(
          await selected.getAttribute("data-id"),
        );
      await page.waitForFunction(async (id) => {
        const response = await (globalThis as any).fetch("/api/tree");
        return (
          response.ok &&
          !(await response.json()).some((node: any) => node.id === id)
        );
      }, target);
      await page.keyboard.press("j");
      const opened = await cursor.getAttribute("data-id");
      expect(opened).not.toBe(newId);
      await page.keyboard.press("l");
      expect(await selected.getAttribute("data-id")).toBe(opened);
      expect(new URL(page.url()).hash).toBe(`#agent=${opened}`);
      if (width === 1280) {
        await selected.focus();
        await page.keyboard.press("d");
        await page.locator("#trash-btn.armed").waitFor({ state: "attached" });
        const openDelete = await page.request.delete(
          `${base}api/conversations/${opened}`,
        );
        expect(openDelete.ok()).toBe(true);
        await page
          .locator(`.agent[data-id="${opened}"]`)
          .waitFor({ state: "detached" });
        expect(await page.locator("#trash-btn.armed").count()).toBe(0);
        expect(
          await page.locator("#trash-btn .action-label").textContent(),
        ).toBe("Delete agent");
      }
      await context.close();
    }
  },
  // Regression: #3223 accepted deletion cannot revive a removed sibling from an older tree read. (also #2480 spawned children preserve their displayed parent's cursor; #2397 pending deletion preserves key ownership and nearest-sibling selection.)
  async function test_delete_selects_next_sibling_without_retargeting_pending_keys(
    browser,
    base,
  ) {
    for (const width of [1280, 412]) {
      const context = await browser.newContext({
        viewport: { width, height: 800 },
        hasTouch: width === 412,
      });
      const page = await context.newPage();
      const create = async (title: string, parent: string | null) => {
        const response = await page.request.post(`${base}api/conversations`, {
          data: { parent },
        });
        expect(response.ok()).toBe(true);
        const id = (await response.json()).id as string;
        const rename = await page.request.post(
          `${base}api/conversations/${id}/rename`,
          { data: { title } },
        );
        expect(rename.ok()).toBe(true);
        return id;
      };
      const parent = await create("Delete parent", null);
      const next = await create("Delete next sibling", parent);
      const dying = await create("Delete displayed", parent);
      const previous = await create("Delete previous sibling", parent);
      await page.goto(`${base}#agent=${dying}`);
      await page
        .locator(`.agent[data-id="${dying}"][aria-current="page"]`)
        .waitFor();
      await page
        .locator("#messages:not([inert])")
        .waitFor({ state: "attached" });
      const child = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
      const spawn = await page.request.post(`${base}api/conversations/spawn`, {
        data: {
          id: child,
          parent: dying,
          title: "Agent-spawned child",
          prompt: "Reply briefly.",
        },
      });
      expect(spawn.ok()).toBe(true);
      await page
        .locator(`.agent[data-id="${child}"]`)
        .waitFor({ state: "attached" });
      expect(await page.locator(".agent.cursor").getAttribute("data-id")).toBe(
        dying,
      );
      expect(
        await page
          .locator('.agent[aria-current="page"]')
          .getAttribute("data-id"),
      ).toBe(dying);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let received!: () => void;
      const pending = new Promise<void>((resolve) => {
        received = resolve;
      });
      await page.route(`${base}api/conversations/${dying}`, async (route) => {
        if (route.request().method() !== "DELETE") return route.fallback();
        const response = await route.fetch();
        received();
        await gate;
        await route.fulfill({ response });
      });
      if (width === 1280) {
        await page.locator("#input").press("Escape");
        await page.locator(`.agent[data-id="${dying}"]`).focus();
        await page.keyboard.press("d");
        await page.keyboard.press("d");
      } else {
        await page.locator("#pane-fab").click();
        await page.locator("#trash-btn").click();
        await page.locator("#trash-btn").click();
      }
      await pending;
      expect(await page.locator(".agent.cursor").count()).toBe(0);
      expect(page.url()).toContain(dying);
      if (width === 412) {
        await page.locator("#menu-btn").click();
        await page.locator("#sidebar.open").waitFor();
      }
      release();
      await page
        .locator(`.agent[data-id="${next}"][aria-current="page"].cursor`)
        .waitFor();
      if (width === 412) expect(new URL(page.url()).hash).toBe("");
      else expect(page.url()).toContain(next);
      expect(await page.locator(`.agent[data-id="${dying}"]`).count()).toBe(0);
      await page
        .locator("#messages:not([inert])")
        .waitFor({ state: "attached" });
      expect(await page.locator("#conv-title").textContent()).toBe(
        "Delete next sibling",
      );
      if (width === 1280)
        expect(await page.locator(".agent:focus").getAttribute("data-id")).toBe(
          next,
        );
      else {
        expect(await page.locator("#sidebar.open").count()).toBe(1);
        await page.waitForFunction(() => {
          const browser = globalThis as any;
          const rect = browser.document
            .querySelector("#sidebar")
            .getBoundingClientRect();
          return rect.left >= 0 && rect.right <= browser.innerWidth;
        });
      }
      const evidence = process.env.FOCUS_EVIDENCE_DIR;
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await page.screenshot({
          path: join(evidence, `delete-focus-${width}.png`),
        });
      }
      if (width === 412) await page.locator("#sidebar .agent.selected").click();
      for (const neighbour of [previous, parent]) {
        await page
          .locator("#messages:not([inert])")
          .waitFor({ state: "attached" });
        if (width === 1280) {
          await page.keyboard.press("d");
          await page.keyboard.press("d");
        } else {
          if (!(await page.locator("#pane-menu.on").count()))
            await page.locator("#pane-fab").click();
          await page.locator("#trash-btn").click();
          await page.locator("#trash-btn").click();
        }
        await page
          .locator(`.agent[data-id="${neighbour}"][aria-current="page"].cursor`)
          .waitFor();
        expect(page.url()).toContain(neighbour);
      }
      const expectGoneFromTree = (ids: string[]) =>
        page.waitForFunction(async (removed) => {
          const response = await (globalThis as any).fetch("/api/tree");
          return (
            response.ok &&
            (await response.json()).every(
              (node: any) => !removed.includes(node.id),
            )
          );
        }, ids);
      await expectGoneFromTree([dying, previous, next]);
      if (width === 412) {
        const swiped = await create("Nested agent", parent);
        await page.locator("#menu-btn").tap();
        const row = page.locator(`.agent[data-id="${swiped}"]`);
        await browserExpect(row).toContainText("Nested agent");
        await row.scrollIntoViewIfNeeded();
        const box = (await row.boundingBox())!;
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        const touch = await context.newCDPSession(page);
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x, y }],
        });
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: x - 120, y }],
        });
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
        const tray = row.getByRole("group", { name: "Swipe actions" });
        const buttons = tray.getByRole("button");
        await browserExpect(buttons).toHaveCount(2);
        await browserExpect(buttons.nth(0)).toHaveAccessibleName("Delete");
        await browserExpect(buttons.nth(1)).toHaveAccessibleName("More");
        await tray.getByRole("button", { name: "Delete" }).tap();
        const confirm = page.getByRole("dialog", {
          name: "Delete Nested agent and all its subagents?",
        });
        await browserExpect(row).toBeVisible();
        await confirm.getByRole("button", { name: "Delete agent" }).tap();
        await browserExpect(row).toHaveCount(0);
        await expectGoneFromTree([swiped]);
        await browserExpect(
          page.locator(`.agent[data-id="${parent}"]`),
        ).toHaveAttribute("aria-current", "page");
      }
      await context.close();
    }
  },
  // Regression: #2397 draft promotion keeps its cursor until the tree catches up.
  async function test_new_agent_focus_after_tree_arrives(browser, base) {
    for (const width of [1280, 412]) {
      const context = await browser.newContext({
        viewport: { width, height: 800 },
      });
      const page = await context.newPage();
      await gotoRoot(page, base);
      for (let i = 0; i < 30; i++) {
        const response = await page.request.post(`${base}api/conversations`, {
          data: { title: `Existing ${i}`, parent: null },
        });
        expect(response.ok()).toBe(true);
      }
      await page.reload();
      await page.waitForFunction(
        "document.querySelectorAll('#agent-list .agent[data-id]').length >= 31",
      );
      for (const start of [
        "button",
        "keyboard",
        "deleted-before-tree",
      ] as const) {
        if (width === 412) await page.locator("#menu-btn").click();
        await page.locator("#agent-list").evaluate((list) => {
          list.scrollTop = list.scrollHeight;
        });
        if (width === 412)
          await page.locator("#sidebar .agent.selected").click();
        if (start !== "keyboard") await startNewAgent(page);
        else {
          await page.locator("#input").press("Escape");
          await page.keyboard.press("t");
          await page.keyboard.press("t");
        }
        await page.locator(".draft-row").waitFor({ state: "attached" });
        let releaseTree!: () => void;
        const treeGate = new Promise<void>((resolve) => {
          releaseTree = resolve;
        });
        await page.route(`${base}api/tree`, async (route) => {
          await treeGate;
          await route.continue();
        });
        const delivered = page.waitForResponse(
          (response) =>
            response.url().endsWith("/deliver") &&
            response.request().method() === "POST",
        );
        const created = page.waitForResponse(
          (response) =>
            response.url() === `${base}api/conversations` &&
            response.request().method() === "POST",
        );
        await page.locator("#input").fill("Hello new agent");
        await page.locator("#send").click();
        const { id } = await (await created).json();
        const delivery = await delivered;
        expect(await delivery.text()).toContain('"ok":true');
        await page.waitForFunction(
          (id) => (globalThis as any).location.hash.includes(id),
          id,
        );
        if (start === "deleted-before-tree") {
          const removed = await page.request.delete(
            `${base}api/conversations/${id}`,
          );
          expect(removed.ok()).toBe(true);
          releaseTree();
          await page.waitForFunction((id) => {
            const doc = (globalThis as any).document;
            const selected = doc.querySelector(
              '#agent-list .agent[aria-current="page"]',
            );
            return (
              selected &&
              selected.getAttribute("data-id") !== id &&
              selected.classList.contains("cursor")
            );
          }, id);
          await page.unroute(`${base}api/tree`);
          continue;
        }
        releaseTree();
        const row = page.locator(`#agent-list .agent[data-id="${id}"]`);
        await row.waitFor({ state: "attached" });
        expect(await row.getAttribute("aria-current")).toBe("page");
        expect(await row.getAttribute("class")).toContain("cursor");
        if (width === 412) {
          await page.locator("#input").blur();
          await page.locator("#menu-btn").click();
        }
        await page.waitForFunction((id) => {
          const browser = globalThis as any;
          const row = browser.document
            .querySelector(`#agent-list .agent[data-id="${id}"]`)
            .getBoundingClientRect();
          return row.left >= 0 && row.right <= browser.innerWidth;
        }, id);
        expect(
          await row.evaluate((el) => {
            const row = el.getBoundingClientRect();
            const list = el.closest("#agent-list")!.getBoundingClientRect();
            return row.top >= list.top && row.bottom <= list.bottom;
          }),
        ).toBe(true);
        const evidence = process.env.FOCUS_EVIDENCE_DIR;
        if (evidence) {
          await mkdir(evidence, { recursive: true });
          await page.screenshot({
            path: join(evidence, `focus-${width}-${start}.png`),
          });
        }
        await page.unroute(`${base}api/tree`);
        if (width === 412)
          await page.locator("#sidebar .agent.selected").click();
      }
      await context.close();
    }
  },
  // Regression: #3370 #3367 auto-open folds; #3162 saved manual folds.
  async function test_agent_folds_survive_reload(browser, base) {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
    });
    const create = async (title: string, parent: string | null) => {
      const response = await page.request.post(`${base}api/conversations`, {
        data: { parent },
      });
      const id = (await response.json()).id as string;
      await page.request.post(`${base}api/conversations/${id}/rename`, {
        data: { title },
      });
      return id;
    };
    const opened = await create("Saved open parent", null);
    const openedChild = await create("Saved open child", opened);
    const folded = await create("Saved folded parent", null);
    const foldedChild = await create("Saved folded child", folded);
    const takenOver = await create("Taken-over grandchild", foldedChild);
    const other = await create("Selected agent", null);
    const row = (id: string) => page.locator(`.agent[data-id="${id}"]`);
    const current = (id: string) =>
      page.locator(`.agent[data-id="${id}"][aria-current="page"]`);
    const press = async (id: string, key: string) => {
      await row(id).click();
      await current(id).waitFor();
      await row(id).focus();
      await page.keyboard.press(key);
    };
    const saved = () =>
      page.evaluate(() => {
        const browser = globalThis as any;
        return JSON.parse(
          browser.localStorage.getItem("recurse.sidebarAgentFolds") || "{}",
        );
      });
    await page.addInitScript(
      ({ opened, folded }) => {
        const browser = globalThis as any;
        if (browser.localStorage.getItem("recurse.sidebarAgentFolds") === null)
          browser.localStorage.setItem(
            "recurse.sidebarAgentFolds",
            JSON.stringify({ open: [opened], collapsed: folded }),
          );
      },
      { opened, folded },
    );
    await page.goto(`${base}#agent=${folded}`);
    await current(folded).waitFor();
    await browserExpect(row(openedChild)).toHaveCount(0);
    await browserExpect(row(foldedChild)).toHaveCount(0);
    expect(await saved()).toEqual({ version: 2, open: [], collapsed: folded });
    await row(opened).click();
    await current(opened).waitFor();
    await browserExpect(row(openedChild)).toBeVisible();
    await row(folded).click();
    await current(folded).waitFor();
    await browserExpect(row(foldedChild)).toBeVisible();
    await browserExpect(row(openedChild)).toHaveCount(0);
    const ids = await page
      .locator("#agent-list .agent[data-id]")
      .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-id")));
    const distance = ids.indexOf(opened) - ids.indexOf(folded);
    await row(folded).focus();
    for (let step = 0; step < Math.abs(distance); step++)
      await page.keyboard.press(distance > 0 ? "j" : "k");
    await browserExpect(row(opened)).toHaveAttribute("aria-selected", "true");
    await browserExpect(current(folded)).toHaveCount(1);
    await page.keyboard.press("l");
    await current(opened).waitFor();
    await browserExpect(row(openedChild)).toBeVisible();
    await row(folded).click();
    await current(folded).waitFor();
    await browserExpect(row(openedChild)).toHaveCount(0);
    const takeover = await page.request.post(
      `${base}api/conversations/${takenOver}/take-over`,
      { data: { taken_over: true } },
    );
    expect(takeover.ok()).toBe(true);
    await row(other).click();
    await current(other).waitFor();
    await browserExpect(row(takenOver)).toBeVisible();
    await browserExpect(row(opened)).toHaveAttribute("aria-expanded", "false");
    await browserExpect(row(openedChild)).toHaveCount(0);
    await press(opened, "l");
    await press(folded, "l");
    await press(folded, "h");
    await row(foldedChild).waitFor({ state: "detached" });
    await browserExpect(row(takenOver)).toHaveCount(0);
    await browserExpect(row(openedChild)).toBeVisible();
    await page.reload();
    await current(folded).waitFor();
    await row(openedChild).waitFor();
    expect(await row(opened).getAttribute("aria-expanded")).toBe("true");
    expect(await row(folded).getAttribute("aria-expanded")).toBe("false");
    expect(await row(foldedChild).count()).toBe(0);
    expect(await saved()).toEqual({
      version: 2,
      open: [opened],
      collapsed: folded,
    });
    expect(
      (await page.request.delete(`${base}api/conversations/${opened}`)).ok(),
    ).toBe(true);
    await row(opened).waitFor({ state: "detached" });
    await page.waitForFunction((id) => {
      const browser = globalThis as any;
      return !browser.localStorage
        .getItem("recurse.sidebarAgentFolds")
        .includes(id);
    }, opened);
    expect(await saved()).toEqual({ version: 2, open: [], collapsed: folded });
    await page.evaluate(() => {
      const browser = globalThis as any;
      browser.localStorage.setItem(
        "recurse.sidebarAgentFolds",
        JSON.stringify({
          version: 2,
          open: [
            null,
            "bad/backend/id",
            ...Array.from({ length: 501 }, (_, i) => `remote/saved-${i}`),
          ],
          collapsed: "bad/backend/id",
        }),
      );
    });
    await page.reload();
    await current(folded).waitFor();
    const bounded = await saved();
    expect(bounded.open.length).toBe(500);
    expect(bounded.open[0]).toBe("remote/saved-1");
    expect(bounded.open.at(-1)).toBe("remote/saved-500");
    expect(bounded.collapsed).toBeNull();
    await page.close();
  },
  // Feature: #4030 Settings chooses how many subagent levels the sidebar opens automatically; selection lists its subagents until focus moves.
  async function test_open_levels_setting_controls_automatic_folds(
    browser,
    base,
  ) {
    const setup = await browser.newContext();
    const create = async (parent: string | null) => {
      const response = await setup.request.post(`${base}api/conversations`, {
        data: { parent },
      });
      return (await response.json()).id as string;
    };
    const parent = await create(null);
    const child = await create(parent);
    const grandchild = await create(child);
    const sibling = await create(parent);
    const other = await create(null);
    const otherChild = await create(other);
    const takenOver = await create(otherChild);
    const third = await create(null);
    const thirdChild = await create(third);
    expect(
      (
        await setup.request.post(
          `${base}api/conversations/${takenOver}/take-over`,
          { data: { taken_over: true } },
        )
      ).ok(),
    ).toBe(true);
    await setup.close();
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const context = await browser.newContext({
        viewport: { width, height: 800 },
        hasTouch: phone,
        isMobile: phone,
      });
      await context.addInitScript(() =>
        (globalThis as any).localStorage.removeItem(
          "recurse.sidebarOpenLevels",
        ),
      );
      const page = await context.newPage();
      const row = (id: string) => page.locator(`.agent[data-id="${id}"]`);
      const shown = async (visible: string[], hidden: string[]) => {
        for (const id of visible) await browserExpect(row(id)).toHaveCount(1);
        for (const id of hidden) await browserExpect(row(id)).toHaveCount(0);
      };
      await page.goto(`${base}#agent=${child}`);
      await page
        .locator(`.agent[data-id="${child}"][aria-current="page"]`)
        .waitFor();
      await shown(
        [parent, child, grandchild, other, otherChild, takenOver, third],
        [thirdChild],
      );
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="appearance"]').click();
      await openDetail(page, /^Sidebar/);
      const levels = page.getByRole("combobox", {
        name: "Subagent levels shown automatically",
      });
      await browserExpect(levels).toHaveValue("0");
      const directory = process.env.RECURSE_BROWSER_SCREENSHOT_DIR;
      await levels.scrollIntoViewIfNeeded();
      if (directory)
        await page.screenshot({
          path: `${directory}/open-levels-${width}.png`,
        });
      await levels.selectOption("1");
      await shown([thirdChild], []);
      await levels.selectOption("2");
      await shown([thirdChild, grandchild], []);
      await levels.selectOption("0");
      await shown([parent, child, grandchild], [thirdChild]);
      await closeDetails(page);
      const closeSettings = async () => {
        await page.locator("#settings-close").click();
        await page.locator("#settings-close").waitFor({ state: "hidden" });
      };
      await closeSettings();
      const tap = async (id: string) => {
        if (phone) {
          await expectHitCorners(row(id), {
            horizontalInset: 3,
            verticalInset: 3,
          });
          await checkedTap(row(id));
        } else {
          const { x, y } = await checkedHitPoint(row(id));
          await page.mouse.click(x, y);
        }
        await row(id).and(page.locator('[aria-current="page"]')).waitFor();
        if (phone) {
          await page.locator("#sidebar[inert]").waitFor({ state: "attached" });
          await page.locator("#menu-btn").tap();
          await page.locator("#sidebar.open").waitFor();
        }
      };
      await tap(third);
      await shown([third, thirdChild], [child, grandchild]);
      await tap(parent);
      await shown([parent, child, sibling], [thirdChild, grandchild]);
      await tap(child);
      await shown([grandchild, sibling], [thirdChild]);
      await tap(sibling);
      await shown([child, sibling], [grandchild]);
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="appearance"]').click();
      await openDetail(page, /^Sidebar/);
      await levels.selectOption("1");
      await closeDetails(page);
      await closeSettings();
      await shown([child, thirdChild], [grandchild]);
      await tap(third);
      await shown([child, thirdChild], [grandchild]);
      await tap(child);
      await shown([grandchild, thirdChild], []);
      await tap(third);
      await shown([child, thirdChild], [grandchild]);
      await context.close();
    }
  },
  // Regression: #4483 a first message whose create got no answer waited until a reload.
  async function test_unanswered_create_makes_one_agent(browser, base) {
    const { context, page } = await openPage(browser, {
      viewport: { width: 1280, height: 800 },
    });
    try {
      const agents = async () => {
        const tree = await page.request.get(`${base}api/tree`);
        return ((await tree.json()) as unknown[]).length;
      };
      const creates: { id?: string }[] = [];
      const deliveries: string[] = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/deliver"))
          deliveries.push(request.postDataJSON().content);
      });
      const unanswered = Promise.withResolvers<void>();
      const reset = Promise.withResolvers<void>();
      await page.route(`${base}api/conversations`, async (route) => {
        creates.push(route.request().postDataJSON());
        if (creates.length === 1) {
          await route.fetch();
          unanswered.resolve();
        } else if (creates.length === 2) {
          await route.fetch();
          await route.abort("connectionreset");
          reset.resolve();
        } else await route.continue();
      });
      await page.clock.install();
      await gotoRoot(page, base);
      await page.locator(".agent.selected").waitFor();
      const before = await agents();
      await startNewAgent(page);
      const input = page.locator("#input");
      await input.fill("Reply only Made once");
      await input.press("Enter");
      await unanswered.promise;
      await input.fill("Reply only Second message");
      await input.press("Enter");
      while (creates.length < 2) await page.clock.runFor(5_000);
      await reset.promise;
      while (creates.length < 3) await page.clock.runFor(5_000);
      await page.waitForURL(`${base}#agent=${creates[0]!.id}`);
      for (const reply of ["Made once", "Second message"])
        await page.getByText(reply, { exact: true }).waitFor();
      await browserExpect(page.locator("#messages .msg.user")).toHaveText([
        /Reply only Made once/,
        /Reply only Second message/,
      ]);
      expect(deliveries).toEqual([
        "Reply only Made once",
        "Reply only Second message",
      ]);
      expect(await agents()).toBe(before + 1);
    } finally {
      await context.close();
    }
  },
  async function test_first_message_survives_a_reload(browser, base) {
    const { context, page } = await openPage(browser, {
      viewport: { width: 1280, height: 800 },
    });
    try {
      const agents = async () => {
        const tree = await page.request.get(`${base}api/tree`);
        return ((await tree.json()) as unknown[]).length;
      };
      const creates: { id?: string; level?: number }[] = [];
      const deliveries: string[] = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/deliver"))
          deliveries.push(request.postDataJSON().content);
      });
      const madeAgain = Promise.withResolvers<void>();
      const made = Promise.withResolvers<void>();
      await page.route(`${base}api/conversations`, async (route) => {
        creates.push(route.request().postDataJSON());
        const held = { 1: made, 3: madeAgain }[creates.length];
        if (!held) return route.continue();
        await route.fetch();
        held.resolve();
      });
      await gotoRoot(page, base);
      await page.locator(".agent.selected").waitFor();
      const before = await agents();
      await startNewAgent(page);
      const input = page.locator("#input");
      await input.fill("Typed first");
      await input.press("Enter");
      await made.promise;
      await input.fill("Reply only Kept text");
      await input.press("Enter");
      await browserExpect(input).toHaveValue("");
      await page.reload();
      await browserExpect(input).toHaveValue(
        "Typed first\n\nReply only Kept text",
      );
      expect(deliveries).toEqual([]);
      await input.press("Enter");
      await page.waitForURL(`${base}#agent=${creates[0]!.id}`);
      await page.getByText("Kept text", { exact: true }).waitFor();
      await page.reload();
      await page.getByText("Kept text", { exact: true }).waitFor();
      await browserExpect(input).toHaveValue("");
      await browserExpect(page.locator("#messages .msg.user")).toHaveCount(1);
      expect(creates.map(({ id }) => id)).toEqual([
        creates[0]!.id,
        creates[0]!.id,
      ]);
      expect(deliveries).toEqual(["Typed first\n\nReply only Kept text"]);
      expect(await agents()).toBe(before + 1);
      await startNewAgent(page);
      await input.fill("Reply only Other level");
      await input.press("Enter");
      await madeAgain.promise;
      await page.reload();
      await browserExpect(input).toHaveValue("Reply only Other level");
      const level = page.locator("#composer #model-trigger");
      await browserExpect(level).toHaveText("Opus 5.6 Medium");
      await level.click();
      await page
        .getByRole("slider", { name: "Effort level" })
        .press("ArrowRight");
      await browserExpect(level).toHaveText("Opus 5.6 High");
      await page.keyboard.press("Escape");
      await input.press("Enter");
      await page.getByText("Other level", { exact: true }).waitFor();
      expect(creates).toHaveLength(4);
      expect(creates[3]!.id).not.toBe(creates[2]!.id);
      expect(page.url()).toBe(`${base}#agent=${creates[3]!.id}`);
      await browserExpect(level).toHaveText("Opus 5.6 High");
      expect(deliveries).toHaveLength(2);
    } finally {
      await context.close();
    }
  },
];
if (import.meta.main) {
  if (process.argv.includes("--list"))
    console.log(tests.map((test) => test.name).join("\n"));
  else await runBrowserTests([["new-agent-focus", tests]]);
}
