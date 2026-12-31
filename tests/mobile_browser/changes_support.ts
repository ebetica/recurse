import type { Page } from "playwright";
import { rootAgentId } from "./harness";
import { gotoRoot } from "./app_page";
import { openPhonePane } from "./pane_layout";

interface ChangedFile {
  path: string;
  patch: string;
  oldContent?: string;
  newContent?: string;
}

export function replacedFile(path: string, lines: string[]): ChangedFile {
  const old = lines.map((line) => `Old ${line}`);
  return {
    path,
    patch: [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -1,${lines.length} +1,${lines.length} @@`,
      ...old.map((line) => `-${line}`),
      ...lines.map((line) => `+${line}`),
      "",
    ].join("\n"),
    oldContent: `${old.join("\n")}\n`,
    newContent: `${lines.join("\n")}\n`,
  };
}

export async function routeChanges(
  page: Page,
  changed: () => ChangedFile | null,
  contents: Promise<void> = Promise.resolve(),
): Promise<void> {
  await page.route(
    `**/api/conversations/${rootAgentId()}/diff**`,
    async (route) => {
      const url = new URL(route.request().url());
      const file = changed();
      if (url.pathname.endsWith("/files")) {
        if (url.searchParams.has("contents")) await contents;
        return route.fulfill({
          json: {
            available: true,
            truncated: false,
            contentsTruncated: false,
            contentsBinary: false,
            ...file,
          },
        });
      }
      const count = (sign: string) =>
        file!.patch.split("\n").filter((line) => line.startsWith(sign)).length -
        1;
      return route.fulfill({
        json: {
          available: true,
          base: "HEAD",
          version: file?.patch ?? "no changes",
          files: file
            ? [
                {
                  path: file.path,
                  additions: count("+"),
                  deletions: count("-"),
                  status: "modified",
                },
              ]
            : [],
          untracked: [],
        },
      });
    },
  );
}

export async function openChanges(page: Page, base: string) {
  await gotoRoot(page, base);
  if (page.viewportSize()!.width < 700) await openPhonePane(page, "Changes");
  else await page.locator('.rail-btn[data-pane="diff"]').click();
  return page.locator('.pane-col[data-pane="diff"]');
}
