import { expect } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rmdir,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as artifacts from "../../src/extensions/plugins/artifacts";
import {
  closeImageTab,
  filesSurface,
  openListedFile,
  showFilesList,
} from "./files_support";
import type { Browser, Locator, Request, Route } from "playwright";
import { expect as browserExpect } from "playwright/test";
import { waitForPaneTransition } from "./pane_layout";
import { drainedServerLog, postFixture, type BrowserTest } from "./harness";
import { reselect, waitForLayout } from "./app_page";
import { dispatchArtifactSelection } from "./artifact_support";
import { codeEditing } from "./code_editing";
import { GREEN_WEBM, navigationPng, rectanglePdf } from "./server/media";

async function completed(base: string, agent: string) {
  await browserExpect
    .poll(
      async () =>
        (await postFixture(base, "file-edit-captures", { agent })).running,
    )
    .toBe(false);
  return postFixture(base, "file-edit-captures", { agent });
}

async function filesContaining(
  root: string,
  needle: string,
): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if ((await readFile(path).catch(() => Buffer.alloc(0))).includes(needle))
      found.push(path);
  }
  return found;
}

async function edgesHit(target: Locator): Promise<boolean> {
  return target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return [
      [box.left + 8, box.top + 8],
      [box.right - 8, box.top + 8],
      [box.left + 8, box.bottom - 8],
      [box.right - 8, box.bottom - 8],
    ].every(([x, y]) =>
      element.contains(element.ownerDocument.elementFromPoint(x!, y!)),
    );
  });
}

async function pathEndsHit(target: Locator, oneLine = true): Promise<boolean> {
  return target.evaluate((element, oneLine) => {
    const bdi = element.querySelector("bdi")!;
    const walker = element.ownerDocument.createTreeWalker(bdi, 4);
    const texts: Text[] = [];
    while (walker.nextNode()) texts.push(walker.currentNode as Text);
    const first = texts.find((text) => text.data.length)!;
    const last = texts.findLast((text) => text.data.length)!;
    const boxes = [
      [first, 0],
      [last, last.data.length - 1],
    ].map(([text, index]) => {
      const range = element.ownerDocument.createRange();
      range.setStart(text as Text, index as number);
      range.setEnd(text as Text, (index as number) + 1);
      return range.getBoundingClientRect();
    });
    return (
      (!oneLine ||
        Math.abs(boxes[0]!.top - boxes[1]!.top) < boxes[0]!.height) &&
      boxes.every((box) =>
        element.contains(
          element.ownerDocument.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          ),
        ),
      )
    );
  }, oneLine);
}

async function assertSavedFileTabLayouts(
  browser: Browser,
  base: string,
  data: string,
) {
  const workdir = await mkdtemp(join(data, "data", "file-tab-layout-"));
  const agent = "file-tab-layout";
  const content = "export const value = 42;\n";
  const explorerFiles = ["first.txt", "second.txt"];
  for (const name of explorerFiles)
    await writeFile(join(workdir, name), content);
  await postFixture(base, "seed-file-edit", { agent, workdir });
  await postFixture(base, "publish-source-previews", { agent, text: content });
  const store = {
    artifactsDir: join(data, "data", "artifact_repos"),
    trashDir: join(data, "data", "trash"),
  };
  const artifact = await artifacts.create(store, {
    owner: agent,
    title: "Saved file tabs",
  });
  const repo = String(artifact.repo_path);
  const artifactFiles = ["notes-a.txt", "notes-b.txt"];
  const allFiles = [
    ...artifactFiles,
    ...Array.from({ length: 7 }, (_, i) => `part-${i}.txt`),
  ];
  await writeFile(
    join(repo, "index.md"),
    allFiles.map((name) => `[${name}](${name})`).join("\n\n"),
  );
  for (const name of allFiles) await writeFile(join(repo, name), content);
  await artifacts.publish(store, agent, String(artifact.id));

  for (const [source, pane, names] of [
    ["explorer", "explorer", explorerFiles],
    ["files", "files", ["configuration.ts", "configuration.txt"]],
    ["artifact", "report", artifactFiles],
  ] as const) {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 },
    });
    try {
      await page.goto(`${base}#agent=${agent}`);
      await waitForLayout(page);
      const dock = page.locator("#dock");
      const organizer = dock.locator(`.dv-tab[data-dock-panel="${pane}"]`);
      if (!(await organizer.count()))
        await page.locator(`.rail-btn[data-pane="${pane}"]`).click();
      if (source === "artifact") {
        const card = page.locator(
          `.artifact-list-item[data-artifact-id="${artifact.id}"]`,
        );
        const link = page.getByRole("link", { name: names[0], exact: true });
        await card.or(link).first().waitFor();
        if (await card.isVisible()) await card.click();
      }
      for (const name of names) {
        await organizer.click();
        if (source === "files") await openListedFile(page, name);
        else if (source === "artifact")
          await page.getByRole("link", { name, exact: true }).click();
        else await page.locator(`.explorer-row[data-path="${name}"]`).click();
        await dock.getByRole("tab", { name, exact: true }).waitFor();
      }
      await organizer.hover();
      await organizer.locator(".dv-default-tab-action").click();
      const saved = await page.waitForFunction(
        ({ agent, source }) => {
          const changes: Array<{ slot: string; raw: string; kept: string }> =
            [];
          for (const slot of Object.keys(localStorage)) {
            if (!slot.startsWith("recurse.conversationUiState.local.v1.slot."))
              continue;
            const record = JSON.parse(localStorage.getItem(slot)!);
            if (record.owner !== agent) continue;
            const layout =
              record.panes?.["window-layout"]?.value ||
              (record.key === "window-layout" ? record.value : null);
            const panels = Object.values(layout?.panels ?? {}) as Array<{
              id: string;
              params?: { file: { source: string; key: string } };
            }>;
            const tabs = panels.filter((p) => p.params?.file.source === source);
            if (panels.length !== 3 || tabs.length !== 2) continue;
            const file = tabs[0]!.params!.file;
            const parts = JSON.parse(file.key) as string[];
            if (source === "explorer") parts[1] += "\u001f";
            else if (source === "files") parts[1] += ".txt";
            else parts[2] = "A" + parts[2]!.slice(1);
            file.key = JSON.stringify(parts);
            changes.push({
              slot,
              raw: JSON.stringify(record),
              kept: tabs[1]!.id,
            });
          }
          return changes.length ? changes : null;
        },
        { agent, source },
      );
      const corrupted = await saved.jsonValue();
      if (!corrupted) throw Error("Saved layout with both file tabs not found");
      await page.reload();
      for (const name of names) {
        const tab = dock.getByRole("tab", { name, exact: true });
        await tab.click();
        const id = await tab.getAttribute("data-dock-panel");
        await browserExpect(
          dock.locator(`.file-tab[data-pane="${id}"]`),
        ).toContainText(content.trim());
      }
      await page.addInitScript((records) => {
        for (const { slot, raw } of records) localStorage.setItem(slot, raw);
      }, corrupted);
      await page.reload();
      await browserExpect
        .poll(
          () =>
            page.evaluate(
              (slots) =>
                slots.map((slot) => {
                  const record = JSON.parse(localStorage.getItem(slot)!);
                  const layout =
                    record?.panes?.["window-layout"]?.value ||
                    (record?.key === "window-layout" ? record.value : null);
                  return Object.keys(layout?.panels ?? {}).sort();
                }),
              corrupted.map(({ slot }) => slot),
            ),
          {
            message: `${source}: remove only the invalid tab from the saved layout`,
          },
        )
        .toEqual(corrupted.map(({ kept }) => ["chat", kept]));
      await browserExpect(dock.getByRole("tab")).toHaveCount(2);
      const kept = corrupted[0]!.kept;
      await dock.locator(`.dv-tab[data-dock-panel="${kept}"]`).click();
      await browserExpect(
        dock.locator(`.file-tab[data-pane="${kept}"]`),
      ).toContainText(content.trim());
      if (source === "artifact") {
        await page.goto(`${base}#agent=${agent}&artifact=${artifact.id}`);
        for (const name of allFiles.slice(0, 8)) {
          await organizer.click();
          await page.getByRole("link", { name, exact: true }).click();
          await dock.getByRole("tab", { name, exact: true }).waitFor();
        }
        await organizer.click();
        const chat = dock.getByRole("tab", { name: "Chat", exact: true });
        await chat.hover();
        await chat.locator(".dv-default-tab-action").click();
        await browserExpect(chat).toHaveCount(0);
        const ninth = page.getByRole("link", {
          name: allFiles[8],
          exact: true,
        });
        await ninth.evaluate((link) => {
          link.addEventListener(
            "click",
            (event) => (link.dataset.handled = String(event.defaultPrevented)),
            { once: true },
          );
        });
        await ninth.click();
        await browserExpect(
          page.getByText(
            "File not opened. Close a file tab or finish the current comments first.",
          ),
        ).toBeInViewport();
        await browserExpect(ninth).toHaveAttribute("data-handled", "true");
        expect(page.context().pages()).toHaveLength(1);
      }
    } finally {
      await page.close();
    }
  }
}

export const tests: BrowserTest[] = [
  codeEditing,
  async function test_file_tab_keys_restore_only_canonical_identities(
    browser,
    base,
    data,
  ) {
    await assertSavedFileTabLayouts(browser, base, data);
    const files = await postFixture(base, "seed-files-pane");
    const published = await postFixture(base, "seed-published-markdown");
    const artifact = await postFixture(base, "seed-artifact-app", {
      agent: files.demo,
    });
    const keys = {
      explorer: [artifact.cwd, "app.ts"],
      files: [files.demo, `upload:${files.text}`],
      artifact: [
        files.demo,
        artifact.id,
        artifact.version,
        "app.ts",
        files.demo,
      ],
    };
    const rejected: Array<[string, string]> = [];
    for (const [source, parts] of Object.entries(keys)) {
      const canonical = JSON.stringify(parts);
      for (const key of [
        canonical.slice(0, -1),
        JSON.stringify({ ...parts }),
        JSON.stringify(parts.slice(1)),
        JSON.stringify([...parts, parts[0]]),
        JSON.stringify([42, ...parts.slice(1)]),
        JSON.stringify(["", ...parts.slice(1)]),
        JSON.stringify([`${parts[0]}\u001f`, ...parts.slice(1)]),
        `${canonical} `,
      ])
        rejected.push([source, key]);
    }
    const rejectPart = (
      source: keyof typeof keys,
      index: number,
      value: string,
    ) => {
      const parts = [...keys[source]];
      parts[index] = value;
      rejected.push([source, JSON.stringify(parts)]);
    };
    rejectPart("explorer", 0, "relative");
    rejectPart("explorer", 0, "/" + "x".repeat(8192));
    for (const path of [
      "/app.ts",
      "dir//app.ts",
      "./app.ts",
      "../app.ts",
      "dir\\app.ts",
      "app\u001f.ts",
    ])
      rejectPart("explorer", 1, path);
    rejectPart("files", 0, "c".repeat(1025));
    const uploadId = String(files.text).split(".")[0]!;
    rejectPart("files", 1, `upload:${uploadId.slice(1)}.txt`);
    rejectPart("files", 1, `upload:${uploadId}.TXT`);
    const publishedKey = `published:${published.id}`;
    rejected.push([
      "files",
      JSON.stringify([published.demo, `${publishedKey}.txt`]),
    ]);
    rejectPart("artifact", 4, "o".repeat(2049));
    const versionTail = String(artifact.version).slice(1);
    rejectPart("artifact", 2, versionTail);
    rejectPart("artifact", 2, `A${versionTail}`);
    rejectPart("artifact", 3, "/app.ts");
    const valid = Object.entries(keys).map(([source, parts]) => [
      source,
      JSON.stringify(parts),
    ]);
    valid.push(["files", JSON.stringify([published.demo, publishedKey])]);
    const bundle = await Bun.build({
      entrypoints: [join(import.meta.dir, "file_tab_key_entry.ts")],
      target: "browser",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    if (!bundle.success) throw Error(bundle.logs.map(String).join("\n"));
    const body = await bundle.outputs[0]!.text();
    const page = await browser.newPage();
    try {
      await page.route("**/static/app.js?*", (route) =>
        route.fulfill({ contentType: "application/javascript", body }),
      );
      await page.goto(base);
      await page.locator('.rail-btn[data-pane="explorer"]').waitFor();
      const restored = await page.evaluate(
        async (candidates) => {
          const url = document.querySelector<HTMLScriptElement>(
            'script[type="module"][src]',
          )!.src;
          const { tabs } = (await import(
            url
          )) as typeof import("./file_tab_key_entry.js");
          return candidates.filter(([source, key]) =>
            tabs.restore(`file:${crypto.randomUUID()}`, {
              file: { source, key },
            }),
          );
        },
        [...valid, ...rejected],
      );
      expect(restored).toEqual(valid);
    } finally {
      await page.close();
    }
  },
  // Regression: #3571 phone Back and Close must not discard unsaved Explorer edits silently. (also #3804 the discard question is an app dialog that defaults to Keep editing; #4055 an app update must not reload them away.)
  async function test_explorer_confirms_before_discarding_file_edits(
    browser,
    base,
    data,
  ) {
    const workdir = await mkdtemp(join(data, "data", "explorer-discard-"));
    const file = "notes.txt";
    const original = "Original notes";
    const draft = "Unsaved notes";
    await writeFile(join(workdir, file), original);
    const fixture = await postFixture(base, "seed-file-edit", {
      agent: "explorer-discard",
      workdir,
    });
    const other = await postFixture(base, "seed-file-edit", {
      agent: "explorer-other",
      workdir,
    });
    const longFile = join(workdir, "long.txt");
    const whole = "First line\n" + "Middle line\n".repeat(1800) + "Last line";
    await writeFile(longFile, whole);
    const files = Array.from({ length: 6 }, (_, index) => `part-${index}.txt`);
    for (const name of files) await writeFile(join(workdir, name), original);
    const observed: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const path of ["phone Back", "phone close", "desktop close"]) {
      const mobile = path !== "desktop close";
      const context = await browser.newContext({
        viewport: { width: mobile ? 390 : 1280, height: 844 },
        isMobile: mobile,
        hasTouch: mobile,
      });
      try {
        const page = await context.newPage();
        const selector = '.pane-col[data-pane="explorer"]';
        const explorer = page.locator(selector);
        const viewer = mobile ? explorer : page.locator(".pane-col.file-tab");
        const editor = viewer.getByRole("textbox", { name: "File text" });
        const tap = async (control: Locator) => {
          await control.evaluate((element) =>
            element.scrollIntoView({ block: "nearest" }),
          );
          await browserExpect.poll(() => edgesHit(control)).toBe(true);
          await control.tap();
        };
        const open = async (text = original) => {
          if (mobile) {
            await tap(page.getByRole("button", { name: "More actions" }));
            await tap(page.getByRole("menuitem", { name: "Explorer" }));
            await waitForPaneTransition(page, selector);
            await page.waitForFunction("history.state?.phonePane");
          } else if (!(await explorer.isVisible())) {
            await page.locator('.rail-btn[data-pane="explorer"]').click();
          }
          const row = explorer.getByRole("button", { name: file, exact: true });
          if (mobile) await tap(row);
          else await row.click();
          await browserExpect(viewer.locator(".explorer-source")).toHaveText(
            text,
          );
        };
        const close = async () => {
          if (path === "phone Back") await page.goBack();
          else {
            const button = page.getByRole("button", {
              name: `Close ${mobile ? "Explorer" : file}`,
              exact: true,
            });
            if (mobile) await tap(button);
            else await button.click();
          }
        };
        const prompts: string[] = [];
        const answer = async (choice: "Keep editing" | "Discard") => {
          const dialog = page.getByRole("dialog", {
            name: `Discard your unsaved changes to ${file}?`,
          });
          await dialog.waitFor();
          await browserExpect(
            dialog.getByRole("button", { name: "Keep editing" }),
          ).toBeFocused();
          prompts.push(choice);
          const discard = dialog.getByRole("button", { name: "Discard" });
          await discard.focus();
          await page.keyboard.press("Enter");
          await browserExpect(discard).toBeVisible();
          await dialog.getByRole("button", { name: choice }).click();
          await dialog.waitFor({ state: "detached" });
        };
        await page.goto(`${base}#agent=${fixture.agent}`);
        await open();
        if (mobile) await editor.tap();
        await editor.fill(draft);
        const setFiles = async (on: boolean) => {
          const changed = page.evaluate(
            () =>
              new Promise<void>((resolve) => {
                window.addEventListener(
                  "recurse:plugins-changed",
                  () => resolve(),
                  { once: true },
                );
              }),
          );
          const result = await page.request.post(
            `${base}api/settings/plugins`,
            { data: { name: "files", on } },
          );
          expect(result.ok()).toBe(true);
          await changed;
        };
        if (path !== "phone Back") {
          if (mobile) {
            await reselect(page, other.agent);
            await viewer.waitFor({ state: "detached" });
            await setFiles(false);
            await reselect(page, fixture.agent);
            await open(draft);
          } else {
            const removing = Promise.withResolvers<Route>();
            await page.route(
              `${base}api/conversations/${fixture.agent}`,
              (route) =>
                route.request().method() === "DELETE"
                  ? removing.resolve(route)
                  : route.fallback(),
            );
            const row = page.locator(`.agent[data-id="${fixture.agent}"]`);
            await page.locator("#trash-btn").click();
            await page.locator("#trash-btn.armed").click();
            const request = await removing.promise;
            await row.waitFor({ state: "detached" });
            const tree = `${base}api/tree`;
            const rows = await (await page.request.get(tree)).json();
            rows.find(
              (item: { id: string }) => item.id === fixture.agent,
            ).status = "deleting";
            await page.route(tree, (route) => route.fulfill({ json: rows }));
            const deleting = page.waitForResponse(tree);
            await request.fulfill({ status: 202, json: {} });
            await page.locator('.agent[aria-current="page"]').waitFor();
            await deleting;
            await setFiles(false);
            await page.unroute(tree);
            await row.click();
            await open(draft);
          }
          await browserExpect(editor).toHaveText(draft);
          await page.route(
            `${base}api/version`,
            (route) =>
              route.fulfill({ status: 401, json: { detail: "Not signed in" } }),
            { times: 1 },
          );
          await page.evaluate("dispatchEvent(new Event('focus'))");
          await page
            .locator('[data-state="auth-expired"]')
            .waitFor({ state: "attached" });
          await browserExpect(editor).toHaveText(draft);
        }
        if (!mobile) {
          await page.route(`${base}api/version`, (route) =>
            route.fulfill({
              json: { version: "browser-e2e-next" },
              headers: { "Cache-Control": "no-store" },
            }),
          );
          await page.evaluate("dispatchEvent(new Event('focus'))");
          await page.waitForFunction(
            "document.querySelector('#update-status.on')?.textContent?.includes('save, send or clear unsent work first')",
          );
          await browserExpect(editor).toHaveText(draft);
        }
        await close();
        await answer("Keep editing");
        if (mobile) await page.waitForFunction("history.state?.phonePane");
        const afterCancel = await editor.textContent();
        await browserExpect(editor).toBeEditable();
        await close();
        await answer("Discard");
        await viewer.waitFor({ state: "detached" });
        if (path !== "phone Back") {
          await page.locator("#attach").waitFor({ state: "detached" });
          await setFiles(true);
          await page.locator("#attach").waitFor({ state: "attached" });
        }
        if (mobile)
          await page.waitForFunction(
            "history.state?.phoneScreen === 'conversation' && !history.state.phonePane",
          );
        await open();
        observed[path] = { prompts, afterCancel };
        expected[path] = {
          prompts: mobile
            ? ["Keep editing", "Discard"]
            : ["Keep editing", "Discard", "Discard"],
          afterCancel: draft,
        };
        if (!mobile) {
          await editor.fill(draft);
          const held = Promise.withResolvers<Route>();
          await page.route("**/tree/file?*", held.resolve, { times: 1 });
          const save = viewer.getByRole("button", {
            name: "Save",
            exact: true,
          });
          await save.click();
          const pending = await held.promise;
          expect(pending.request().method()).toBe("PUT");
          const editFiles = async (agent: string) => {
            for (const name of files) {
              await explorer
                .locator(`.explorer-row[data-path="${name}"]`)
                .click();
              await page.getByRole("tab", { name, exact: true }).waitFor();
              await editor.fill(`${agent} ${name}`);
            }
          };
          await editFiles(fixture.agent);
          await page.locator(`.agent[data-id="${other.agent}"]`).click();
          await page.locator('.rail-btn[data-pane="explorer"]').click();
          expect(
            await page.evaluate(
              () =>
                !window.dispatchEvent(
                  new Event("beforeunload", { cancelable: true }),
                ),
            ),
          ).toBe(true);
          await editFiles(other.agent);
          await setFiles(false);
          const target = join(workdir, file);
          await unlink(target);
          await mkdir(target);
          await page.locator(`.agent[data-id="${fixture.agent}"]`).click();
          await page.getByRole("tab", { name: file, exact: true }).click();
          await browserExpect(editor).toHaveText(draft);
          await viewer
            .getByRole("button", { name: "Cancel", exact: true })
            .click();
          await answer("Discard");
          await browserExpect(editor).toHaveText(original);
          await editor.fill("New edit");
          await rmdir(target);
          await writeFile(target, "Updated elsewhere");
          await save.click();
          await viewer
            .getByText("The file changed on disk since you opened it.")
            .waitFor();
          expect(await readFile(target, "utf8")).toBe("Updated elsewhere");
          await viewer.getByRole("button", { name: "Overwrite" }).click();
          await viewer.getByText("Saved.", { exact: true }).waitFor();
          await pending.continue();
          expect((await pending.request().response())?.status()).toBe(409);
          expect(await readFile(target, "utf8")).toBe("New edit");
          await writeFile(target, original);
          const parent = `${base}api/conversations/${other.agent}`;
          const move = await page.request.post(
            `${base}api/conversations/${fixture.agent}/reparent`,
            { data: { parent: other.agent } },
          );
          expect(move.ok()).toBe(true);
          const tree = `${base}api/tree`;
          const rows = await (await page.request.get(tree)).json();
          rows.find((item: { id: string }) => item.id === other.agent).status =
            "deleting";
          await page.route(tree, (route) => route.fulfill({ json: rows }));
          await page
            .locator(`.agent[data-id="${fixture.agent}"]`)
            .waitFor({ state: "detached" });
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                window.addEventListener(
                  "recurse:tree-authoritative",
                  () => resolve(),
                  { once: true },
                ),
              ),
          );
          await browserExpect(page.locator("#attach")).toBeAttached();
          expect((await page.request.delete(parent)).ok()).toBe(true);
          await page.unroute(tree);
          await page.locator("#attach").waitFor({ state: "detached" });
          await setFiles(true);
        } else if (path === "phone close") {
          await tap(viewer.getByRole("button", { name: "Back to files" }));
          await tap(
            explorer.getByRole("button", { name: "long.txt", exact: true }),
          );
          await browserExpect(editor).toBeEditable();
          await editor.press("Control+End");
          await page.keyboard.type(" inline");
          await page.setViewportSize({ width: 1920, height: 900 });
          await page
            .locator("#input:enabled")
            .fill(`Reply only Open ${longFile}`);
          await page.locator("#send").click();
          await page
            .locator(`.msg.assistant a[data-file-path="${longFile}"]`)
            .click();
          const tab = page.locator(".pane-col.file-tab");
          await tab
            .getByRole("textbox", { name: "File text" })
            .press("Control+End");
          await page.keyboard.type(" tab");
          await tab.getByRole("button", { name: "Save", exact: true }).click();
          await tab.getByText("Saved.", { exact: true }).waitFor();
          expect(await readFile(longFile, "utf8")).toBe(whole + " tab");
        }
      } finally {
        await context.close();
      }
    }
    expect(observed).toEqual(expected);
    expect(await readFile(join(workdir, file), "utf8")).toBe(original);
  },
  // Regression: #3391 read-only source viewers share safe syntax tokens without changing file text.
  async function test_source_file_viewers_highlight_without_interpreting_html(
    browser,
    base,
    data,
  ) {
    const workdir = await mkdtemp(join(data, "data", "source-preview-"));
    const source = `import { readFile } from "node:fs/promises";

export async function loadConfiguration(path: string): Promise<string> {
  const text = await readFile(path, "utf8");
  const html = '<img src=x onerror="globalThis.sourcePreviewRan = true">';
  return text || html;
}
`;
    await writeFile(join(workdir, "configuration.ts"), source);
    const shots = join(
      process.env.RECURSE_AGENT_TMPDIR || tmpdir(),
      "shots",
      "source-preview",
    );
    await mkdir(shots, { recursive: true });
    for (const width of [412, 1280]) {
      const fixture = await postFixture(base, "seed-file-edit", {
        agent: `source-preview-${width}`,
        workdir,
      });
      const context = await browser.newContext({
        viewport: { width, height: 915 },
        isMobile: width === 412,
        hasTouch: width === 412,
      });
      let releaseSyntax!: () => void;
      const syntaxGate = new Promise<void>((resolve) => {
        releaseSyntax = resolve;
      });
      try {
        const page = await context.newPage();
        await page.route(
          "**/static/document-preview.worker.js",
          async (route) => {
            await syntaxGate;
            await route.continue();
          },
        );
        await page.goto(`${base}#agent=${fixture.agent}`, {
          waitUntil: "domcontentloaded",
        });
        await page
          .locator("#input:enabled")
          .fill(`Reply only Open ${join(workdir, "configuration.ts")}`);
        await page.locator("#send").click();
        await page.locator(".msg.assistant a[data-file-path]").last().click();
        const code = page.locator(".explorer-source");
        await code.waitFor();
        await browserExpect(
          page
            .locator(".explorer-filebar")
            .getByRole("button", { name: "Edit", exact: true }),
        ).toHaveCount(0);
        await browserExpect(code).toBeEditable();
        await browserExpect(code.locator(".cm-line")).toHaveText(
          source.split("\n"),
        );
        await browserExpect(code).toHaveAttribute(
          "data-source-syntax",
          "loading",
        );
        await code
          .locator(".cm-line")
          .filter({ hasText: "return text" })
          .evaluate((element) => {
            const selection = element.ownerDocument.getSelection()!;
            const range = element.ownerDocument.createRange();
            const start = element.textContent!.indexOf("return");
            range.setStart(element.firstChild!, start);
            range.setEnd(element.firstChild!, start + "return".length);
            selection.removeAllRanges();
            selection.addRange(range);
          });
        releaseSyntax();
        await browserExpect(code).toHaveAttribute(
          "data-source-syntax",
          "plain",
        );
        expect(
          await code.evaluate((element) =>
            element.ownerDocument.getSelection()!.toString(),
          ),
        ).toBe("return");
        await code.evaluate((element) =>
          element.ownerDocument.getSelection()!.removeAllRanges(),
        );
        const initialComment = page.locator(
          ".report-comment-popover:not([hidden])",
        );
        await initialComment
          .locator("textarea")
          .fill("Keep this source text literal.");
        await initialComment
          .getByRole("button", { name: "Comment", exact: true })
          .click();
        const initialCard = page.locator(".report-comment");
        await initialCard.waitFor();
        await browserExpect(initialCard.locator("blockquote")).toHaveText(
          "return",
        );
        await browserExpect(initialCard.locator("textarea")).toHaveValue(
          "Keep this source text literal.",
        );
        await page.locator(".report-sendbar-clear:visible").click();
        await code.locator(".hljs-keyword").first().waitFor();
        await page.screenshot({ path: join(shots, `after-${width}.png`) });
        expect(await code.locator("img").count()).toBe(0);
        expect(
          await page.evaluate(() => (globalThis as any).sourcePreviewRan),
        ).toBeUndefined();
        await browserExpect(code.locator(".cm-line")).toHaveText(
          source.split("\n"),
        );
        if (width === 412) {
          await page.goBack();
          await page.locator("#pane-fab").click();
          await page.locator('.pane-menu-item[data-pane="explorer"]').click();
        } else await page.locator('.rail-btn[data-pane="explorer"]').click();
        await page
          .locator('.explorer-row[data-path="configuration.ts"]')
          .click();
        await page.locator(".explorer-source .hljs-keyword").first().waitFor();
        await dispatchArtifactSelection(
          page,
          width === 412 ? "touch" : "mouse",
          "return text || html;",
          page.locator(".explorer-source"),
        );
        const popover = page.locator(".report-comment-popover:not([hidden])");
        await popover.locator("textarea").fill("Explain the return value.");
        await popover
          .getByRole("button", { name: "Comment", exact: true })
          .click();
        expect(
          (
            await page
              .locator(".explorer-source mark.report-cmark")
              .allTextContents()
          ).join(""),
        ).toBe("return text || html;");
        await browserExpect(code.locator(".cm-line")).toHaveText(
          source.split("\n"),
        );
        await page.locator(".report-sendbar-send:visible").click();
        await browserExpect(
          page.locator(".explorer-source mark.report-cmark"),
        ).toHaveCount(0);
        await completed(base, fixture.agent);
        await page.goto(`${base}#agent=${fixture.agent}`, {
          waitUntil: "domcontentloaded",
        });
        await postFixture(base, "publish-source-previews", {
          agent: fixture.agent,
          text: source,
        });
        await page
          .getByRole("button", {
            name: "Open configuration.ts in Files",
            exact: true,
          })
          .click();
        const published = filesSurface(page).locator(".files-source");
        await published.locator(".hljs-keyword").first().waitFor();
        await browserExpect(published).toHaveText(source);
        expect(await published.locator("img").count()).toBe(0);
        for (const name of ["configuration.txt", "large.ts"]) {
          await showFilesList(page);
          await openListedFile(page, name);
          const plain = filesSurface(page).locator(
            '.files-source[data-source-syntax="plain"]',
          );
          await plain.waitFor();
          await browserExpect(plain).toHaveText(
            name === "large.ts"
              ? "export const value = 1;\n".repeat(2001)
              : source,
          );
          expect(await plain.locator(".source-token, img").count()).toBe(0);
        }
        const store = {
          artifactsDir: join(data, "data", "artifact_repos"),
          trashDir: join(data, "data", "trash"),
        };
        const artifact = await artifacts.create(store, {
          owner: fixture.agent,
          title: "Source files",
        });
        await writeFile(
          join(String(artifact.repo_path), "index.md"),
          "[Source](configuration.ts)\n\n[XML](configuration.xml)\n",
        );
        await writeFile(
          join(String(artifact.repo_path), "configuration.ts"),
          source,
        );
        await writeFile(
          join(String(artifact.repo_path), "configuration.xml"),
          '<item attr="value">literal text</item>\n',
        );
        await artifacts.publish(store, fixture.agent, String(artifact.id));
        await page.goto(
          `${base}#agent=${fixture.agent}&artifact=${artifact.id}`,
        );
        await page.getByRole("link", { name: "Source", exact: true }).click();
        const sibling = page.locator(".file-tab:visible .report-doc pre");
        await sibling.locator(".hljs-keyword").first().waitFor();
        await browserExpect(sibling).toHaveText(source);
        expect(await sibling.locator("img").count()).toBe(0);
        if (width === 412) await page.goBack();
        else await page.locator('.dv-tab[data-dock-panel="report"]').click();
        await page.getByRole("link", { name: "XML", exact: true }).click();
        const xml = page.locator(".file-tab:visible .report-doc pre");
        await xml.locator(".hljs-tag .hljs-string").first().waitFor();
        await xml.locator(".hljs-tag .hljs-attr").first().waitFor();
        await browserExpect(xml).toHaveText(
          '<item attr="value">literal text</item>\n',
        );
        expect(await xml.locator("item").count()).toBe(0);
      } finally {
        releaseSyntax();
        await context.close();
      }
    }
  },
  // Feature: #3384 reply file paths open an editor; saves stay unseen.
  async function test_reply_file_paths_open_an_editor_that_saves_to_disk(
    browser,
    base,
    data,
    serverPid,
  ) {
    const temporary = await mkdtemp(join(data, "data", "browser-file-edit-"));
    const shots = join(
      process.env.RECURSE_AGENT_TMPDIR || tmpdir(),
      "shots",
      "file-edit",
    );
    await mkdir(shots, { recursive: true });
    for (const width of [1280, 412]) {
      const workdir = join(temporary, `project-${width}`);
      const secrets = join(temporary, `secrets-${width}`);
      await mkdir(workdir, { recursive: true });
      await mkdir(secrets);
      await writeFile(join(workdir, "config.txt"), "mode = draft\n");
      const target = join(secrets, ".env");
      const secret = `sk-browser-secret-${width}-${crypto.randomUUID()}`;
      const marker = `file-edit-sent-marker-${crypto.randomUUID()}`;
      const fixture = await postFixture(base, "seed-file-edit", {
        agent: `file-edit-${width}`,
        workdir,
      });
      const context = await browser.newContext({
        viewport: { width, height: 915 },
        isMobile: width === 412,
        hasTouch: width === 412,
      });
      const page = await context.newPage();
      const browserRequests: Array<Promise<string>> = [];
      const captureRequest = (request: Request) => {
        const url = new URL(request.url());
        if (
          request.method() === "PUT" &&
          url.pathname === `/api/conversations/${fixture.agent}/tree/file` &&
          url.searchParams.get("path") === target
        )
          return;
        browserRequests.push(
          request.allHeaders().then((headers) =>
            JSON.stringify({
              method: request.method(),
              url: request.url(),
              headers,
              body: request.postData(),
            }),
          ),
        );
      };
      page.on("request", captureRequest);
      try {
        await page.goto(`${base}#agent=${fixture.agent}`, {
          waitUntil: "domcontentloaded",
        });
        const input = page.locator("#input:enabled");
        await input.fill(
          `Reply only Please paste the API key into ${target} and check config.txt then tell me. ${marker}`,
        );
        await page.locator("#send").click();
        const reply = page.locator(".msg.assistant .content").last();
        const link = reply.locator(`a[data-file-path="${target}"]`);
        await link.waitFor();
        await browserExpect(reply).toContainText(marker);
        await completed(base, fixture.agent);
        expect(
          await reply.locator('a[data-file-path="config.txt"]').count(),
        ).toBe(0);
        await page.screenshot({ path: join(shots, `${width}-reply.png`) });
        if (width === 1280) {
          const start = Promise.withResolvers<Route>();
          await page.route("**/static/plugins/files/*/web.js", start.resolve, {
            times: 1,
          });
          await page.reload({ waitUntil: "domcontentloaded" });
          const plugin = await start.promise;
          await link.click();
          await plugin.continue();
        } else await link.click();
        const view = page.locator(".pane-col.file-tab .explorer").last();
        await view.getByText("This file doesn’t exist yet.").waitFor();
        await page.screenshot({ path: join(shots, `${width}-missing.png`) });
        await view.getByRole("button", { name: "Create file" }).click();
        const editor = view.getByRole("textbox", { name: "File text" });
        await editor.fill(`API_KEY=${secret}\n`);
        const save = view.getByRole("button", { name: "Save", exact: true });
        await page.screenshot({ path: join(shots, `${width}-editing.png`) });
        if (width === 412) expect(await edgesHit(save)).toBe(true);
        await save.click();
        await view.getByText("Saved.").waitFor();
        expect(await readFile(target, "utf8")).toBe(`API_KEY=${secret}\n`);
        expect((await stat(target)).mode & 0o777).toBe(0o600);
        await view.locator(".explorer-source", { hasText: secret }).waitFor();
        await editor.fill(`API_KEY=${secret}-rotated\n`);
        await writeFile(target, "CHANGED_ELSEWHERE=1\n");
        await save.click();
        await view
          .getByText("The file changed on disk since you opened it.")
          .waitFor();
        await page.screenshot({ path: join(shots, `${width}-conflict.png`) });
        await view.getByRole("button", { name: "Overwrite" }).click();
        await view.getByText("Saved.").waitFor();
        expect(await readFile(target, "utf8")).toBe(
          `API_KEY=${secret}-rotated\n`,
        );
        if (width === 1280) await page.keyboard.press("i");
        else await page.goBack();
        await input.fill("Reply only Thanks, the key is in place.");
        await page.locator("#send").click();
        await page
          .locator(".msg.assistant .content", { hasText: "key is in place" })
          .waitFor();
        expect(
          await page.getByText(`I edited ${target}`, { exact: true }).count(),
        ).toBe(2);
        const observed = await completed(base, fixture.agent);
        expect(observed.providerRequests.length).toBeGreaterThan(0);
        for (const request of observed.providerRequests) {
          expect(request).toContain(marker);
          expect(request).not.toContain(secret);
        }
        expect(observed.capture).toContain(marker);
        expect(observed.capture).not.toContain(secret);
        const network = (await Promise.all(browserRequests)).join("\n");
        expect(network).toContain(marker);
        expect(network).not.toContain(secret);
        const log = await drainedServerLog(base, serverPid);
        expect(log).toContain("browser-log-barrier-");
        expect(log).not.toContain(secret);
        expect(await filesContaining(data, secret)).toEqual([target]);
      } finally {
        page.off("request", captureRequest);
        await Promise.all(browserRequests);
        await context.close();
      }
    }
    console.log(`File editor screenshots: ${shots}`);
  },
  async function test_a_live_publication_shows_current_contents_until_removed(
    browser,
    base,
    data,
  ) {
    const workdir = await mkdtemp(join(data, "data", "live-publication-"));
    const notes = join(workdir, "notes.txt");
    await writeFile(notes, "First draft of the notes.\n");
    const fixture = await postFixture(base, "seed-file-edit", {
      agent: "live-publication",
      workdir,
    });
    await postFixture(base, "publish-live-path", {
      agent: fixture.agent,
      path: notes,
    });
    const steps = [
      [1280, "First draft of the notes."],
      [390, "Second draft of the notes."],
      [1280, "No file at this path."],
    ] as const;
    for (const [width, text] of steps) {
      if (text.startsWith("Second"))
        await writeFile(notes, "Second draft of the notes.\n");
      if (text.startsWith("No file")) await rm(workdir, { recursive: true });
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      try {
        await page.goto(`${base}#agent=${fixture.agent}`, {
          waitUntil: "domcontentloaded",
        });
        const chip = page
          .locator("#messages")
          .getByRole("link", { name: "Open notes.txt", exact: true });
        expect(await chip.getAttribute("data-file-path")).toBe(notes);
        await chip.click();
        await page
          .locator('.pane-col.file-tab .explorer[aria-label$="notes.txt"]')
          .last()
          .getByText(text)
          .waitFor();
      } finally {
        await page.close();
      }
    }
  },

  // Regression: #4164 opening a local reply image lost its path and discarded the drawn comment.
  async function test_reply_file_paths_preview_images_and_pdfs(
    browser,
    base,
    data,
  ) {
    const temporary = await mkdtemp(join(data, "data", "browser-binary-"));
    const shots = join(
      process.env.RECURSE_AGENT_TMPDIR || tmpdir(),
      "shots",
      "explorer-binary",
    );
    await mkdir(shots, { recursive: true });
    for (const width of [1280, 390]) {
      const workdir = join(temporary, `project-${width}`);
      await mkdir(workdir, { recursive: true });
      const image = join(workdir, "plot.png");
      const pdf = join(workdir, "report.pdf");
      await writeFile(image, navigationPng([40, 120, 200], 3));
      const chart = join(workdir, "chart.png");
      await writeFile(chart, navigationPng([200, 120, 40], 2));
      await writeFile(pdf, rectanglePdf(2));
      const clip = join(workdir, "clip.webm");
      await writeFile(clip, GREEN_WEBM);
      const gone = join(temporary, `removed-${width}`, "result.png");
      const fixture = await postFixture(base, "seed-file-edit", {
        agent: `binary-preview-${width}`,
        workdir,
      });
      const context = await browser.newContext({
        viewport: { width, height: 844 },
      });
      const page = await context.newPage();
      try {
        await page.goto(`${base}#agent=${fixture.agent}`, {
          waitUntil: "domcontentloaded",
        });
        await page
          .locator("#input:enabled")
          .fill(
            `Reply only See ${image}, ${pdf}, ${clip} and ${gone} ![Plot](${image})`,
          );
        await page.locator("#send").click();
        const reply = page
          .locator(".msg.assistant .content", { hasText: "report.pdf" })
          .first();
        await reply.locator(`a[data-file-path="${pdf}"]`).waitFor();
        await completed(base, fixture.agent);
        for (const published of [chart, image]) {
          await postFixture(base, "publish-live-path", {
            agent: fixture.agent,
            path: published,
          });
          await completed(base, fixture.agent);
        }
        const viewer = page.locator(".image-view");
        const shown = viewer.locator("img.files-image");
        const attachment = page
          .locator("#messages")
          .getByRole("button", { name: "Open plot.png", exact: true });
        for (const open of [
          attachment,
          reply.locator(`a[data-file-path="${image}"]`),
        ]) {
          await open.click();
          await browserExpect(shown).toHaveAttribute("alt", "plot.png");
          await browserExpect
            .poll(() =>
              shown.evaluate((node: HTMLImageElement) => node.naturalWidth),
            )
            .toBe(800);
          await browserExpect(viewer.locator(".files-position")).toHaveText(
            "2 of 2",
          );
          await page.screenshot({ path: join(shots, `${width}-image.png`) });
          await viewer.getByRole("button", { name: "Previous image" }).click();
          await browserExpect(shown).toHaveAttribute("alt", "chart.png");
          await closeImageTab(page);
          await browserExpect(open).toBeVisible();
          expect(
            await page.locator(".pane-col.file-tab .explorer").count(),
          ).toBe(0);
        }
        await completed(base, fixture.agent);
        await (
          width === 390 ? reply.locator('img[alt="Plot"]') : attachment
        ).click();
        const frame = (await viewer
          .locator(".report-box-frame")
          .boundingBox())!;
        await page.keyboard.down("Control");
        await page.mouse.move(
          frame.x + frame.width * 0.2,
          frame.y + frame.height * 0.2,
        );
        await page.mouse.down();
        await page.mouse.move(
          frame.x + frame.width * 0.6,
          frame.y + frame.height * 0.6,
          { steps: 8 },
        );
        await page.mouse.up();
        await page.keyboard.up("Control");
        const note = page.locator(".report-comment-popover textarea");
        await browserExpect(note).toBeVisible();
        await note.fill("Explain this area");
        await note.press("Control+Enter");
        await page.screenshot({
          path: join(shots, `${width}-image-comment.png`),
        });
        const delivered = page.waitForRequest((request) =>
          request.url().endsWith(`/api/conversations/${fixture.agent}/deliver`),
        );
        await viewer
          .getByRole("button", { name: "Submit comments", exact: true })
          .click();
        const content = (await delivered).postDataJSON().content;
        expect(content).toStartWith(
          `Comments on file "plot.png" (path: ${image}):`,
        );
        expect(content).toContain("Explain this area");
        await viewer.waitFor({ state: "detached" });
        await completed(base, fixture.agent);
        const pdfLink = reply.locator(`a[data-file-path="${pdf}"]`);
        if (!(await pdfLink.isVisible())) await page.goBack();
        await pdfLink.click();
        const pages = page.locator(
          '.pane-col.file-tab .explorer[aria-label$="report.pdf"] .explorer-binary canvas.files-pdf-page',
        );
        await browserExpect(pages).toHaveCount(2);
        await page.screenshot({ path: join(shots, `${width}-pdf.png`) });
        if (width === 390) await page.goBack();
        else await page.getByRole("tab", { name: "Chat", exact: true }).click();
        await reply.locator(`a[data-file-path="${clip}"]`).click();
        const video = page.locator(
          '.pane-col.file-tab .explorer[aria-label$="clip.webm"] .explorer-binary video.files-media',
        );
        await browserExpect
          .poll(() =>
            video.evaluate((node: HTMLVideoElement) => node.videoWidth),
          )
          .toBe(16);
        await page.screenshot({ path: join(shots, `${width}-video.png`) });
        if (width === 390) await page.goBack();
        else await page.getByRole("tab", { name: "Chat", exact: true }).click();
        await reply.locator(`a[data-file-path="${gone}"]`).click();
        await page
          .locator('.pane-col.file-tab .explorer[aria-label$="result.png"]')
          .getByText("No file at this path.")
          .waitFor();
        expect(await viewer.count()).toBe(0);
        await page.screenshot({ path: join(shots, `${width}-gone.png`) });
      } finally {
        await context.close();
      }
    }
    console.log(`Binary preview screenshots: ${shots}`);
  },
  // Regression: #3384 canonical destinations and prompt warnings precede edits; changed symlinks cannot redirect saves.
  async function test_file_editor_canonical_aliases_and_changed_links(
    browser,
    base,
    data,
  ) {
    const root = await mkdtemp(join(data, "data", "canonical-file-edit-"));
    const workdir = join(root, "project");
    const other = join(root, "other");
    await mkdir(workdir);
    await mkdir(other);
    const canonical = join(workdir, "innocent.txt");
    const instructions = join(workdir, "AGENTS.md");
    const bidiPath = join(workdir, "innocent\u202etxt");
    await writeFile(canonical, "innocent original\n");
    await writeFile(bidiPath, "unambiguous text\n");
    await writeFile(join(other, "innocent.txt"), "other original\n");
    await writeFile(instructions, "Use the project conventions.\n");
    const fileAlias = join(root, "innocent-alias.txt");
    const directoryAlias = join(root, "folder-alias");
    await symlink(canonical, fileAlias);
    await symlink(workdir, directoryAlias);
    const directoryFile = join(directoryAlias, "innocent.txt");
    const shots = join(
      process.env.RECURSE_AGENT_TMPDIR || tmpdir(),
      "shots",
      "file-edit",
    );
    await mkdir(shots, { recursive: true });
    for (const width of [1280, 412]) {
      const fixture = await postFixture(base, "seed-file-edit", {
        agent: `canonical-file-edit-${width}`,
        workdir,
      });
      const context = await browser.newContext({
        viewport: { width, height: 915 },
        isMobile: width === 412,
        hasTouch: width === 412,
      });
      try {
        const page = await context.newPage();
        await page.goto(`${base}#agent=${fixture.agent}`);
        await page
          .locator("#input:enabled")
          .fill(
            `Reply only Open ${canonical} and ${fileAlias} and ${directoryFile} and ${instructions} and ${bidiPath}`,
          );
        await page.locator("#send").click();
        const reply = page.locator(".msg.assistant .content").last();
        await reply.locator(`a[data-file-path="${instructions}"]`).waitFor();
        await completed(base, fixture.agent);
        for (const requested of [canonical, fileAlias, directoryFile]) {
          await reply.locator(`a[data-file-path="${requested}"]`).click();
          const view = page.locator(".explorer:visible").last();
          const header = view.locator(".explorer-filename");
          await browserExpect(header).toHaveAttribute("title", canonical);
          await view.getByRole("textbox", { name: "File text" }).waitFor();
          await browserExpect(header).toHaveText(
            requested === canonical ? canonical : `Saves to ${canonical}`,
          );
          await browserExpect(header).toHaveAttribute("title", canonical);
          if (requested === canonical) await header.click();
          await browserExpect
            .poll(() => pathEndsHit(header, requested !== canonical))
            .toBe(true);
          await page.screenshot({
            path: join(
              shots,
              `${width}-${requested === canonical ? "canonical" : requested === fileAlias ? "file-alias" : "directory-alias"}.png`,
            ),
          });
          if (requested === directoryFile) {
            await view
              .getByRole("textbox", { name: "File text" })
              .fill("must not be redirected\n");
            await unlink(directoryAlias);
            await symlink(other, directoryAlias);
            try {
              const saved = page.waitForResponse(
                (response) =>
                  response.request().method() === "PUT" &&
                  new URL(response.url()).pathname.endsWith("/tree/file"),
              );
              await view
                .getByRole("button", { name: "Save", exact: true })
                .click();
              const response = await saved;
              expect(
                new URL(response.url()).searchParams.get("canonicalPath"),
              ).toBe(canonical);
              expect(response.status()).toBe(409);
              await browserExpect(view.getByRole("alert")).toContainText(
                /changed|reopen/i,
              );
              await browserExpect(
                view.getByRole("button", { name: "Overwrite", exact: true }),
              ).toHaveCount(0);
              expect(await readFile(canonical, "utf8")).toBe(
                "innocent original\n",
              );
              expect(await readFile(join(other, "innocent.txt"), "utf8")).toBe(
                "other original\n",
              );
              await page.screenshot({
                path: join(shots, `${width}-changed-link.png`),
              });
            } finally {
              await unlink(directoryAlias);
              await symlink(workdir, directoryAlias);
            }
          }
          if (requested === directoryFile) {
            await view
              .getByRole("button", { name: "Cancel", exact: true })
              .click();
            await page
              .getByRole("dialog")
              .getByRole("button", { name: "Discard", exact: true })
              .click();
          }
          await browserExpect(
            view.getByRole("textbox", { name: "File text" }),
          ).toHaveText("innocent original");
          if (width === 1280) await page.keyboard.press("i");
          else await page.goBack();
        }
        await browserExpect(reply).toContainText(bidiPath);
        await browserExpect(
          reply.locator(`a[data-file-path="${bidiPath}"]`),
        ).toHaveCount(0);
      } finally {
        await context.close();
      }
    }
    console.log(`Canonical file editor screenshots: ${shots}`);
  },
  // Regression: #3384 canonical destinations visibly escape control and invisible characters without changing the real path.
  async function test_canonical_path_controls_are_visibly_escaped(
    browser,
    base,
    data,
  ) {
    const workdir = await mkdtemp(join(data, "data", "escaped-path-edit-"));
    const target = join(workdir, "innocent\u202Ename\n\u2028\u034F.env");
    const alias = join(workdir, "innocent-alias.txt");
    const shown = target
      .replace("\u202E", "\\u202E")
      .replace("\n", "\\u000A")
      .replace("\u2028", "\\u2028")
      .replace("\u034F", "\\u034F");
    await symlink(target, alias);
    for (const width of [1280, 412]) {
      await writeFile(target, "safe original\n");
      const fixture = await postFixture(base, "seed-file-edit", {
        agent: `escaped-path-edit-${width}`,
        workdir,
      });
      const context = await browser.newContext({
        viewport: { width, height: 915 },
        isMobile: width === 412,
        hasTouch: width === 412,
      });
      try {
        const page = await context.newPage();
        await page.goto(`${base}#agent=${fixture.agent}`);
        await page.locator("#input:enabled").fill(`Reply only Open ${alias}`);
        await page.locator("#send").click();
        await completed(base, fixture.agent);
        await page
          .locator(`.msg.assistant a[data-file-path="${alias}"]`)
          .click();
        const view = page.locator(".explorer:visible").last();
        const header = view.locator(".explorer-filename");

        await browserExpect(header).toHaveText(`Saves to ${shown}`);
        await browserExpect(header).toHaveAttribute("title", shown);
        await browserExpect(header).toHaveAccessibleName(`Saves to ${shown}`);
        await browserExpect.poll(() => pathEndsHit(header)).toBe(true);
        await header.click();
        await browserExpect(header).toHaveAttribute("aria-expanded", "true");
        await browserExpect.poll(() => pathEndsHit(header, false)).toBe(true);
        const editor = view.getByRole("textbox", { name: "File text" });
        await editor.press("Control+a");
        await page.keyboard.insertText("safe changed\n");
        await view.getByRole("button", { name: "Save", exact: true }).click();
        await view.getByText("Saved.", { exact: true }).waitFor();
        expect(await readFile(target, "utf8")).toBe("safe changed\n");
      } finally {
        await context.close();
      }
    }
  },
];
