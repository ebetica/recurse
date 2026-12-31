// The files are Git blobs, not paths into a checkout. Only submitted comments are public to other readers.
import type { PluginServer } from "recurse/plugin";
import { artifacts } from "./contract";
import { artifactProblem } from "./errors";
import { listComments } from "./artifacts/index";
import { readAppState, writeAppState } from "./artifact_app_state";
import * as store from "./artifacts";

export function provideArtifacts(
  plugin: PluginServer,
  storage: () => Promise<store.ArtifactContext>,
) {
  async function run<T>(work: (ctx: store.ArtifactContext) => Promise<T>) {
    try {
      return await work(await storage());
    } catch (error) {
      const { status, message } = artifactProblem(error);
      throw Object.assign(new Error(message), {
        status: status === 400 ? 422 : status,
      });
    }
  }
  plugin.wrap("share.item", (next) => async (agent, item) => {
    try {
      const { title } = await store.get(await storage(), agent, item.id, {
        version: item.version,
      });
      return { title };
    } catch (error) {
      if (
        error instanceof store.ArtifactNotFound ||
        error instanceof store.ArtifactInvalid
      )
        return next(agent, item);
      throw error;
    }
  });
  plugin.provide(artifacts, {
    list: ({ agent, limit, after }) =>
      run((ctx) => store.listArtifacts(ctx, agent, { limit, after })),
    read: ({ agent, id, version }) =>
      run((ctx) =>
        store.get(
          ctx,
          agent,
          id,
          version === undefined ? undefined : { version },
        ),
      ),
    create: async ({ agent, title }) => {
      await plugin.api("GET /agents/{id}", { id: agent });
      return run((ctx) =>
        plugin.mutate(() => store.create(ctx, { owner: agent, title })),
      );
    },
    change: ({ agent, id, title }) =>
      run((ctx) => plugin.mutate(() => store.rename(ctx, agent, id, title))),
    delete: ({ agent, id, expected_version }) =>
      run(async (ctx) => {
        const { complete } = await store.removeArtifact(
          removal(plugin, ctx),
          agent,
          id,
          expected_version,
        );
        return { complete };
      }),
    versions: ({ agent, id, limit }) =>
      run((ctx) => store.versions(ctx, agent, id, limit)),
    restore: ({ agent, id, version, expected_version }) =>
      run((ctx) =>
        plugin.mutate(() =>
          store.restore(ctx, agent, id, version, expected_version),
        ),
      ),
    file: ({ agent, id, path, version }) =>
      run(async (ctx) => {
        const [{ media_type }, data] = await store.fileBytes(
          ctx,
          agent,
          id,
          path,
          { version },
        );
        return { media_type, base64: data.toString("base64") };
      }),
    comments: ({ agent, id, version }) =>
      run(async (ctx) => ({
        comments: await listComments(ctx, agent, id, { id: null, version }),
      })),
    state: ({ agent, id }) =>
      run(async (ctx) => ({ json: await readAppState(ctx, agent, id) })),
    saveState: ({ agent, id, json }) =>
      run(async (ctx) => ({
        json: await plugin.mutate(() =>
          writeAppState(ctx, agent, id, new TextEncoder().encode(json)),
        ),
      })),
  });
}

export function removal(
  plugin: PluginServer,
  artifacts: store.ArtifactContext,
) {
  return {
    artifacts,
    mutateExternalStorage: plugin.mutate,
    deliverPlatformNote: async (target: string, text: string) => {
      // An Artifact can outlive its agent. Only a live recipient needs notice.
      try {
        plugin.treeRoot(target);
      } catch (error) {
        if ((error as { status?: number }).status === 404) return;
        throw error;
      }
      if (!(await plugin.message(target, text, { startTurn: false })))
        throw new store.ArtifactCorrupt("could not notify the owner");
    },
  };
}
