// Checkout commands do not start a server or load installed plugins.
import { resolve } from "node:path";
import {
  Failure,
  main,
  parseArgs,
  request,
  secret,
  serverUrl,
  signIn,
  SIGN_IN_FLAGS,
  SIGN_IN_USAGE,
} from "./auth";
import { leaveAgentShell } from "./local_roots";
import { readRelease, releaseLabel } from "./release";
import { retire, sweepTrash } from "./utils";

const [word, ...args] = process.argv.slice(2);
const commands = [];
if (word && /^[a-z][a-z0-9-]*$/.test(word)) {
  const files = new Bun.Glob(`extensions/plugins/*/commands/${word}.ts`);
  for await (const file of files.scan({
    cwd: import.meta.dir,
    absolute: true,
  }))
    commands.push(async () => (await import(file)).default);
}
if (commands.length !== 1) {
  console.error(
    `recurse: ${commands.length ? "more than one plugin provides" : "no plugin provides"} ${word}`,
  );
  process.exitCode = 2;
} else {
  const command = await commands[0]!();
  await command({
    args,
    env: process.env,
    root: resolve(import.meta.dir, ".."),
    release: releaseLabel(await readRelease()),
    api: {
      Failure,
      main,
      parseArgs,
      request,
      secret,
      serverUrl,
      signIn,
      SIGN_IN_FLAGS,
      SIGN_IN_USAGE,
    },
    leaveAgentShell,
    retire,
    sweepTrash,
  });
}
