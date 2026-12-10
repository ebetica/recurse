import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkFiles } from "../checks/agent_link_read_check.ts";
import { repoFiles } from "../checks/repo_files.ts";

const fixture = (name: string, file: string) => ({
  file,
  text: readFileSync(
    new URL(`./fixtures/agent-link-read/${name}.txt`, import.meta.url),
    "utf8",
  ),
});

test("flags the pre-#3970 boot reads of location.hash and nothing else", () => {
  expect(
    checkFiles([
      fixture("poll", "web/polling/poll.ts"),
      fixture("composer", "web/composer.ts"),
      fixture("other-links", "web/artifacts/pane.ts"),
      fixture("poll", "web/agent-history.ts"),
      fixture("poll", "web/deep-link.ts"),
    ]).map((error) => error.split(": ")[0]),
  ).toEqual([
    "web/polling/poll.ts:5",
    "web/polling/poll.ts:11",
    "web/polling/poll.ts:18",
    "web/composer.ts:3",
  ]);
  expect(
    checkFiles(
      repoFiles("web")
        .filter((file) => file.endsWith(".ts"))
        .map((file) => ({ file, text: readFileSync(file, "utf8") })),
    ),
  ).toEqual([]);
});
