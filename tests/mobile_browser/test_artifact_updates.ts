import { expect } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import * as artifacts from "../../src/extensions/plugins/artifacts";
import {
  addComment,
  listComments,
} from "../../src/extensions/plugins/artifacts/artifacts/index";
import {
  LOGIN,
  captureErrors,
  openPage,
  screenshot,
  rootAgentId,
  runBrowserTests,
  startServer,
  stopServer,
  type BrowserTest,
} from "./harness";
import { gotoRoot } from "./app_page";
import { parseDeck, serializeDeck } from "recurse/artifacts";
import {
  ARTIFACT,
  ARTIFACT_VERSION,
  commentHighlights,
  postArtifactComment,
  resolveArtifactComment,
  submitArtifactComments,
} from "./artifact_support";

type ArtifactRemote = {
  base: string;
  data: string;
  root: string;
  cookie: string;
};

async function withRemoteArtifactServer(
  base: string,
  label: string,
  test: (remote: ArtifactRemote) => Promise<void>,
): Promise<void> {
  const remote = await startServer({ auth: true });
  let testFailed = false;
  try {
    await test(remote);
  } catch (error) {
    testFailed = true;
    throw error;
  } finally {
    const errors: unknown[] = [];
    try {
      const response = await fetch(`${base}api/backends/${label}`, {
        method: "DELETE",
      });
      if (!response.ok && !(testFailed && response.status === 404))
        throw Error(`Could not disconnect ${label}: HTTP ${response.status}`);
    } catch (error) {
      errors.push(error);
    }
    try {
      await stopServer(remote);
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) {
      const failure = new AggregateError(errors, `Cleanup failed for ${label}`);
      if (!testFailed) throw failure;
      console.error(failure);
    }
  }
}

async function assertRemoteAppRevalidation(
  browser: Browser,
  base: string,
  remote: ArtifactRemote,
): Promise<void> {
  const { cookie, root: remoteOwner } = remote;
  const remoteContext = {
    artifactsDir: join(remote.data, "data", "artifact_repos"),
    trashDir: join(remote.data, "data", "trash"),
  };
  const app = await artifacts.create(remoteContext, {
    owner: remoteOwner,
    title: "Remote app",
  });
  await writeFile(
    join(String(app.repo_path), "index.html"),
    '<button id="count" onclick="this.textContent=\'clicked\'">click</button>',
  );
  const published = await artifacts.publish(
    remoteContext,
    remoteOwner,
    String(app.id),
  );
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  expect(
    (
      await page.request.post(base + "api/backends", {
        data: { label: "CacheRemote", url: remote.base, password: LOGIN },
      })
    ).ok(),
  ).toBeTrue();
  const path = `/api/backends/CacheRemote/artifacts/${app.id}/page`;
  const initial = page.waitForResponse(
    (response) => new URL(response.url()).pathname === path,
  );
  void initial.catch(() => {});
  await page.goto(
    `${base}#agent=${encodeURIComponent(`CacheRemote/${remoteOwner}`)}&artifact=${app.id}`,
  );
  const frame = page.frameLocator("iframe.artifact-embed-page");
  await frame.locator("#count").click();
  await frame.getByText("clicked", { exact: true }).waitFor();
  const pane = page.locator('.pane-col[data-pane="report"]');
  await pane.locator(".pane-body").focus();
  await page.keyboard.press("h");
  await pane.locator(".artifact-list").waitFor();
  await page.keyboard.press("Enter");
  await frame.getByText("clicked", { exact: true }).waitFor();
  const etag = (await initial).headers().etag;
  expect(etag).toBeTruthy();
  const unauthorized = await fetch(
    `${remote.base}api/artifacts/${app.id}/page?agent=${remoteOwner}&version=${published.version}`,
    { headers: { "If-None-Match": etag! } },
  );
  expect(unauthorized.status).not.toBe(304);
  expect(unauthorized.ok).toBeFalse();
  const revalidation = page.waitForRequest(
    (request) => new URL(request.url()).pathname === path,
  );
  void revalidation.catch(() => {});
  await page.reload();
  expect((await (await revalidation).allHeaders())["if-none-match"]).toBe(etag);
  await frame.locator("#count").click();
  await frame.getByText("clicked", { exact: true }).waitFor();
  await mkdir(join(remote.data, "data/config"), { recursive: true });
  await writeFile(
    join(remote.data, "data/config/themes.json"),
    JSON.stringify({ theme: "Ocean" }),
  );
  const themed = await fetch(
    `${remote.base}api/artifacts/${app.id}/page?agent=${remoteOwner}&version=${published.version}`,
    {
      headers: { cookie, "If-None-Match": etag! },
    },
  );
  expect(themed.status).toBe(200);
  expect(themed.headers.get("etag")).not.toBe(etag);
  const doc = await artifacts.create(remoteContext, {
    owner: remoteOwner,
    title: "Remote doc",
  });
  await writeFile(
    join(String(doc.repo_path), "index.md"),
    "# Remote doc\n\nRemote anchor.\n",
  );
  await artifacts.publish(remoteContext, remoteOwner, String(doc.id));
  await page.goto(
    `${base}#agent=${encodeURIComponent(`CacheRemote/${remoteOwner}`)}&artifact=${doc.id}`,
  );
  await pane.locator(".report-doc").getByText("Remote anchor.").waitFor();
  await postArtifactComment(page, "mouse", "Remote anchor.", "Remote note");
  await submitArtifactComments(page);
  await pane.getByRole("button", { name: "Next comment" }).click();
  await browserExpect(
    pane
      .locator(".comment-thread", { hasText: "Remote note" })
      .getByRole("img", { name: "Sent" }),
  ).toBeVisible();
  expect(
    (
      await listComments(remoteContext, remoteOwner, String(doc.id), {
        id: null,
      })
    ).map(({ status, text }) => [status, text]),
  ).toEqual([["sent", "Remote note"]]);
  await page.close();
}

export const tests: BrowserTest[] = [
  // Feature: #2728 Git commits publish into the already-open Artifact pane.
  async function test_artifact_commit_updates_open_pane(browser, base, data) {
    const page = await browser.newPage();
    await gotoRoot(page, base);
    await page.locator(`.agent.selected[data-id="${rootAgentId()}"]`).waitFor();
    const context = {
      artifactsDir: join(data, "data", "artifact_repos"),
      trashDir: join(data, "data", "trash"),
    };
    for (const kind of ["document", "app"]) {
      const item = await artifacts.create(context, {
        owner: rootAgentId(),
        title: `Commit ${kind}`,
      });
      const repo = String(item.repo_path);
      const entry = kind === "document" ? "index.md" : "index.html";
      const content = (text: string) =>
        kind === "document"
          ? `# ${text}`
          : `<h1>${text}</h1><button>Try</button>`;
      await writeFile(join(repo, entry), content("Initial commit"));
      await artifacts.publish(context, rootAgentId(), String(item.id));
      await page.goto(`${base}#artifact=${item.id}`);
      const visible = (text: string) =>
        kind === "document"
          ? page.getByRole("heading", { name: text, exact: true })
          : page
              .frameLocator("iframe.artifact-embed-page")
              .getByRole("heading", {
                name: text,
                exact: true,
              });
      await visible("Initial commit").waitFor();
      await writeFile(join(repo, entry), content("Committed update"));
      await Bun.$`git -C ${repo} add --all`.quiet();
      const start = performance.now();
      const commit = Bun.spawn(
        ["git", "-C", repo, "commit", "-m", `Update ${kind}`],
        {
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      let output = "";
      let published: number | undefined;
      const completion = (async () => {
        for await (const chunk of commit.stderr) {
          output += new TextDecoder().decode(chunk);
          if (published === undefined && /"command":\s*"publish"/.test(output))
            published = Math.round(performance.now() - start);
        }
        return {
          exitCode: await commit.exited,
          completed: Math.round(performance.now() - start),
        };
      })();
      await visible("Committed update").waitFor();
      console.log(
        `ARTIFACT_LATENCY ${kind} viewer=${Math.round(performance.now() - start)}ms`,
      );
      const { exitCode, completed } = await completion;
      console.log(
        `ARTIFACT_LATENCY ${kind} published=${published}ms completion=${completed}ms`,
      );
      expect(exitCode).toBe(0);
      const head = (await Bun.$`git -C ${repo} rev-parse HEAD`.text()).trim();
      expect(
        (await artifacts.get(context, rootAgentId(), String(item.id))).version,
      ).toBe(head);
      if (kind === "app") {
        expect(output).toMatch(/"command":\s*"check"/);
        expect(output).toMatch(/"ok":\s*true/);
        await writeFile(
          join(repo, entry),
          '<script type="module" src="./missing.ts"></script>',
        );
        await Bun.$`git -C ${repo} add --all`.quiet();
        const failed =
          await Bun.$`git -C ${repo} commit -m ${"Broken app"}`.quiet();
        expect(failed.stderr.toString()).toMatch(/"code":\s*"build"/);
        expect(
          (await artifacts.get(context, rootAgentId(), String(item.id)))
            .version,
        ).toBe(head);
        await visible("Committed update").waitFor();
      }
    }
    await page.close();
  },

  // Feature: #4475 An Artifact appears by itself once its first version is saved.
  async function test_artifact_appears_with_first_version(browser, base, data) {
    await withRemoteArtifactServer(base, "FirstVersion", async (remote) => {
      expect(
        (
          await fetch(`${base}api/backends`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              label: "FirstVersion",
              url: remote.base,
              password: LOGIN,
            }),
          })
        ).ok,
      ).toBeTrue();
      const made = await fetch(`${base}api/conversations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parent: null, title: "Slide maker" }),
      });
      const { id: slideMaker } = (await made.json()) as { id: string };
      const slides = JSON.stringify({
        format: "recurse-slides/1",
        theme: "paper",
        slides: [
          {
            id: "intro",
            layout: "title",
            elements: [{ id: "title", type: "text", text: "# First words" }],
          },
        ],
      });
      const doc = ["Doc", "index.md", "# First words"] as const;
      for (const [directory, agent, width, others] of [
        [
          data,
          rootAgentId(),
          1280,
          [
            ["App", "index.html", "<h1>First words</h1>"],
            ["Slides", "slides.json", slides, slideMaker],
          ],
        ],
        [remote.data, `FirstVersion/${remote.root}`, 412, []],
      ] as const) {
        const viewed = agent.split("/").at(-1)!;
        const size = { viewport: { width, height: 844 }, touch: width < 700 };
        const context = {
          artifactsDir: join(directory, "data", "artifact_repos"),
          trashDir: join(directory, "data", "trash"),
        };
        const hash = `#agent=${encodeURIComponent(agent)}`;
        const closed = await openPage(browser, size);
        const linked = await openPage(browser, size);
        const lists = (page: Page) =>
          page.waitForResponse((response) =>
            /\/artifacts\?agent=/.test(response.url()),
          );
        const firstList = lists(closed.page);
        await closed.page.goto(base + hash);
        await firstList;
        const entry = closed.page.locator(
          '#pane-menu .pane-menu-item[data-pane="report"]',
        );
        const had = await entry.count();
        for (const [name, file, body, owner = viewed] of [doc, ...others]) {
          const reread = name === "Doc" ? lists(closed.page) : null;
          const item = await artifacts.create(context, {
            owner,
            title: `New ${name}`,
          });
          if (reread) {
            const { artifacts: listed } = await (await reread).json();
            expect(listed.map(({ id }: { id: string }) => id)).not.toContain(
              item.id,
            );
            expect(await entry.count()).toBe(had);
            await screenshot(closed.page, `first-version/closed-${width}`);
          }
          const { page } = linked;
          await page.goto(`${base}${hash}&artifact=${item.id}`);
          const pane = page.locator('.pane-col[data-pane="report"]');
          await pane
            .getByText("Nothing here yet. It appears once the agent saves it.")
            .waitFor();
          await browserExpect(
            pane.locator(".artifact-file-card, .artifact-flag"),
          ).toHaveCount(0);
          await screenshot(page, `first-version/${name}-empty-${width}`);
          await page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
              url.pathname.endsWith("/artifacts/revision") &&
              url.searchParams.get("agent") === owner
            );
          });
          const repo = String(item.repo_path);
          await writeFile(join(repo, file), body);
          await Bun.$`git -C ${repo} add --all`.quiet();
          await Bun.$`git -C ${repo} commit -m First`.quiet();
          await (
            name === "App"
              ? page.frameLocator("iframe.artifact-embed-page")
              : pane.locator(".report-doc")
          )
            .getByText("First words")
            .first()
            .waitFor();
          await browserExpect(pane.getByText("Nothing here yet")).toHaveCount(
            0,
          );
          await screenshot(page, `first-version/${name}-saved-${width}`);
          if (name === "Doc")
            await browserExpect(entry).toHaveClass(/attention/);
        }
        expect([...closed.errors, ...linked.errors]).toEqual([]);
        await closed.context.close();
        await linked.context.close();
      }
    });
  },

  // Regression: #2740 content settled with Refresh disabled until an unrelated toolbar render.
  async function test_artifact_disk_publication_refresh(browser, base, data) {
    await withRemoteArtifactServer(base, "ArtifactRemote", async (remote) => {
      const remoteOwner = remote.root;
      for (const [directory, label, owner] of [
        [data, "", rootAgentId()],
        [remote.data, "ArtifactRemote", remoteOwner],
      ] as const) {
        const page = await browser.newPage({
          viewport: { width: 390, height: 844 },
        });
        const errors = captureErrors(page);
        await page.addInitScript(() => {
          const dom = globalThis as any;
          new dom.MutationObserver((records: any[]) => {
            for (const record of records) {
              const pane = record.target;
              if (
                record.attributeName !== "aria-busy" ||
                pane.getAttribute("aria-busy") !== "false" ||
                !pane.textContent?.includes("Initial disk content")
              )
                continue;
              const refresh = pane.parentElement?.querySelector(
                ".artifact-refresh-btn",
              );
              if (
                refresh &&
                (globalThis as any).__settledArtifactRefreshDisabled ===
                  undefined
              )
                (globalThis as any).__settledArtifactRefreshDisabled =
                  refresh.disabled;
            }
          }).observe(dom.document, { subtree: true, attributes: true });
        });
        const agent = label ? `${label}/${owner}` : owner;
        const apiBase = label ? `/api/backends/${label}` : "/api";
        if (label) {
          expect(
            (
              await page.request.post(base + "api/backends", {
                data: { label, url: remote.base, password: LOGIN },
              })
            ).ok(),
          ).toBeTrue();
          await page.goto(base);
          await page
            .locator(
              `.backend-section[data-backend="${label}"] .agent[data-id="${agent}"]`,
            )
            .waitFor();
        }
        const context = {
          artifactsDir: join(directory, "data", "artifact_repos"),
          trashDir: join(directory, "data", "trash"),
        };
        const item = await artifacts.create(context, {
          owner,
          title: "Disk refresh",
        });
        const repo = String(item.repo_path);
        const publish = async (text: string) => {
          await writeFile(
            join(repo, "index.md"),
            `${text}\n\n![Disk image](figure.svg)`,
          );
          await writeFile(
            join(repo, "figure.svg"),
            `<svg xmlns="http://www.w3.org/2000/svg" width="${text.length * 10}" height="40"><rect width="100%" height="100%" fill="steelblue"/></svg>`,
          );
          await artifacts.publish(context, owner, String(item.id));
        };
        await publish("Initial disk content");
        const revisionRead = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname ===
            `${apiBase}/artifacts/revision`,
        );
        void revisionRead.catch(() => {});
        await page.goto(
          `${base}#agent=${encodeURIComponent(agent)}&artifact=${item.id}`,
        );
        await page.getByText("Initial disk content", { exact: true }).waitFor();
        await page.waitForFunction(
          () =>
            typeof (globalThis as any).__settledArtifactRefreshDisabled ===
            "boolean",
        );
        expect(
          await page.evaluate(
            () => (globalThis as any).__settledArtifactRefreshDisabled,
          ),
        ).toBeFalse();
        const revision = await revisionRead;
        expect(revision.status()).toBe(200);
        expect(new URL(revision.url()).searchParams.get("agent")).toBe(owner);
        const waitForRevision = async (
          expected: string | null,
          etag?: string,
        ) => {
          expect(typeof expected).toBe("string");
          const deadline = performance.now() + 2000;
          for (;;) {
            const response = await page.request.get(
              base + apiBase.slice(1) + "/tree",
              {
                headers: etag ? { "If-None-Match": etag } : {},
              },
            );
            const actual =
              response.status() === 200
                ? (await response.json()).find((row: any) => row.id === owner)
                    ?.revisions?.artifacts
                : null;
            if (actual === expected || performance.now() >= deadline) {
              expect(response.status()).toBe(200);
              expect(actual).toBe(expected);
              return response;
            }
            await Bun.sleep(100);
          }
        };
        const oldRevision = await artifacts.revision(context, owner);
        const treeResponse = await waitForRevision(oldRevision);
        const treeEtag = treeResponse.headers().etag!;
        expect(
          (
            await page.request.get(base + apiBase.slice(1) + "/tree", {
              headers: { "If-None-Match": treeEtag },
            })
          ).status(),
        ).toBe(304);
        const fileRequests: string[] = [];
        page.on("request", (request) => {
          if (
            new URL(request.url()).pathname.endsWith(
              `/artifacts/${item.id}/file`,
            )
          )
            fileRequests.push(request.url());
        });
        await publish("Manually refreshed disk content");
        const publishedRevision = await artifacts.revision(context, owner);
        expect(publishedRevision).not.toBe(oldRevision);
        const changedTree = await waitForRevision(publishedRevision, treeEtag);
        expect(changedTree.headers().etag).not.toBe(treeEtag);
        await page
          .getByRole("button", { name: "Refresh artifact", exact: true })
          .click({ timeout: 2000 });
        await page
          .getByText("Manually refreshed disk content", { exact: true })
          .waitFor({ timeout: 2000 });
        await page.waitForFunction(
          () =>
            (globalThis as any).document.querySelector(".artifact-image")
              ?.naturalWidth ===
            "Manually refreshed disk content".length * 10,
        );
        expect(
          fileRequests.some(
            (url) => new URL(url).searchParams.get("path") === "figure.svg",
          ),
        ).toBeTrue();
        fileRequests.length = 0;
        await Promise.all([
          page.waitForRequest(
            (request) =>
              new URL(request.url()).searchParams.get("path") === "figure.svg",
          ),
          page
            .getByRole("button", { name: "Refresh artifact", exact: true })
            .click(),
        ]);
        const text = "Automatically refreshed disk content";
        await publish(text);
        const paragraph = page.getByRole("paragraph").filter({ hasText: text });
        await paragraph.waitFor({ timeout: 2000 });
        expect(
          fileRequests.every((url) =>
            new URL(url).pathname.startsWith(apiBase + "/"),
          ),
        ).toBeTrue();
        if (label) {
          const { version } = await artifacts.get(
            context,
            owner,
            String(item.id),
          );
          await addComment(
            context,
            owner,
            String(item.id),
            {
              id: `agent.${owner}`,
              kind: "agent",
              name: "Remote helper",
              moderator: true,
            },
            {
              version: String(version),
              quote: text,
              text: "Checked on the remote",
            },
          );
          await browserExpect
            .poll(() => commentHighlights(page))
            .toEqual([text]);
          await page.getByRole("button", { name: "Next comment" }).click();
          await browserExpect(
            page.locator(".comment-thread .report-comment-meta"),
          ).toHaveText("Remote helper · Agent");
          await resolveArtifactComment(page, text);
          await browserExpect(page.locator(".comment-thread")).toHaveCount(0);
          await browserExpect
            .poll(async () =>
              (
                await listComments(context, owner, String(item.id), {
                  id: null,
                })
              ).map((comment) => comment.status),
            )
            .toEqual(["resolved"]);
          const latest = await artifacts.get(context, owner, String(item.id));
          await artifacts.deleteArtifact(
            context,
            owner,
            String(item.id),
            String(latest.version),
          );
          await browserExpect(paragraph).toBeHidden();
          const orphan = await artifacts.create(context, {
            owner: "0123456789ab",
            title: "Remote orphan",
          });
          await writeFile(
            join(String(orphan.repo_path), "index.md"),
            "Kept on the remote",
          );
          await artifacts.publish(context, "0123456789ab", String(orphan.id));
          const link = `#agent=${encodeURIComponent(`${label}/0123456789ab`)}&artifact=${orphan.id}`;
          await page.goto(`${base}#agent=${rootAgentId()}`);
          await page
            .locator(`.agent.selected[data-id="${rootAgentId()}"]`)
            .waitFor({ state: "attached" });
          await page.goto(base + link);
          await page.getByText("Kept on the remote", { exact: true }).waitFor();
          await page
            .locator(`.agent.selected[data-id="${agent}"]`)
            .waitFor({ state: "attached" });
        }
        expect(errors).toEqual([]);
        await page.close();
      }
    });
  },

  async function test_remote_artifact_app_revalidates(browser, base) {
    await withRemoteArtifactServer(base, "CacheRemote", (remote) =>
      assertRemoteAppRevalidation(browser, base, remote),
    );
  },

  // Regression: #2497 an open Artifact waited for the 15-second list refresh during a turn.
  async function test_artifact_follows_publication_during_running_turn(
    browser,
    base,
    data,
  ) {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
    });
    const { agent } = await (
      await page.request.post(`${base}__browser-test/seed-live-tools`, {
        data: { mode: "long" },
      })
    ).json();
    const context = {
      artifactsDir: join(data, "data", "artifact_repos"),
      trashDir: join(data, "data", "trash"),
    };
    const item = await artifacts.create(context, {
      owner: agent,
      title: "Live publication",
    });
    const repo = String(item.repo_path);
    await writeFile(
      join(repo, "index.html"),
      "<!doctype html><body>Initial version</body>",
    );
    const initial = await artifacts.publish(context, agent, String(item.id));
    await page.goto(`${base}#agent=${agent}&artifact=${item.id}`);
    await page
      .frameLocator("iframe.artifact-embed-page")
      .getByText("Initial version", { exact: true })
      .waitFor();
    const delivered = await page.request.post(
      `${base}api/conversations/${agent}/deliver`,
      { data: { content: "Run tools." } },
    );
    expect(delivered.ok()).toBeTrue();
    await page
      .locator(`.agent[data-id="${agent}"] .agent-state.running`)
      .waitFor();
    await writeFile(
      join(repo, "index.html"),
      "<!doctype html><body>Latest version</body>",
    );
    const latest = await artifacts.publish(context, agent, String(item.id));
    expect(latest.version).not.toBe(initial.version);
    await page
      .frameLocator("iframe.artifact-embed-page")
      .getByText("Latest version", { exact: true })
      .waitFor({ timeout: 3000 });
    const tree = await (await page.request.get(`${base}api/tree`)).json();
    expect(tree.find((node: { id: string }) => node.id === agent).status).toBe(
      "running",
    );
    await page.close();
  },

  // Regression: #4616 A list read from before a save put the earlier version back over the saved Doc or Slides.
  async function test_saved_edit_outlives_earlier_list(browser, base, data) {
    const store = {
      artifactsDir: join(data, "data", "artifact_repos"),
      trashDir: join(data, "data", "trash"),
    };
    const owner = rootAgentId();
    const text = (id: string, words: string) => ({
      id,
      type: "text",
      text: words,
    });
    const survey = {
      Doc: {
        file: "index.md",
        source: (nests: string) =>
          `# Survey\n\n${nests} nests were active.\n\nNotes.\n`,
      },
      Slides: {
        file: "slides.json",
        source: (nests: string) =>
          serializeDeck(
            parseDeck(
              JSON.stringify({
                format: "recurse-slides/1",
                theme: "paper",
                slides: [
                  {
                    id: "one",
                    layout: "title-body",
                    elements: [
                      text("kept", "Survey"),
                      text("removed", "Draft"),
                    ],
                  },
                  {
                    id: "two",
                    layout: "title",
                    elements: [text("place", "North shore")],
                  },
                  {
                    id: "three",
                    layout: "title",
                    elements: [text("count", `${nests} nests were active.`)],
                  },
                ],
              }),
            ),
          ),
      },
    };
    for (const kind of ["Doc", "Slides"] as const) {
      const { file, source } = survey[kind];
      const { id: made, repo_path } = await artifacts.create(store, {
        owner,
        title: `Survey ${kind}`,
      });
      const id = String(made);
      const publish = async (nests: string) => {
        await writeFile(join(String(repo_path), file), source(nests));
        return String((await artifacts.publish(store, owner, id)).version);
      };
      const first = await publish("Seven");
      const { context, page, errors } = await openPage(browser, {
        viewport: { width: 1280, height: 844 },
      });
      const reading = Promise.withResolvers<void>();
      const read = Promise.withResolvers<void>();
      const reread = Promise.withResolvers<void>();
      let held = false;
      try {
        await page.exposeFunction("listRead", async (version: string) => {
          if (held || version === first) return;
          held = true;
          reading.resolve();
          await read.promise;
        });
        await page.addInitScript((id) => {
          const json = Response.prototype.json;
          Response.prototype.json = async function () {
            const value = await json.call(this);
            const item = value?.artifacts?.find?.(
              (item: { id: string }) => item.id === id,
            );
            if (item)
              await (
                window as unknown as {
                  listRead(version: string): Promise<void>;
                }
              ).listRead(item.version);
            return value;
          };
        }, id);
        await page.goto(`${base}#agent=${owner}&artifact=${id}`);
        const doc = page.getByRole("textbox", { name: "Doc text" });
        const elements = page.locator(".slide-stage .slide-element");
        if (kind === "Doc")
          await page.getByRole("button", { name: "Edit", exact: true }).click();
        await browserExpect(
          kind === "Doc" ? doc.getByText("Notes.") : elements.last(),
        ).toBeVisible();
        await publish("Eight");
        await reading.promise;
        const list = (url: URL) => url.pathname === "/api/artifacts";
        await page.route(list, async (route) => {
          await reread.promise;
          await route.continue();
        });
        const saved = page.waitForResponse(
          (response) =>
            response.request().method() === "PUT" &&
            response.url() === `${base}api/artifacts/${id}/edit`,
        );
        if (kind === "Doc") {
          await doc.getByText("Notes.").click();
          await page.keyboard.press("End");
          await page.keyboard.insertText(" Checked.");
          await page.keyboard.press("Control+s");
        } else {
          await elements.last().click();
          await page.keyboard.press("Backspace");
        }
        expect(await (await saved).json()).toHaveProperty("version");
        await browserExpect(
          kind === "Doc"
            ? page.locator(".doc-mode [role=status]")
            : page.locator(".slide-status"),
        ).toHaveText("Saved");
        const next = page.waitForRequest((request) =>
          list(new URL(request.url())),
        );
        read.resolve();
        await next;
        await browserExpect(
          page.locator(".artifact-refresh-btn"),
        ).toBeEnabled();
        const shown = async () =>
          kind === "Doc"
            ? await doc.innerText()
            : (await elements.allInnerTexts()).join();
        if (kind === "Doc") expect(await shown()).toContain("Notes. Checked.");
        else expect(await shown()).not.toContain("Draft");
        reread.resolve();
        if (kind === "Slides")
          await page
            .getByRole("button", { name: "Slide 3", exact: true })
            .click();
        await browserExpect.poll(shown).toContain("Eight nests were active.");
        expect(errors).toEqual([]);
      } finally {
        read.resolve();
        reread.resolve();
        await context.close();
      }
    }
  },
  // Regression: #3203 closed Artifact discovery must update availability without another metadata refresh.
  async function test_artifact_published_mid_session_becomes_reachable(
    browser,
    base,
  ) {
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 390, height: 844 },
      touch: true,
    });
    let published = false;
    let nonemptyHeld = false;
    let metadataHeld = false;
    let releaseArtifacts = () => {};
    let releaseMetadata = () => {};
    const artifactsReady = new Promise<void>(
      (resolve) => (releaseArtifacts = resolve),
    );
    const metadataReady = new Promise<void>(
      (resolve) => (releaseMetadata = resolve),
    );
    await page.exposeFunction("artifactMetadataApplied", () => {
      if (metadataHeld) releaseArtifacts();
    });
    await page.addInitScript(() => {
      const browser = globalThis as any;
      const fetch = browser.fetch.bind(browser);
      browser.fetch = async (...args: any[]) => {
        const response = await fetch(...args);
        const url = new URL(response.url);
        if (
          url.pathname.startsWith("/api/conversations/") &&
          url.searchParams.get("focused") === "1"
        ) {
          const read = response.arrayBuffer.bind(response);
          response.arrayBuffer = async () => {
            const body = await read();
            browser.requestAnimationFrame(() =>
              browser.requestAnimationFrame(() =>
                browser.artifactMetadataApplied(),
              ),
            );
            return body;
          };
        }
        return response;
      };
    });
    await page.route(`${base}api/conversations/*?focused=1`, async (route) => {
      const selected = nonemptyHeld && !metadataHeld;
      if (selected) metadataHeld = true;
      const response = await route.fetch();
      if (metadataHeld && !selected) await metadataReady;
      await route.fulfill({ response });
    });
    await page.route(`${base}api/artifacts**`, async (route) => {
      const url = route.request().url();
      if (url.includes("/file"))
        return route.fulfill({
          body: "# Browser artifact\nVisible body.\n",
          contentType: "text/markdown; charset=utf-8",
        });
      if (url.includes("/versions"))
        return route.fulfill({
          json: [
            {
              version: ARTIFACT_VERSION,
              status: "ready",
              created_at: ARTIFACT.created_at,
            },
          ],
        });
      if (published) {
        nonemptyHeld = true;
        await page.keyboard.press("Shift");
        await artifactsReady;
      }
      return route.fulfill({ json: published ? [ARTIFACT] : [] });
    });
    try {
      const emptyArtifacts = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/artifacts",
      );
      await gotoRoot(page, base);
      await page.locator(".agent").first().waitFor();
      const entry = page.locator(
        '#pane-menu .pane-menu-item[data-pane="report"]',
      );
      await (await emptyArtifacts).finished();
      await entry.waitFor({ state: "detached" });
      published = true;
      await entry.waitFor({ state: "attached", timeout: 25_000 });
      await page.locator("#pane-fab").click();
      await entry.click();
      await page.locator(".report-doc").waitFor();
      expect(errors).toEqual([]);
    } finally {
      releaseArtifacts();
      releaseMetadata();
      await page.unrouteAll({ behavior: "wait" });
      await context.close();
    }
  },
];

if (import.meta.main) await runBrowserTests([["panes-artifacts", tests]]);
