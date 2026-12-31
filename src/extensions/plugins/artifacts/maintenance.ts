// Repositories outlive their agent and a plugin switch. Only the active provider does this work.
import type { PluginServer } from "recurse/plugin";
import * as artifacts from "./artifacts";
import { ArtifactRevisions, deliverDocEdits } from "./artifacts/index";
import { removal } from "./provide";

export function maintain(
  plugin: PluginServer,
  storage: () => Promise<artifacts.ArtifactContext>,
) {
  const recover = async () => {
    const artifactCtx = await storage();
    const pending = await artifacts.recoverableDeletions(artifactCtx);
    for (const receipt of pending) {
      const owner = String(receipt.owner_agent_id);
      const id = String(receipt.id);
      try {
        await artifacts.removeArtifact(
          removal(plugin, artifactCtx),
          owner,
          id,
          String(receipt.version),
        );
      } catch (error) {
        if (error instanceof artifacts.ArtifactConflict) {
          try {
            await plugin.mutate(() =>
              artifacts.cancelStaleDeletion(
                artifactCtx,
                owner,
                id,
                String(receipt.deletion_id),
              ),
            );
          } catch (inner) {
            if (!(inner instanceof artifacts.ArtifactError)) throw inner;
          }
        } else if (!(error instanceof artifacts.ArtifactError)) throw error;
      }
    }
  };

  plugin.on("server.ready", ({ waitUntil }) => waitUntil(recover()));
  plugin.on("environment.connected", ({ environment, waitUntil }) => {
    if (environment === plugin.home) waitUntil(recover());
  });
  plugin.on("agent.cleanup", ({ agent, waitUntil }) =>
    waitUntil(
      plugin.mutate(async () =>
        artifacts.pruneEmptyOwner(await storage(), agent),
      ),
    ),
  );
  const cache = new ArtifactRevisions();
  plugin.wrap("agent.revisions", (next) => async (agents) => ({
    ...(await next(agents)),
    artifacts: await cache.snapshot(await storage(), agents),
  }));
  plugin.wrap("agent.notes", (next) => async (input) => {
    await next(input);
    const ack = await deliverDocEdits(
      await storage(),
      input.agent,
      input.send,
      input.stamp,
    );
    if (ack) input.accepted(ack);
  });
}
