import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retire } from "../../../src/utils/trash";
import { installDependencies } from "../../../src/local_dependencies";
import { LOGIN, ROOT, startServer, stopServer } from "../harness";
import type { RemoteWorld } from "./world";

export async function legacyRemoteIsIncompatible(world: RemoteWorld) {
  const { base, context, page, defer } = world;
  const legacySource = await mkdtemp(
    join(tmpdir(), "remote-before-api-contract-"),
  );
  defer(() => retire(legacySource, join(tmpdir(), "remote-sidebar-trash")));
  const archive = Bun.spawn(
    ["git", "archive", "f48815e38647c50294f74acb384f16d626e57544"],
    { cwd: ROOT, stdout: "pipe", stderr: "inherit" },
  );
  const extract = Bun.spawn(["tar", "-x", "-C", legacySource], {
    stdin: archive.stdout,
    stdout: "ignore",
    stderr: "inherit",
  });
  expect(await archive.exited).toBe(0);
  expect(await extract.exited).toBe(0);
  await installDependencies(legacySource);
  await symlink(join(ROOT, "web/dist"), join(legacySource, "web/dist"));
  const legacy = await startServer({ sourceRoot: legacySource, auth: true });
  defer(() => stopServer(legacy));
  expect(
    (
      await context.request.post(base + "api/backends", {
        data: { label: "Older", url: legacy.base, password: LOGIN },
      })
    ).status(),
  ).toBe(200);
  await page.reload();
  const incompatible = page.locator('.backend-section[data-backend="Older"]');
  await incompatible
    .getByText("incompatible version", { exact: true })
    .waitFor();
  expect(await incompatible.locator(".agent").count()).toBe(0);
  await browserExpect(incompatible.locator("a")).toHaveAttribute(
    "href",
    legacy.base.replace(/\/$/, ""),
  );
}
