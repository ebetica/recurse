import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTests, deletedRegressions } from "../checks/test_check";
import { checkComments } from "../checks/comment_check";
import { captureFixture } from "./fixture_subprocess";

const fixture = (name: string) =>
  readFileSync(
    new URL(`./fixtures/test-check/${name}.txt`, import.meta.url),
    "utf8",
  );

// Regression: #3885 a self-restoring commit wrapper was consumed by an unrelated earlier commit.
test("a replaced method that restores itself on its first call is flagged", () => {
  expect(
    checkTests("tests/backend/example.test.ts", fixture("one-shot")).map(
      (v) => `${v.line}:${v.rule}`,
    ),
  ).toEqual(["2:T6", "7:T6"]);
});

// Regression: #3968 the share-link test re-read a transient status it had just waited for.
test("an assertion that re-reads the state a wait just proved is flagged", () => {
  expect(
    checkTests(
      "tests/mobile_browser/example.ts",
      fixture("reread-after-wait"),
    ).map((v) => `${v.line}:${v.rule} ${v.reason}`),
  ).toEqual([
    "5:T6 positive visibility snapshot; wait with locator.waitFor() or browserExpect(locator).toBeVisible()",
    "5:T6 re-reads a state it just waited for",
    "7:T6 re-reads a state it just waited for",
    "9:T6 re-reads a state it just waited for",
    "11:T6 re-reads a state it just waited for",
    "31:T6 re-reads a state it just waited for",
  ]);
});

test("AST rules fire and their allowed counter-examples pass", () => {
  expect(
    checkTests("tests/mobile_browser/example.ts", fixture("rules")).map(
      (v) => `${v.line}:${v.rule}`,
    ),
  ).toEqual([
    "3:T1",
    "4:T1",
    "5:T2",
    "6:T2",
    "7:T2",
    "8:T3",
    "9:T3",
    "10:T3",
    "11:T4",
    "12:T6",
    "13:T6",
    "14:T6",
    "15:T6",
    "18:T8",
  ]);
  expect(
    checkTests("tests/live/example.ts", fixture("rules")).filter(
      (v) => v.rule === "T7",
    ),
  ).toMatchObject([{ line: 17 }]);
  expect(
    checkTests("tests/mobile_browser/example.ts", fixture("allowed")),
  ).toEqual([]);
  expect(
    checkTests("tests/backend/example.test.ts", fixture("rules"))
      .filter((v) => v.rule === "T10")
      .map((v) => v.line),
  ).toEqual([19, 20, 21]);
  expect(
    checkTests("tests/backend/example.test.ts", fixture("allowed")),
  ).toEqual([]);
  expect(
    checkTests("tests/backend/parser.test.ts", 'const model = "gpt-current";'),
  ).toEqual([]);
});

test("T9 scans current pure tests and preserves real-path tests", () => {
  const scan = (file: string) => {
    const recording = JSON.parse(
      readFileSync(
        new URL(
          "./fixtures/test_check/recorded-t9-cases.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const text: string =
      recording.sources[file] ??
      readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
    return {
      text,
      hits: checkTests(file, text).filter((v) => v.rule === "T9"),
    };
  };
  const pure = scan("tests/web/active-agents.test.ts");
  expect(pure.hits).toHaveLength(1);
  expect(pure.text.split("\n")[pure.hits[0]!.line - 1]).toContain(
    'test("names singular and plural plainly"',
  );
  expect(scan("tests/web/fuzzy-match.test.ts").hits).toHaveLength(1);
  const table = scan("tests/web/deep-link.test.ts");
  expect(
    table.hits.some((hit) =>
      table.text.split("\n")[hit.line - 1]?.includes("test.each"),
    ),
  ).toBe(true);
  expect(scan("tests/backend/agent_store.test.ts").hits).toEqual([]);
  expect(scan("tests/backend/process_lifecycle.test.ts").hits).toEqual([]);
  const allowed = pure.text.replace(
    'test("names singular',
    '// test-check-allow: T9 Preserve a reviewed security predicate.\n  test("names singular',
  );
  expect(checkTests("tests/web/active-agents.test.ts", allowed)).toEqual([]);
  expect(checkComments("tests/web/active-agents.test.ts", allowed)).toEqual([]);
  expect(
    checkTests(
      "tests/web/active-agents.test.ts",
      allowed.replace("T9 Preserve", "T9\n// Preserve"),
    ),
  ).toMatchObject([{ rule: "T9" }]);
});

test("comment exemptions are one-line and regression tags directly precede cases", () => {
  expect(checkComments("tests/backend/example.ts", fixture("allowed"))).toEqual(
    [],
  );
  for (const source of [
    '// Regression: missing-number\ntest("case", () => {});',
    '// Regression: #123 reason\n\ntest("case", () => {});',
    "// Regression: #123 reason\nconst value = 1;",
    "// test-check-allow: T5 not supported",
    "/* test-check-allow: T3 block */",
  ])
    expect(checkComments("tests/backend/example.ts", source)).toMatchObject([
      { rule: "test-comment" },
    ]);
});

// Feature: #2296 checker tags attach to named browser tests and protect their deletion.
test("deleting a tagged browser function needs a removal declaration", () => {
  const file = "tests/mobile_browser/example.ts";
  const before = fixture("browser-regression").replace(
    "Feature:",
    "Regression:",
  );
  expect(deletedRegressions(file, before, "", "")).toMatchObject([
    {
      rule: "T8",
      reason:
        "deleted regression #2296 test_sidebar_status_rows_desktop needs Removes-regression",
    },
  ]);
  expect(deletedRegressions(file, before, before, "")).toEqual([]);
  expect(
    deletedRegressions(
      file,
      before,
      "",
      `Removes-regression: #2296 ${file} test_sidebar_status_rows_desktop`,
    ),
  ).toEqual([]);
});

// Regression: #4390 tags on test.skipIf tests were reported as removed when the file changed (also #4403).
test("CLI warning/strict exits and real git diff regression deletion gate", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "test-check-"));
  const git = async (...args: string[]) => {
    const result = await captureFixture(["git", ...args], { cwd });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  const put = (file: string, text: string) => {
    mkdirSync(join(cwd, file, ".."), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  const run = (...flags: string[]) =>
    captureFixture(
      [
        process.execPath,
        new URL("../checks/test_check.ts", import.meta.url).pathname,
        ...flags,
      ],
      { cwd },
    );
  try {
    await git("init", "-q");
    await git("config", "user.name", "Test Checker");
    await git("config", "user.email", "checker@example.invalid");
    const capsPath = "tests/checks/test_check_caps.json";
    put(capsPath, "{}\n");
    put(
      "tests/backend/case.ts",
      '// Regression: #123 survives restart\ntest.each([1, 2])("restart", () => {});\n',
    );
    const conditional = "tests/backend/conditional.ts";
    const calls = [
      "test.skipIf(slow)",
      "test.if(slow)",
      "test.todoIf(slow)",
      "test.skipIf(slow).each([1, 2])",
      "test.concurrent.skipIf(slow)",
    ];
    const tagged = calls.map(
      (call, i) =>
        `  // Regression: #${i + 1} reason\n  ${call}("case ${i + 1}", () => {});\n`,
    );
    const putTagged = (tests: string[]) =>
      put(
        conditional,
        `describe.skipIf(slow)("group", () => {\n${tests.join("")}  test("last", () => {});\n});\n`,
      );
    putTagged(tagged);
    await git("add", ".");
    await git("commit", "-qm", "baseline");
    const base = await git("rev-parse", "HEAD");
    expect((await run("--strict")).exitCode).toBe(0);
    put("body.txt", "No removal declaration.\n");
    putTagged([...tagged, "  const edited = true;\n"]);
    const edited = await run("--diff", base, "--pr-body", "body.txt");
    expect(edited.stdout.toString()).not.toContain("deleted regression");
    expect(edited.exitCode).toBe(0);
    putTagged([]);
    const removed = await run("--diff", base, "--pr-body", "body.txt");
    expect(removed.exitCode).toBe(1);
    for (const i of calls.keys())
      expect(removed.stdout.toString()).toContain(
        `deleted regression #${i + 1} case ${i + 1} needs Removes-regression`,
      );
    putTagged(tagged);
    put("tests/backend/case.ts", 'spyOn(service, "call");\n');
    const warning = await run("--summary");
    expect(warning.exitCode).toBe(0);
    expect(warning.stdout.toString()).toContain(
      "By rule: T3=1\nBy area: backend=1",
    );
    expect((await run("--strict")).exitCode).toBe(1);
    put("body.txt", "No removal declaration.\n");
    expect((await run("--diff", base, "--pr-body", "body.txt")).exitCode).toBe(
      1,
    );
    expect(
      (await run("--strict=T9", "--diff", base, "--pr-body", "body.txt"))
        .exitCode,
    ).toBe(1);
    put(
      "body.txt",
      "Removes-regression: #123 tests/backend/case.ts restart — obsolete feature\n",
    );
    expect((await run("--diff", base, "--pr-body", "body.txt")).exitCode).toBe(
      0,
    );
    put(
      "body.txt",
      "Removes-regression: #123 tests/backend/case.ts restart-other\n",
    );
    expect((await run("--diff", base, "--pr-body", "body.txt")).exitCode).toBe(
      1,
    );
    put("tests/backend/case.ts", 'test("restart", () => {});\n');
    expect((await run("--diff", base, "--pr-body", "body.txt")).exitCode).toBe(
      1,
    );
    await git("rm", "-q", "-f", "tests/backend/case.ts");
    expect((await run("--diff", base, "--pr-body", "body.txt")).exitCode).toBe(
      1,
    );
    const cast = "const deps = {} as unknown as TreeDeps;\n";
    const castCaps = {
      "T3 hand-made deps cast": { "tests/backend/http_tree.test.ts": 1 },
    };
    put(capsPath, JSON.stringify(castCaps));
    put("tests/backend/http_tree.test.ts", cast);
    await git("add", "tests/backend/http_tree.test.ts");
    expect((await run("--strict")).exitCode).toBe(0);
    put("tests/backend/http_tree.test.ts", cast + cast);
    const over = await run("--strict");
    expect(over.exitCode).toBe(1);
    expect(over.stdout.toString()).toBe(
      [
        "tests/backend/http_tree.test.ts:1 T3 hand-made deps cast (cap 1 here)",
        "tests/backend/http_tree.test.ts:2 T3 hand-made deps cast (cap 1 here)",
        "Test warnings: 2",
        "By rule: T3=2",
        "By area: backend=2",
        "",
      ].join("\n"),
    );
    put("tests/backend/http_tree.test.ts", cast);
    const browser = "tests/mobile_browser/server/agents.ts";
    const sleepRule = "T6 sleep of a second or more";
    const timeoutRule = "T6 explicit browser timeout";
    const click = "await page.click({ timeout: 5_000 });\n";
    const browserCaps = JSON.stringify({
      ...castCaps,
      [sleepRule]: { [browser]: 1 },
      [timeoutRule]: {},
    });
    put(capsPath, browserCaps);
    put(browser, "await Bun.sleep(1000);\n");
    await git("add", browser);
    expect((await run("--strict")).exitCode).toBe(0);
    put(browser, `await Bun.sleep(999);\n${click}`);
    const waits = await run("--strict");
    expect(waits.exitCode).toBe(1);
    expect(waits.stdout.toString()).toBe(
      [
        `${browser}:2 ${timeoutRule} (cap 0 here)`,
        "Test warnings: 1",
        "By rule: T6=1",
        "By area: mobile_browser=1",
        "",
      ].join("\n"),
    );
    expect(readFileSync(join(cwd, capsPath), "utf8")).toBe(browserCaps);
    put(browser, "await Bun.sleep(999);\n");
    expect((await run("--strict")).exitCode).toBe(0);
    const shrunk = { ...castCaps, [sleepRule]: {}, [timeoutRule]: {} };
    expect(JSON.parse(readFileSync(join(cwd, capsPath), "utf8"))).toEqual(
      shrunk,
    );
    put(
      capsPath,
      JSON.stringify({ ...shrunk, [timeoutRule]: { [browser]: 2 } }),
    );
    put(browser, click.repeat(2));
    expect((await run("--strict")).exitCode).toBe(0);
    put(browser, click);
    expect((await run("--strict")).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(cwd, capsPath), "utf8"))).toEqual({
      ...shrunk,
      [timeoutRule]: { [browser]: 1 },
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
