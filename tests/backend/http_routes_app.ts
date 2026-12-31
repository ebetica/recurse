import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import * as artifacts from "../../src/extensions/plugins/artifacts";
import { KeyError } from "../../src/agents/runtime/agent_node";
import { removeFile } from "../../src/agents/runtime/attachments/publish";
import { collectionSnapshot } from "../../src/agents/runtime/node_files";
import { fenced } from "../../src/agents/lifecycle/mutation_guard";
import {
  SupervisorReads,
  type ReadsDeps,
} from "../../src/agents/supervisor/reads";
import { BackendKeys } from "../../src/auth/backend_keys";
import { ServiceAuth } from "../../src/auth/service";
import { OwnerAuth } from "../../src/auth/session";
import { logger } from "../../src/observability/runtime_logging";
import {
  composeApp,
  startServer,
  type RunningServer,
} from "../../src/http_server";
import {
  diskSpace,
  type DiskSpace,
} from "../../src/agents/runtime/attachments/upload_admission";
import { registerFileRoutes, type FilesRoutesDeps } from "../../src/web/files";
import { registerPluginRoutes } from "../../src/web/plugin_routes";
import { registerArtifactRoutes } from "../../src/extensions/plugins/artifacts/routes";
import type { AddressHandler } from "recurse/requests";
import { publishLoopbackToken, requestAuth } from "../../src/web/request_auth";
import { HttpError, Router } from "../../src/web/router";
import { build, layout } from "./fixtures/agent_temp/replay";
import { retireTemp } from "./fixtures/retire_temp";
import {
  exchange,
  normalise,
  requestBytes,
  type NormalisedResponse,
} from "./http_corpus";

interface HarnessNode {
  reaping: boolean;
  fileOps: number;
  tryAdmitFileOp(): boolean;
  releaseFileOp(): void;
  releaseAttachment(aid: string): Promise<boolean>;
}

export interface RoutesApp {
  readonly running: RunningServer;
  get(path: string): Promise<NormalisedResponse>;
  dispose(): Promise<void>;
  readonly root: string;
  readonly state: { ready: boolean };
  readonly space: { reading: DiskSpace | null };
  readonly delivered: [string, string][];
  readonly nodes: Map<string, HarnessNode>;
  readonly artifacts: artifacts.ArtifactContext;
  readonly temp: ReturnType<typeof build>["temp"];
  readonly records: ReturnType<typeof build>["records"];
  readonly backendKeys: BackendKeys;
  readonly loopbackToken: string;
}

const tmpKey = (cid: string) => `20260925-${cid}`;

export function registerTestFiles(
  router: Router,
  root: string,
  conversations: readonly string[] = [],
) {
  const spec = {
    name: "routes",
    conversations: conversations.map((id) => ({ id, tmp_key: tmpKey(id) })),
    ops: [],
  };
  let next = 0;
  const { temp, drafts, records } = build(root, spec, () => ++next);
  const paths = layout(root);
  const state = { ready: true };
  const space: { reading: DiskSpace | null } = { reading: null };
  const nodes = new Map<string, HarnessNode>();
  const node = (cid: string): HarnessNode => {
    const made: HarnessNode = {
      reaping: false,
      fileOps: 0,
      tryAdmitFileOp() {
        if (this.reaping) return false;
        this.fileOps += 1;
        return true;
      },
      releaseFileOp() {
        this.fileOps -= 1;
      },
      async releaseAttachment(aid) {
        const conv = records.get(cid);
        const snap = conv ? collectionSnapshot(conv, temp.paths) : null;
        if (this.reaping || snap === null) return false;
        return removeFile(snap.collection, cid, aid);
      },
    };
    nodes.set(cid, made);
    return made;
  };
  for (const cid of conversations) node(cid);
  const claims = {
    metadataSnapshot: (cid: string) => records.get(cid) ?? null,
    existing: (cid: string) =>
      nodes.has(cid) ? { reaping: nodes.get(cid)!.reaping } : null,
    topologyEpoch: () => 0,
    dataDir: () => paths.DATA_DIR,
    binding: (sessionId: string, sessionFile: string, cwd: string) => ({
      sessionId,
      sessionFile,
      cwd,
    }),
  };
  const historyNodes = new Map<string, { reaping: boolean; pi: null }>();
  claims.existing = (cid) => {
    const live = nodes.get(cid);
    if (!live) return null;
    const held = historyNodes.get(cid) ?? { reaping: false, pi: null };
    held.reaping = live.reaping;
    historyNodes.set(cid, held);
    return held;
  };
  const reads = new SupervisorReads({
    claims,
    paths: temp.paths,
  } as unknown as ReadsDeps);
  const artifactCtx: artifacts.ArtifactContext = {
    artifactsDir: temp.paths.ARTIFACTS_DIR,
    trashDir: paths.TRASH_DIR,
  };
  const delivered: [string, string][] = [];
  const requireActionReady = () => {
    if (!state.ready)
      throw new HttpError(503, "service_storage_unavailable", {
        "retry-after": "2",
      });
  };
  const filesDeps: FilesRoutesDeps = {
    themesFile: temp.paths.THEMES_FILE,
    imageSource: async (cid) => {
      const conv = records.get(cid);
      return !conv || nodes.get(cid)?.reaping
        ? null
        : {
            cwd: String(conv.workdir || root),
            elsewhere: false,
            remote: () => null,
          };
    },
    requireActionReady,
    agentExists: (cid) => records.has(cid),
    drafts,
    files: {
      async admitConversationUpload(owner, data, filename, options) {
        if (!owner) throw new KeyError("attachment owner not found");
        const live =
          nodes.get(owner) ?? (records.has(owner) ? node(owner) : null);
        if (live === null || !live.tryAdmitFileOp())
          throw new KeyError("attachment owner not found");
        try {
          return {
            ...(await fenced(() =>
              temp.addConversationUpload(owner, data, filename, options),
            )),
          };
        } finally {
          live.releaseFileOp();
        }
      },
      async checkConversationCropOwner(owner) {
        const live =
          nodes.get(owner) ?? (records.has(owner) ? node(owner) : null);
        if (!live || !live.tryAdmitFileOp())
          throw new KeyError("attachment owner not found");
        live.releaseFileOp();
      },
      async cancelConversationCrop(owner, crop) {
        const live =
          nodes.get(owner) ?? (records.has(owner) ? node(owner) : null);
        if (!live || !live.tryAdmitFileOp())
          throw new KeyError("attachment owner not found");
        try {
          await fenced(() => temp.cancelConversationCrop(owner, crop));
        } finally {
          live.releaseFileOp();
        }
      },
      composeFileDownload: (cid, aid) => reads.composeFileDownload(cid, aid),
      composeFileDelete: (cid, aid) => reads.composeFileDelete(cid, aid),
    },
    nodes: { existing: (cid) => nodes.get(cid) ?? null },
    uploadSpace: async () => space.reading ?? diskSpace(paths.DATA_DIR),
    mutateExternalStorage: (work) => work(),
    fenced: (work) => fenced(work),
  };
  return {
    files: filesDeps,
    uploads: registerFileRoutes(router, filesDeps),
    paths,
    state,
    space,
    delivered,
    nodes,
    artifacts: artifactCtx,
    temp,
    records,
  };
}

export async function buildRoutesApp(
  root: string,
  conversations: readonly string[],
): Promise<RoutesApp> {
  const router = new Router();
  const services = registerTestFiles(router, root, conversations);
  const {
    paths,
    artifacts: artifactCtx,
    delivered,
    files: filesDeps,
  } = services;
  await mkdir(paths.DATA_DIR, { recursive: true });
  const handlers = new Map<string, AddressHandler>();
  registerArtifactRoutes(
    (key, handle) => {
      handlers.set(key, handle as AddressHandler);
    },
    {
      storage: async () => artifactCtx,
      mutateExternalStorage: filesDeps.mutateExternalStorage,
      removeArtifact: (owner, id, expected) =>
        artifacts.removeArtifact(
          {
            artifacts: artifactCtx,
            mutateExternalStorage: (work) => work(),
            deliverPlatformNote: async (owner, text) => {
              delivered.push([owner, text]);
            },
          },
          owner,
          id,
          expected,
        ),
    },
  );
  registerPluginRoutes(
    router,
    {
      address: async (key, request) =>
        handlers.get(key)!(request(new AbortController().signal)),
    },
    services,
  );
  const sink = { write: () => {} };
  const backendKeys = new BackendKeys(paths.DATA_DIR);
  const loopbackToken = await publishLoopbackToken(paths.DATA_DIR, 0);
  const handler = composeApp({
    router,
    logger: logger("http", sink),
    summaryInterval: 0,
    auth: requestAuth({
      owner: new OwnerAuth({
        authFile: join(paths.DATA_DIR, "auth.json"),
        env: {},
        displayName: "Recurse",
      }),
      service: new ServiceAuth({
        principalsFile: join(paths.DATA_DIR, "principals.json"),
        tokenFile: null,
      }),
      backendKeys,
      loopbackToken,
      serviceOwns: async () => false,
      logger: logger("web", sink),
    }),
  });
  const running = startServer({ handler, logger: logger("web", sink) });
  return {
    running,
    async get(path) {
      return normalise(
        await exchange(running.port, requestBytes({ method: "GET", path })),
        "GET",
      );
    },
    async dispose() {
      await running.close();
      await retireTemp(root);
    },
    root,
    ...services,
    backendKeys,
    loopbackToken,
  };
}
