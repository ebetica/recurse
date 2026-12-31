// The same repository on the server or in the default environment, never a local fallback.
import { join } from "node:path";
import { RemoteFiles } from "recurse/files";
import type { PluginServer } from "recurse/plugin";
import { ARTIFACT_COMMENTS_HEAD } from "./contract";
import { createArtifact } from "./agent";
import { maintain } from "./maintenance";
import { provideArtifacts, removal } from "./provide";
import {
  migrateArtifactDirectories,
  recoverArtifactDirectories,
  migrateCommitHooks,
  removeArtifact,
  removePublishedArtifact,
  type ArtifactContext,
} from "./index";
import { registerArtifactRoutes } from "./routes";

const prepared = new Map<string, Promise<void>>();
async function prepare(context: ArtifactContext, log: PluginServer["log"]) {
  for (const [event, run] of [
    ["recover_artifact_directories_failed", recoverArtifactDirectories],
    ["migrate_artifact_directories_failed", migrateArtifactDirectories],
    ["migrate_artifact_commit_hooks_failed", migrateCommitHooks],
  ] as const) {
    try {
      await run(context);
    } catch (error) {
      log(event, { error: String(error) });
    }
  }
}

function repositories(plugin: PluginServer) {
  const local = plugin.instanceDir;
  const context = {
    artifactsDir: join(local, "artifact_repos"),
    trashDir: join(local, "trash"),
    checkMarkdown: plugin.checkMarkdown,
  };
  if (plugin.home === "local") {
    let ready = prepared.get(local);
    if (!ready) {
      ready = prepare(context, plugin.log);
      prepared.set(local, ready);
    }
    return async () => {
      await ready;
      return context;
    };
  }
  return async () => {
    const remote = await plugin.connection();
    const home = new (class extends RemoteFiles {
      readonly label = plugin.home;
      readonly install = remote?.install ?? null;
      files() {
        return plugin.files(this.label) ?? null;
      }
      connection() {
        return remote?.connection;
      }
      get dataDir() {
        return this.files()?.cwd ?? null;
      }
    })();
    return { ...context, home: () => home };
  };
}

export default function artifacts(plugin: PluginServer) {
  plugin.wrap("request.guest", (next) => (link, request) => {
    const { method, path, query } = request;
    const pin = link.scope.artifact;
    if (
      pin &&
      query.getAll("version").some((version) => version !== pin.version)
    )
      return false;
    if (method === "GET") {
      const read =
        /^\/api\/artifacts(?:\/([^/]+)\/(?:file|page|comments))?$/.exec(path);
      if (read)
        return pin && read[1] && read[1] !== pin.id
          ? false
          : { scope: "agent" };
      if (pin)
        return (
          path === "/" || path === "/api/access" || /^\/static\/.+$/.test(path)
        );
      if (/^\/api\/artifacts\/(?:revision|[^/]+\/versions)$/.test(path))
        return { scope: "agent" };
    }
    if (pin) return false;
    if (
      method === "POST" &&
      /^\/api\/artifacts\/[^/]+\/comments(?:\/send)?$/.test(path)
    )
      return { scope: "agent", write: "json" };
    if (
      (method === "PUT" || method === "DELETE") &&
      /^\/api\/artifacts\/[^/]+\/comments\/[^/]+$/.test(path)
    )
      return { scope: "agent", write: method === "PUT" ? "json" : "any" };
    return next(link, request);
  });
  const storage = repositories(plugin);
  maintain(plugin, storage);
  provideArtifacts(plugin, storage);
  registerArtifactRoutes(plugin.route, {
    storage,
    mutateExternalStorage: plugin.mutate,
    removeArtifact: async (owner, id, expected) =>
      removeArtifact(removal(plugin, await storage()), owner, id, expected),
  });
  plugin.wrap("message.notes", (next) => (message) => {
    const notes = next(message);
    return message.text.startsWith(ARTIFACT_COMMENTS_HEAD) &&
      message.allowed("artifact")
      ? [
          ...notes,
          "[recurse-comments: reply in each thread with the artifact tool]",
        ]
      : notes;
  });
  plugin.wrap("agent.tools", (next) => (agent) => {
    const owner = agent.id;
    const tool = createArtifact(
      storage,
      owner,
      (context, id, signal) =>
        removePublishedArtifact(
          removal(plugin, context),
          id,
          owner,
          (error) =>
            plugin.log("artifact_tool_delete_failed", { error: String(error) }),
          signal,
        ),
      () => {
        const label = agent.environment(owner);
        if (label === plugin.home) return null;
        const files = plugin.files(label);
        if (!files) throw new Error(`Environment ${label} is not connected`);
        return files;
      },
      async () =>
        (await plugin.api("GET /agents/{id}", { id: owner })).title || owner,
    );
    return [...next(agent), tool];
  });
}
