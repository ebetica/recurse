/** Verify new decision citations against local user messages for merge review. */
import { createReadStream, existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { $ } from "bun";
import { parseHeader } from "../src/search/transcript.ts";

export const logPath = "docs/decisions.md";
const entry =
  /^- \*\*(\d{4}-\d\d-\d\d)\*\* <a name="(d-[a-z0-9]+(?:-[a-z0-9]+)*)"><\/a> .+ — source: ([^;]+)(?:; PR #\d+(?:, #\d+)*)?$/;
const citation = /^([a-f0-9]{12}) (\d{4}-\d\d-\d\d) (\d\d:\d\d)$/;

export function decisions(text: string) {
  const entries = [];
  const ids = new Set<string>();
  let previous: string | undefined;
  for (const [i, line] of text.split("\n").entries()) {
    if (/^###? \S/.test(line)) {
      previous = "";
      continue;
    }
    if (!line || (previous === undefined && !/^\s*[-*+]/.test(line))) continue;
    const at = `${logPath}:${i + 1}`;
    const match = entry.exec(line);
    if (!match || previous === undefined)
      throw new Error(
        `${at}: expected a dated decision with <a name="d-..."></a> and sources under a section`,
      );
    const date = match[1]!;
    const id = match[2]!;
    if (ids.has(id)) throw new Error(`${at}: duplicate decision id ${id}`);
    ids.add(id);
    const sources = match[3]!.split(", ");
    let latest = "";
    for (const source of sources) {
      const parts = citation.exec(source);
      const iso = `${parts?.[2]}T${parts?.[3]}:00.000Z`;
      const time = Date.parse(iso);
      if (
        !parts ||
        !Number.isFinite(time) ||
        new Date(time).toISOString() !== iso ||
        time > Date.now()
      )
        throw new Error(`${at}: invalid conversation or UTC minute: ${source}`);
      if (parts[2]! > latest) latest = parts[2]!;
    }
    if (latest !== date)
      throw new Error(`${at}: expected latest source date ${latest}`);
    if (previous && date > previous)
      throw new Error(`${at}: put newest decisions first`);
    previous = date;
    entries.push({ id, line, sources });
  }
  if (!entries.length) throw new Error(`${logPath}: missing decisions`);
  return entries;
}

async function scan(path: string, id: string, wanted: Map<string, string[]>) {
  if (!existsSync(path)) return;
  let messages: string[] | undefined;
  let body: string[] = [];
  function finish() {
    if (!messages) return;
    const text = body.join("\n");
    for (const part of text.split(/^\[recurse-origin: /m).slice(1)) {
      if (/^(?:user|operator)\]\n/.test(part))
        messages.push(
          part
            .replace(/^(user\]\n)\[recurse-from-name: .*\]\n/, "$1")
            .slice(part.indexOf("\n") + 1)
            .replace(/\n\[recurse-delivery: .*$/ms, "")
            .trim(),
        );
    }
    body = [];
  }
  for await (const line of createInterface({
    input: createReadStream(path),
    crlfDelay: Infinity,
  })) {
    const header = line.startsWith("--- #") && parseHeader(line);
    if (!header) {
      if (messages) body.push(line);
      continue;
    }
    finish();
    messages =
      header.role === "user"
        ? wanted.get(
            `${id} ${new Date(header.time).toISOString().slice(0, 16).replace("T", " ")}`,
          )
        : undefined;
  }
  finish();
}

async function verify(base: string, head: string) {
  const diff =
    await $`git diff --no-color --no-ext-diff -U0 ${base + "..." + head} -- ${logPath}`.text();
  if (!diff) return;
  const added = new Set(
    diff
      .split("\n")
      .filter((line) => line.startsWith("+- "))
      .map((line) => line.slice(1)),
  );
  const changed = decisions(
    await $`git show ${head + ":" + logPath}`.text(),
  ).filter(({ line }) => added.has(line));
  if (!changed.length) return;
  const root = process.env.CHAT_DATA_DIR;
  if (!root)
    throw new Error("Set CHAT_DATA_DIR to the local instance data directory");
  const wanted = new Map<string, string[]>();
  for (const { sources } of changed)
    for (const source of sources) wanted.set(source, []);
  const archive = join(root, "agent-archive");
  const dirs = existsSync(archive) ? await readdir(archive) : [];
  for (const id of new Set([...wanted.keys()].map((key) => key.slice(0, 12)))) {
    await scan(
      join(root, "conversations", id, "durable", "transcript.txt"),
      id,
      wanted,
    );
    for (const dir of dirs)
      if (dir === id || dir.startsWith(id + "."))
        await scan(join(archive, dir, "transcript.txt"), id, wanted);
  }
  for (const { line, sources } of changed) {
    console.log(line);
    for (const source of sources) {
      const words = wanted.get(source)!;
      if (!words.length) {
        console.error(`User source not found: ${source}`);
        process.exitCode = 1;
      }
      for (const message of words)
        console.log(`  ${source}: ${JSON.stringify(message)}`);
    }
  }
  console.error(
    `Checked ${changed.length} decisions, ${wanted.size} distinct source minutes.`,
  );
}

if (import.meta.main) {
  const [base, head = "HEAD", extra] = process.argv.slice(2);
  if (!base || base.startsWith("-") || head.startsWith("-") || extra) {
    console.log(`Usage: bun tools/decision_log_verify.ts BASE [HEAD]
Check added or changed decisions since the merge base in committed history.
Requires local CHAT_DATA_DIR transcripts. Prints private user text for
manual comparison; do not publish the output. Missing sources fail the check.`);
    if (base !== "--help") process.exitCode = 1;
  } else await verify(base, head);
}
