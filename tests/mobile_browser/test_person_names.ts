import { expect } from "bun:test";
import type { Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  runBrowserTests,
  addServerCookie,
  screenshot,
  startServer,
  stopServer,
  type BrowserTest,
} from "./harness";
import { openSettingsPanel } from "./app_page";
import { expectHitCorners } from "./page_checks";
import { showCategory } from "./settings_support";

const nameField = (page: Page) => page.getByLabel("Your name");

const senders = (page: Page) =>
  page
    .locator("#messages .msg.user")
    .evaluateAll((rows) =>
      rows.map((row) => [
        (row as any).querySelector(".msg-sender")?.textContent ?? null,
        (row as any).querySelector(".bubble").textContent,
      ]),
    );

export const tests: BrowserTest[] = [
  // Feature: #4348 a signed-in person can set a name without being asked, and messages show who else sent them.
  async function test_two_people_are_named(browser, base) {
    for (const width of [1280, 412]) {
      const agent = `people-${width}`;
      const link = `${base}#agent=${agent}`;
      const join = async (name: string) => {
        const { context, page, errors } = await openPage(browser, {
          viewport: { width, height: 844 },
          touch: width <= 700,
        });
        await page.goto(link);
        await page.locator("#input:enabled").waitFor();
        await openSettingsPanel(page);
        await showCategory(page, "access");
        const row = page.getByRole("button", { name: "Your name Not set" });
        await row.click();
        await page.getByRole("button", { name: "Cancel" }).click();
        await page.locator("#input").waitFor({ state: "attached" });
        expect(await context.cookies()).toEqual([]);
        await page.goto(`${base}name#agent=${agent}`);
        await browserExpect(nameField(page)).toBeFocused();
        if (name === "Ada") {
          await nameField(page).fill("Ada [admin]");
          await page.keyboard.press("Enter");
          await browserExpect(page.getByRole("alert")).toHaveText(
            "Use 1 to 40 characters, without [ ] < or >.",
          );
          await browserExpect(nameField(page)).toHaveValue("Ada [admin]");
          await expectHitCorners(page.getByRole("button", { name: "Save" }));
          await screenshot(page, `name-page-${width}`);
        }
        await nameField(page).fill(name);
        await page.getByRole("button", { name: "Save" }).click();
        await page.locator("#input:enabled").waitFor();
        expect(page.url()).toBe(link);
        return { context, page, errors };
      };
      const seeded = await fetch(
        `${base}__browser-test/seed-model-selection-error`,
        {
          method: "POST",
          body: JSON.stringify({ agent, model: "fauxordinary/faux-1" }),
        },
      );
      expect(seeded.ok).toBe(true);
      const ada = await join("Ada");
      const ben = await join("Ben");
      const said: [string, string][] = [];
      const seenBy = (viewer: string) =>
        said.map(([name, text]) => [name === viewer ? null : name, text]);
      for (const [person, name] of [
        [ada, "Ada"],
        [ben, "Ben"],
      ] as const) {
        const text = `Reply only Hello ${name}`;
        said.push([name, text]);
        await person.page.locator("#input").fill(text);
        await person.page.getByRole("button", { name: "Send message" }).click();
        for (const [{ page }, viewer] of [
          [ada, "Ada"],
          [ben, "Ben"],
        ] as const) {
          await page
            .locator(".msg.assistant .content", { hasText: `Hello ${name}` })
            .waitFor();
          await browserExpect.poll(() => senders(page)).toEqual(seenBy(viewer));
        }
      }
      await screenshot(ben.page, `named-messages-${width}`);
      const otherTab = await ada.context.newPage();
      await otherTab.goto(link);
      await otherTab.locator("#input:enabled").waitFor();

      const { id, version } = (await (
        await fetch(`${base}__browser-test/publish-review-artifact`, {
          method: "POST",
          body: JSON.stringify({ agent, markdown: "Shared plan." }),
        })
      ).json()) as { id: string; version: string };
      for (const [person, name] of [
        [ada.context, "Ada"],
        [ben.context, "Ben"],
        [null, "Owner"],
        [null, null],
      ] as const) {
        const url = `${base}api/artifacts/${id}/comments?agent=${agent}`;
        const data = {
          version,
          quote: "Shared plan.",
          text: `Comment by ${name ?? "nobody"}`,
        };
        const posted = person
          ? await person.request.post(url, { data })
          : await fetch(url, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(name ? { cookie: `recurse_name=${name}` } : {}),
              },
              body: JSON.stringify(data),
            });
        expect(await posted.json()).toMatchObject({
          author: { kind: "operator", name: name ?? "Owner" },
        });
      }
      for (const [{ page }, authors] of [
        [ada, { Ada: "You", Ben: "Ben", Owner: "Owner", nobody: "You" }],
        [ben, { Ada: "Ada", Ben: "You", Owner: "Owner", nobody: "You" }],
      ] as const) {
        await page.goto("about:blank");
        await page.goto(`${link}&artifact=${id}`);
        for (const [name, author] of Object.entries(authors)) {
          await page.getByRole("button", { name: "Next comment" }).click();
          await browserExpect(
            page
              .locator(".comment-thread", { hasText: `Comment by ${name}` })
              .locator(".report-comment-meta"),
          ).toHaveText(author);
          if (page === ben.page && name === "Ada")
            await screenshot(page, `named-comments-${width}`);
        }
      }

      await ada.page.goto(link);
      await ada.page.locator("#input:enabled").waitFor();
      await openSettingsPanel(ada.page);
      await showCategory(ada.page, "access");
      await ada.page.getByRole("button", { name: "Your name Ada" }).click();
      await browserExpect(nameField(ada.page)).toHaveValue("Ada");
      await screenshot(ada.page, `change-name-${width}`);
      await nameField(ada.page).fill("Ada L");
      await ada.page.getByRole("button", { name: "Save" }).click();
      await browserExpect(ada.page).toHaveURL((url) => url.pathname === "/");
      await ada.page.goto(link);
      await ada.page.locator("#input:enabled").waitFor();
      await browserExpect
        .poll(() => senders(ada.page))
        .toEqual(seenBy("Ada L"));
      await otherTab.locator("#input").fill("Reply only Hello again");
      await otherTab.getByRole("button", { name: "Send message" }).click();
      said.push(["Ada L", "Reply only Hello again"]);
      for (const [page, viewer] of [
        [otherTab, "Ada L"],
        [ben.page, "Ben"],
      ] as const) {
        if (page === ben.page) await page.goto(link);
        await page
          .locator(".msg.assistant .content", { hasText: "Hello again" })
          .waitFor();
        await browserExpect
          .poll(async () => (await senders(page)).at(-1))
          .toEqual(seenBy(viewer).at(-1));
      }

      await ada.page.goto(`${base}name#agent=${agent}`);
      await ada.page
        .getByRole("button", { name: "Forget this browser" })
        .click();
      await browserExpect(nameField(ada.page)).toHaveValue("");
      expect(ada.page.url()).toBe(`${base}name#agent=${agent}`);

      await ada.page.route("**/name", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const answer = await route.fetch({ maxRedirects: 0 });
        const { "set-cookie": _, ...headers } = answer.headers();
        await ada.context.clearCookies();
        await route.fulfill({
          status: answer.status(),
          headers: { ...headers, "referrer-policy": "no-referrer" },
        });
      });
      await nameField(ada.page).fill("Ada");
      await ada.page.getByRole("button", { name: "Save" }).click();
      await ada.page.locator("#input:enabled").waitFor();
      expect(ada.page.url()).toBe(link);
      expect(await ada.context.cookies()).toEqual([]);
      expect([...ada.errors, ...ben.errors]).toEqual([]);
      await ada.context.close();
      await ben.context.close();
    }
  },
  // Feature: #4371 the header shows who else has a chat open, and the name page offers a name already here.
  async function test_people_here(browser) {
    const server = await startServer({ auth: true });
    const post = async (path: string, body: unknown) => {
      const response = await fetch(`${server.base}${path}`, {
        method: "POST",
        headers: {
          cookie: server.cookie,
          "content-type": "application/json",
          origin: server.base.slice(0, -1),
        },
        body: JSON.stringify(body),
      });
      expect(response.ok).toBe(true);
      return (await response.json()) as any;
    };
    const visits = new Map<string, () => Promise<unknown>>();
    const beat = setInterval(() => {
      for (const visit of visits.values()) void visit();
    }, 1000);
    const arrive = async (name: string, where: string) => {
      const id = Bun.hash(name).toString(16).padStart(16, "0");
      const visit = () =>
        fetch(`${server.base}api/version`, {
          headers: {
            cookie: `${server.cookie}; recurse_name=${name}`,
            "x-recurse-viewing": `${id} ${where}`,
          },
        }).then((response) => response.json());
      visits.set(name, visit);
      return (await visit()) as { people?: { name: string }[] };
    };
    try {
      const { agent } = await post("__browser-test/seed-durable-rejected", {
        agent: "helper",
        kind: "bad-request",
        errorMessage: "400: no",
      });
      await post(`api/conversations/${agent}/rename`, { title: "Helper" });
      await post(`api/conversations/${server.root}/rename`, {
        title: "Plan the office move and budget",
      });
      for (const width of [1280, 412]) {
        visits.clear();
        const phone = width <= 700;
        const open = async (where: string) => {
          const opened = await openPage(browser, {
            viewport: { width, height: 844 },
            touch: phone,
          });
          await addServerCookie(opened.context, server);
          await opened.page.goto(`${server.base}name#agent=${where}`);
          return opened;
        };
        const ada = await open(server.root);
        await nameField(ada.page).fill("Ada");
        const checked = ada.page.waitForResponse("**/api/version");
        await ada.page.getByRole("button", { name: "Save" }).click();
        await ada.page.locator("#input:enabled").waitFor();
        await checked;
        const button = ada.page.locator("#people-here");
        await button.waitFor({ state: "hidden" });
        const title = ada.page.locator("#conv-title");
        const fits = () =>
          title.evaluate(
            (el: any) =>
              el.scrollWidth <= el.clientWidth &&
              el.scrollHeight <= el.clientHeight,
          );
        await browserExpect(title).toHaveText(
          "Plan the office move and budget",
        );
        expect(await fits()).toBe(true);

        const ben = await open(agent);
        await ben.page
          .getByRole("button", { name: "Ada", exact: true })
          .click();
        await ben.page.locator("#input:enabled").waitFor();
        const adaTwice = ben.page.locator("#people-here");
        await ben.page.waitForResponse("**/api/version");
        await adaTwice.waitFor({ state: "hidden" });
        await ben.context.addCookies([
          { name: "recurse_name", value: "Ben", url: server.base },
        ]);
        await ben.page.reload();

        await ada.page.getByTitle("1 person, none in this agent").waitFor();
        await screenshot(ada.page, `people-here-1-${width}`);
        await arrive("Cleo", server.root);
        await arrive("Dev", server.root);
        await ada.page.getByTitle("3 people, 2 in this agent").waitFor();
        await screenshot(ada.page, `people-here-3-${width}`);
        for (const name of ["Eve", "Finn"]) await arrive(name, server.root);
        const remote = await arrive("Gus", "laptop.1/helper");
        expect(remote.people?.map((person) => person.name)).toContain("Ada");
        await ada.page.getByTitle("6 people, 4 in this agent").waitFor();
        expect(await fits()).toBe(true);
        await expectHitCorners(button);
        await button.click();
        const rows = ada.page.locator("#people-here-list .menu-item");
        await browserExpect(rows).toHaveCount(6);
        await browserExpect(rows.first()).toBeFocused();
        await screenshot(ada.page, `people-here-6-${width}`);
        const second = await rows.nth(1).elementHandle();
        await arrive("Abe", server.root);
        await rows.nth(6).waitFor();
        await browserExpect(rows).toHaveCount(7);
        await browserExpect(rows.last()).toContainText("Abe");
        await browserExpect(rows.first()).toBeFocused();
        await ada.page.keyboard.press("ArrowDown");
        await browserExpect(rows.nth(1)).toBeFocused();
        expect(
          await second!.evaluate(
            (row: any) => row === row.ownerDocument.activeElement,
          ),
        ).toBe(true);
        await ada.page.keyboard.press("Escape");
        await browserExpect(rows.first()).toBeHidden();
        await browserExpect(button).toBeFocused();
        await button.click();
        await rows.filter({ hasText: "Ben" }).click();
        await browserExpect(title).toHaveText("Helper");
        await ada.page.getByTitle("7 people, 1 in this agent").waitFor();

        const link = await post("api/settings/share-links", {
          label: `Helper ${width}`,
          agent,
        });
        const { context, page } = await openPage(browser, {
          viewport: { width, height: 844 },
          touch: phone,
        });
        await page.goto(`${server.base}${link.path.slice(1)}`);
        await page.getByTitle("2 people, 2 in this agent").waitFor();
        expect(
          (
            (await (
              await context.request.get(`${server.base}api/version`, {
                headers: {
                  "x-recurse-viewing": `00000000000000ff ${server.root}`,
                },
              })
            ).json()) as any
          ).people.map((person: { name: string }) => person.name),
        ).toEqual(["Ada", "Ben"]);
        await ada.page.getByTitle("8 people, 2 in this agent").waitFor();
        await context.close();

        const checks = "**/api/version";
        await ada.page.route(checks, (route) => route.fulfill({ status: 503 }));
        await button.waitFor({ state: "hidden" });
        await ada.page.unroute(checks);
        await button.waitFor();
        await ada.page.locator("#input").fill("Unsent");
        await ada.page.route(checks, async (route) => {
          const response = await route.fetch();
          await route.fulfill({
            json: { ...(await response.json()), version: "next" },
          });
        });
        await button.waitFor({ state: "hidden" });
        await browserExpect(ada.page.locator("#update-status")).toContainText(
          "Update ready",
        );
        await ada.page.unroute(checks);
        await ada.page.evaluate(
          "dispatchEvent(new Event('recurse:check-for-update'))",
        );
        await button.waitFor();

        visits.clear();
        await ben.context.close();
        await button.waitFor({ state: "hidden" });
        expect([...ada.errors, ...ben.errors]).toEqual([]);
        await ada.context.close();
      }
    } finally {
      clearInterval(beat);
      await stopServer(server);
    }
  },
];

if (import.meta.main) await runBrowserTests([["person-names", tests]]);
