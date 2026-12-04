#!/usr/bin/env bun
// Every hardcoded Pi version equals the package.json pin, so a Pi upgrade
// cannot leave a version check that refuses the installed packages.
import { readFile } from "node:fs/promises";

const manifest = JSON.parse(await readFile("package.json", "utf8"));
const PIN = manifest.dependencies["@earendil-works/pi-coding-agent"] as string;
/** The only literal Pi versions; other code imports PI_VERSION. */
const PINNED: Array<[string, RegExp]> = [
  ["src/pi_auth.worker.mjs", /EXPECTED_PI_VERSION = "([^"]+)"/g],
  ["src/build_stamp.cli.ts", /PI_VERSION = "([^"]+)"/g],
];
let failures = 0;
const fail = (message: string) => {
  console.error(message);
  failures++;
};
for (const [section, entries] of [
  ["dependencies", manifest.dependencies],
  ["overrides", manifest.overrides ?? {}],
] as const)
  for (const [name, version] of Object.entries(entries as object))
    if (name.startsWith("@earendil-works/") && version !== PIN)
      fail(`package.json: ${section} ${name} is ${version}, not ${PIN}`);
for (const [file, pattern] of PINNED) {
  const text = await readFile(file, "utf8");
  const found = [...text.matchAll(pattern)];
  if (!found.length)
    fail(`${file}: no Pi version found; update ${import.meta.file}`);
  for (const match of found) {
    const version = match[1];
    if (version !== PIN)
      fail(
        `${file}: Pi version ${version} differs from the package.json pin ${PIN}`,
      );
  }
}
if (failures) process.exit(1);
console.log(`pi version check: ${PINNED.length} files at ${PIN}`);
