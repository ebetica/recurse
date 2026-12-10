import { expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildApp, WebLogSink } from "../../src/web/app";
import {
  breakingChanges,
  currentContract,
  REVISIONS,
  revisions,
  SNAPSHOT,
  type Contract,
} from "../checks/browser_api_contract";
import { appWorld } from "./web_app_support";

const read = (file: string) =>
  JSON.parse(readFileSync(file, "utf8")) as Contract;

test("the browser API list is saved, compatible and served", async () => {
  const current = currentContract();
  const saved = read(SNAPSHOT);
  const frozen = read(join(REVISIONS, `${revisions().at(-1)}.json`));
  expect({
    breaking: breakingChanges(saved, current),
    sinceRevision: breakingChanges(frozen, saved),
  }).toEqual({ breaking: [], sinceRevision: [] });
  expect(current).toEqual(saved);

  const { root, env } = appWorld();
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  try {
    const listed = app.router
      .routes()
      .filter((route) => route.listed)
      .flatMap((route) => route.methods.map((m) => `${m} ${route.path}`));
    expect(listed.sort()).toEqual(Object.keys(current).sort());
  } finally {
    await app.instance.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
