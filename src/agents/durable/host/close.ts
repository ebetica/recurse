// Close Harnesses with process cleanup. A Harness closes only after its shell
// groups are stopped; without one, its commands died with their daemon and
// recovery kills what carries their launch ids. Shutdown closes every Harness.
import { stat } from "node:fs/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { DurableHost } from "./host.ts";
import type { Opened } from "./open.ts";
import { runtime } from "./load.ts";
import type { Resources } from "./owner";

export class BrokenClose extends Error {}

// Pi caches its own close, not failures in our surrounding cleanup.
export async function closePi(target: Harness | SqliteStorage, cid: string) {
  try {
    await target.close(context);
  } catch (cause) {
    if (
      !("inspect" in target) ||
      (await Promise.race([target.closed, undefined]))?.kind === "failed"
    )
      throw new BrokenClose(
        `Storage close failed for ${cid}. Restart Recurse before reopening this conversation. ${String(cause)}`,
        { cause },
      );
    throw cause;
  }
}

/** Only a live session can be inspected. Finish a sealed one's cleanup from
 * records; Pi's cached close must still succeed before releasing the handle. */
async function liveForClose(
  host: DurableHost,
  cid: string,
  resources: Resources,
): Promise<Opened | undefined> {
  const { handle } = resources;
  try {
    if (resources.partial) {
      await resources.partial();
      delete resources.partial;
    }
    if (handle?.end?.kind === "failed") await handle.close();
  } catch (error) {
    if (error instanceof BrokenClose) throw error;
    throw new Error(
      `Cleanup failed for ${cid}. The next attempt will retry cleanup. ${String(error)}`,
      { cause: error },
    );
  }
  if (handle?.parent !== undefined) {
    await handle.close();
    return;
  }
  if (handle && !handle.end) return handle;
  const pending = await stopRecordedShells(host, cid, resources);
  if (pending.length)
    throw new Error(`shell processes survived: ${pending.join(", ")}`);
  await host.titleTasks.get(cid)?.done;
  if (handle?.end?.kind !== "failed") await handle?.close();
  return undefined;
}

/**
 * Abort, stop groups and close; reject unless close succeeds and groups
 * vanish. A failed abort is logged but never skips the remaining cleanup.
 */
export async function closeHarness(
  host: DurableHost,
  cid: string,
  resources: Resources,
): Promise<void> {
  host.invalidatePromptCache(cid);
  const naming = host.titleTasks.get(cid);
  naming?.scope.abort();
  const handle = await liveForClose(host, cid, resources);
  if (!handle) return;
  const { harness, conversation } = handle;
  handle.reporter?.close();
  const { LiveDoc, stopConversationShells, dropFork, sideForks } =
    await runtime();
  try {
    // Invariant: The storage leaves with no fork that could run again.
    for (const side of Object.keys(await sideForks(harness, conversation)))
      await dropFork(harness, conversation, side);
  } catch (error) {
    host.deps.log("durable_side_drop_failed", { cid, error: String(error) });
  }
  try {
    const run = (await harness.snapshot(LiveDoc, conversation.id, context))
      ?.run;
    if (run !== undefined) await harness.abortTask(run.taskId, context);
  } catch (error) {
    host.deps.log("durable_abort_failed", { cid, error: String(error) });
  }
  // Invariant: A closed Harness no longer owns its groups: they must be gone
  // first.
  const { pending } = await stopConversationShells(
    harness,
    conversation.id,
    context,
  );
  if (pending.length)
    throw new Error(`shell process groups survived: ${pending.join(", ")}`);
  await naming?.done;
  await handle.close();
}

/** Open the conversation's storage without resuming it, drop its shell
 * records and kill the processes that carry its launch ids (descendants that
 * left their group), except `spared` ones. Returns the pids not proven gone. */
async function stopRecordedShells(
  host: DurableHost,
  cid: string,
  resources: Resources,
  liveHarness?: Harness,
  spared?: ReadonlySet<string>,
): Promise<number[]> {
  const path = host.storagePath(cid);
  if ((await stat(path).catch(() => null)) === null) return [];
  const rt = await runtime();
  const state = host.shellState(cid, false);
  const registry = rt.createRegistry();
  registry.install(
    rt.createShells({
      ...state,
      scope: () => Promise.reject(new Error("no tools run here")),
    }).extension,
  );
  if (liveHarness)
    return rt.recoverInterruptedCommands(liveHarness, state, context, spared);
  const models = await host.models();
  const storage = await host.messageSearch.withStores([path], () =>
    rt.openWorkerSqliteStorage(host.sqlite(rt), path),
  );
  resources.partial = () => closePi(storage, cid);
  try {
    const harness = await rt.Harness.open(
      storage,
      { models, registry },
      context,
    );
    resources.partial = () => closePi(harness, cid);
    return await rt.recoverInterruptedCommands(harness, state, context, spared);
  } finally {
    await resources.partial();
    delete resources.partial;
  }
}

/** Shutdown: stop recorded groups before each Harness closes, even for
 * abort-ignoring tools; returns a failure per conversation whose pids survived
 * or whose close failed. Shell tasks survive for restart notices. */
export async function closeAll(host: DurableHost): Promise<string[]> {
  host.closing = true;
  for (const warmer of host.cacheWarmers) warmer.close();
  for (const task of host.titleTasks.values()) task.scope.abort();
  const naming = Promise.allSettled(
    [...host.titleTasks.values()].map((task) => task.done),
  );
  const failures: string[] = [];
  await host.promotions.close();
  await Promise.all(
    [...host.owners].map(async ([cid, owner]) => {
      const failed = (
        error: unknown,
        reason = `close failed (${String(error)})`,
      ) => {
        host.deps.log("durable_close_failed", { cid, error: String(error) });
        failures.push(`${cid}: ${reason}`);
      };
      await owner
        .shutdown(async (host, cid, resources) => {
          const handle = await liveForClose(host, cid, resources);
          if (!handle) return;
          handle.reporter?.close();
          // Invariant: Programs of commands that ended live on in their own session
          // until the next start's recovery: one may be restarting this server.
          const spared = handle.shells.endedLaunches();
          // Invariant: Freeze shell admission and start verified cleanup before
          // any snapshot.
          const shellStop = handle.shells
            .shutdown()
            .catch((error) => failed(error, "shell shutdown failed"));
          // Invariant: Cleanup never waits for an abort-ignoring tool.
          // Read the owner before close seals its inspection API.
          await stopRecordedShells(
            host,
            cid,
            resources,
            handle.harness,
            spared,
          ).then(
            (pending) => {
              if (pending.length) {
                host.deps.log("durable_shutdown_shells_survived", {
                  cid,
                  pending,
                });
                failures.push(`${cid}: ${pending.join(", ")}`);
              }
            },
            (error) => failed(error, "shell records unreadable"),
          );
          await shellStop;
          await host.titleTasks.get(cid)?.done;
          await handle.close({ shellStop });
        })
        .catch(failed);
    }),
  );
  await naming;
  host.liveRows.clear();
  return failures;
}
