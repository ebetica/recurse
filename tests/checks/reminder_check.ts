#!/usr/bin/env bun
// Platform reminders reach models only through src/reminder_text.ts, where each
// kind has a spacing policy; fixed advice stays one short sentence.
import { readFile } from "node:fs/promises";
import { ADVICE_MAX_CHARS, REMINDERS } from "../../src/reminder_text.ts";
import { repoFiles } from "./repo_files.ts";

const OWNER = "src/reminder_text.ts";
const MARKER = /system[_-]reminder/i;
const files = repoFiles("src", "tools").filter(
  (file) => /\.[cm]?[jt]sx?$/.test(file) && file !== OWNER,
);
let failures = 0;
for (const file of files) {
  const text = await readFile(file, "utf8").catch(() => "");
  text.split("\n").forEach((line, i) => {
    if (!MARKER.test(line)) return;
    console.error(
      `${file}:${i + 1}: write reminders with notice() or ReminderSpacing from ${OWNER}`,
    );
    failures++;
  });
}
for (const [kind, entry] of Object.entries(REMINDERS)) {
  if (entry.policy !== "advice" || entry.text.length <= ADVICE_MAX_CHARS)
    continue;
  console.error(
    `${OWNER}: ${kind} advice is ${entry.text.length} characters (limit ${ADVICE_MAX_CHARS})`,
  );
  failures++;
}
if (failures) process.exit(1);
console.log(`reminder check: ${files.length} files`);
