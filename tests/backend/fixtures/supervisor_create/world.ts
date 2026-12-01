// The SupervisorCreate world the create tests and their crash child share.
import { Cancelled, TaskSet } from "../../../../src/utils/tasks";
import {
  SpawnWorkdir,
  SupervisorCreate,
  type CreateDeps,
} from "../../../../src/agents/supervisor";
import { TreeLifecycleBusy } from "../../../../src/agents/lifecycle/mutation_guard";
import {
  RuntimeLogger,
  type RuntimeLogRecord,
} from "../../../../src/observability/runtime_logging";
import { buildWorld, counter } from "../agent_node/world";

type Json = any;
export const WALL = 1_700_000_000.0;

export function createWorld(
  root: string,
  options: { lifecycleBusy?: () => boolean; storeWorkerUrl?: string } = {},
) {
  const calls: Json[] = [];
  const guardModes: unknown[] = [];
  const world = buildWorld({
    root,
    clock: { mono: 1000.0, wall: WALL },
    storeIds: counter("s", 3),
    sink: { write: () => {} },
    scheduler: null,
    storeWorkerUrl: options.storeWorkerUrl,
  });
  const logs: Json[] = [];
  const log = new RuntimeLogger(
    "recurse.agents",
    {
      write: (record: RuntimeLogRecord) =>
        logs.push([
          record.level,
          record.message,
          record.conversation_id === "-" ? null : record.conversation_id,
        ]),
    } as never,
    10,
  );
  let keyN = 0;
  const bumps = { n: 0 };
  const sleeps: number[] = [];
  const deps: CreateDeps = {
    tasks: new TaskSet(() => {}),
    conversations: world.conversations,
    configActions: world.configActions,
    serviceBindings: world.serviceBindings,
    nodes: world.nodes,
    lifecycle: {
      guard: async (_site, _cid, fn, o) => {
        guardModes.push(o?.nonblocking);
        if (options.lifecycleBusy?.())
          throw new TreeLifecycleBusy("tree lifecycle is busy in this process");
        return fn({} as never, null);
      },
      guardAsync: async (_site, _cid, fn) => fn({} as never, null),
    } as CreateDeps["lifecycle"],
    config: world.config,
    importFinalized: () => true,
    spawnWorkdir: new SpawnWorkdir(root, async () => "/spawn"),
    drafts: {
      claimAttachmentDraft: async (token, cid) => {
        calls.push(["draft_claim", token, cid]);
        if (token === "draft-bad")
          throw Object.assign(new Error("attachment draft not found"), {
            name: "ValueError",
          });
      },
      transferAttachmentDraft: async (token, conv) => {
        calls.push(["draft_transfer", token, conv.id]);
        if (token === "draft-late")
          throw Object.assign(new Error("attachment draft transfer failed"), {
            name: "ValueError",
          });
      },
    },
    agentTemp: {
      safeRemoveTempKey: async () => true,
      newAgentTempKey: async () => `20240101-k${++keyN}`,
      ensureAgentTemp: async (conv, o = {}) => {
        calls.push(["ensure_temp", conv.id, conv.tmp_key, o.persist ?? true]);
        return "/tmp/none";
      },
    },
    bumpTreeTopology: () => void bumps.n++,
    log,
    deliverPlatformNote: async () => null,
    now: () => WALL,
    sleep: async (seconds, signal) => {
      sleeps.push(seconds);
      if (signal.aborted) throw new Cancelled();
    },
  };
  const create = new SupervisorCreate(deps);
  return {
    guardModes,
    root,
    world,
    create,
    calls,
    logs,
    bumps,
    deps,
    sleeps,
  };
}
