#!/usr/bin/env bun
// Validate user decisions, instruction links and Markdown sweep sizes.
import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { scanTsComments } from "./ts_comments.ts";
import { decisions, logPath } from "../../tools/decision_log_verify.ts";
import { repoFiles } from "./repo_files.ts";
import { readSweepLedger, sweepProblem } from "./size_check.ts";

const ROOTS = /^(?:src|web|docs|tools|scripts|tests)\//;
const OPTIONAL = ["play", "ground"].join("");
const problems: string[] = [];
const ledger = readSweepLedger();
const claim =
  /\b(?:by\s+design|deliberately|intentionally|on\s+purpose|we\s+(?:have\s+)?(?:chose|choose|decided|prefer)|chosen\s+by|operator(?:['’]s)?\s+(?:has\s+)?(?:asked|wants|chose|decided|prefers|approved|choice|decision|preference)|the\s+user\s+(?:has\s+)?(?:asked|wants|decided|approved)|recorded\s+decision|decision\s+(?:this|the)\s+(?:repo|repository|project)|per\s+the\s+(?:operator|user))\b/i;
const log = existsSync(logPath) ? await readFile(logPath, "utf8") : undefined;
const entries = new Set(
  log === undefined ? [] : decisions(log).map(({ id }) => id),
);

function checkClaims(file: string, text: string, firstLine = 1) {
  const path = relative(dirname(file), logPath);
  for (const [i, line] of text.split("\n").entries()) {
    if (!claim.test(line)) continue;
    const links = line.matchAll(
      file.endsWith(".md")
        ? /\]\(([^\s()]+)#([\w-]+)\)/g
        : /(?:^|[\s(])((?:\.\.\/)*(?:docs\/)?decisions\.md)#([\w-]+)/g,
    );
    if (
      ![...links].some(([, target, id]) => target === path && entries.has(id!))
    )
      problems.push(
        `${file}:${i + firstLine}: describe behaviour or cite a decision here: ${path}#<entry-id>`,
      );
  }
}

const markdown = repoFiles("*.md");
for (const file of markdown) {
  if ((await lstat(file)).isSymbolicLink()) continue;
  const text = file === logPath ? log! : await readFile(file, "utf8");
  if (file !== logPath) {
    checkClaims(file, text);
    if (file.startsWith(`${OPTIONAL}/`)) continue;
    const problem = sweepProblem(file, Array.from(text).length, ledger);
    if (problem) problems.push(problem);
  }
  if (file.startsWith("tests/")) continue;
  for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(?:[a-z]+:|#)/i.test(target!)) continue;
    const path = join(dirname(file), target!.replace(/[?#].*$/, ""));
    if (
      file === "README.md" &&
      ["docs/guide.md", "docs/examples.md", "docs/agents/"].includes(target!)
    )
      continue;
    if (!existsSync(path)) problems.push(`${file}: broken link ${target}`);
  }
  for (const [, path] of text.matchAll(/`([^`\s]+)`/g)) {
    if (
      !ROOTS.test(path!) ||
      /^web\/dist(?:\/|$)/.test(path!) ||
      /[<>*{}$]/.test(path!)
    )
      continue;
    if (!existsSync(path!)) problems.push(`${file}: missing path ${path}`);
  }
}
for (const file of repoFiles(
  ".",
  ":(glob,exclude)web/vendor/**",
  ":(glob,exclude)web/dist/**",
  ":(glob,exclude)**/fixtures/**",
)) {
  if (
    !/\.(?:[cm]?[jt]sx?|css|html|py|sh|tla|cfg|ya?ml|toml)$/.test(file) &&
    file !== "recurse"
  )
    continue;
  if ((await lstat(file)).isSymbolicLink()) continue;
  const text = await readFile(file, "utf8");
  if (!claim.test(text)) continue;
  if (/\.[cm]?[jt]sx?$/.test(file)) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    for (const { pos, end } of scanTsComments(source).ranges)
      checkClaims(
        file,
        text.slice(pos, end),
        source.getLineAndCharacterOfPosition(pos).line + 1,
      );
  } else {
    const comments = file.endsWith(".css")
      ? /\/\*[\s\S]*?\*\//g
      : file.endsWith(".html")
        ? /<!--[\s\S]*?-->/g
        : /\.(?:tla|cfg)$/.test(file)
          ? /\\\*.*|\(\*[\s\S]*?\*\)/g
          : /#.*/g;
    for (const match of text.matchAll(comments))
      checkClaims(
        file,
        match[0],
        text.slice(0, match.index).split("\n").length,
      );
  }
}
for (const problem of problems) console.error(problem);
if (problems.length) process.exit(1);
console.log(`docs check: ${markdown.length} Markdown files checked`);
