// Record a model's steps in its real tests; `everystate conform` checks each trace.
// Usage: bun tests/dev/model_trace.ts MODEL EVERYSTATE SCRATCH [--recorded DIR]
// Fails on a nonconforming trace, a logged action no trace contains, or a
// negative control that conforms.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { modelActions } from "../checks/model_steps.ts";
import { usableCpus } from "../../src/extensions/plugins/search/usable_cpus.ts";

type Step = {
  action: string;
  params?: unknown[] | Record<string, unknown>;
  placed?: string[];
  sha?: string;
  hookBase?: string;
  state?: Record<string, unknown>;
};
interface Translated {
  lines: object[];
  constants: string;
  /** CONSTRAINT predicates that leave out unlogged steps the trace can't need. */
  constraint?: string;
  /** Definitions of a module extending the spec, for `<-` overrides. */
  module?: string;
}
interface Traced {
  spec: string;
  hidden: number;
  invariants: string;
  record: (dir: string) => Promise<void>;
  translate: (steps: Step[], spec: string) => Translated;
  closed?: [open: string, close: string][];
  /** Joins an instance's per-process traces, by last write, with this action. */
  restart?: string;
  negative?: { name: string; record: (dir: string) => Promise<void> };
}

const [model, checker, scratch, flag, recorded] = process.argv.slice(2);
if (
  !model ||
  !checker ||
  !scratch ||
  (flag && (flag !== "--recorded" || !recorded))
)
  throw new Error(
    "usage: model_trace.ts MODEL EVERYSTATE SCRATCH [--recorded DIR]",
  );
const root = resolve(import.meta.dir, "../..");

async function run(name: string, command: string[], env: object) {
  const started = performance.now();
  const child = Bun.spawn(command, {
    cwd: root,
    env: { ...process.env, ...env },
    stdout: "inherit",
    stderr: "inherit",
  });
  if (await child.exited)
    throw new Error(`${name} failed: exit=${child.exitCode}`);
  console.log(`${name}: ${((performance.now() - started) / 1000).toFixed(1)}s`);
}

function ordinals() {
  const keys = new Map<unknown, number>();
  const ordinal = (key: unknown) => {
    if (!keys.has(key)) keys.set(key, keys.size + 1);
    return keys.get(key)!;
  };
  const set = () =>
    `{${[...Array(Math.max(1, keys.size)).keys()].map((i) => i + 1).join(", ")}}`;
  return { ordinal, set };
}

function joinDocumentSaves(source: string, output: string) {
  const requests = new Map<unknown, Step[]>();
  const browsers = new Map<string, Step[]>();
  for (const file of readdirSync(source)) {
    const steps = readFileSync(join(source, file), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Step);
    if (file.startsWith("browser-")) browsers.set(file, steps);
    else
      for (const step of steps) {
        if (!Array.isArray(step.params))
          throw Error(`Unexpected server step: ${step.action}`);
        const key = step.params[0];
        if (!requests.has(key)) requests.set(key, []);
        requests.get(key)!.push(step);
      }
  }
  for (const [file, steps] of browsers) {
    const lines: Step[] = [];
    let key: unknown, head: string | undefined;
    const observe = (sha?: string) => {
      if (head && head !== sha)
        lines.push(
          { action: "HookRead", sha, hookBase: head },
          { action: "HookPublish", sha },
        );
      head = sha;
    };
    for (const { action, params } of steps) {
      const [, value, base] = Array.isArray(params) ? params : [];
      if (typeof base === "string") head ??= base;
      if (action === "SendSave") key = value;
      if (action === "ApplyRemote") observe(String(value));
      if (action === "ApplyResult" || action === "ShowConflict") {
        const request = requests.get(key);
        if (!request) throw Error(`No HTTP trace for ${action}`);
        for (const step of request) {
          if (step.action === "SaveMerge") observe(step.sha);
          if (step.action === "SaveAdvance" && step.sha) head = step.sha;
          if (step.action === "SaveBlocked") {
            lines.push({ ...step, params: [1] });
            observe(request.findLast((s) => s.action === "SaveMerge")?.sha);
          } else lines.push({ ...step, params: [1] });
        }
        requests.delete(key);
      }
      lines.push({ action, params: [1] });
    }
    writeFileSync(
      join(output, file),
      lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
    );
  }
  if (requests.size) throw Error("Unmatched document save traces");
}

const MODELS: Record<string, Traced> = {
  ArtifactEdit: {
    spec: "specs/tla/artifact/ArtifactEdit.tla",
    hidden: 0,
    invariants:
      "NoLostEdit NoDoubleApply NoSilentOverwrite AgentWorkKept RestoreIsNewVersion PublishedForward ReadersSeeWholeVersions DraftReachable DiscardNotCommitted",
    async record(dir) {
      await run(
        "HTTP document saves and hook publications",
        [
          "bun",
          "test",
          "--timeout",
          "30000",
          "tests/backend/artifact_edit.test.ts",
          "-t",
          "document saves merge, retain conflicts and recover interrupted publication",
        ],
        { RECURSE_MODEL_TRACE_DIR: dir },
      );
      const browser = join(dir, "browser");
      await run("web build", ["bun", "run", "build"], {});
      await run(
        "browser document editing",
        ["bun", "tests/mobile_browser/test_docs_editor.ts"],
        { RECURSE_MODEL_TRACE_DIR: browser },
      );
      joinDocumentSaves(
        join(browser, "ArtifactEdit"),
        join(dir, "ArtifactEdit"),
      );
    },
    translate(steps) {
      const browser = steps.some(
        (step) => step.action === "Type" || step.action === "ApplyRemote",
      );
      // An interrupted request reloads that tab; a completed retry lost its reply.
      const editors = ordinals(),
        versions = ordinals();
      const last = new Map<number, string>();
      const lines: object[] = [];
      let dirty = false,
        writes = 0;
      for (const { action, params, sha, hookBase } of steps) {
        const base = hookBase && versions.ordinal(hookBase);
        const version = sha && versions.ordinal(sha);
        if (action === "SaveBlocked" || (action === "HookRead" && !dirty)) {
          lines.push({ action: "AgentWrite" });
          writes++;
          dirty = true;
        }
        if (action === "HookRead") {
          lines.push({ action: "AgentCommit" });
          dirty = false;
        }
        if (!Array.isArray(params)) {
          lines.push({
            action,
            state: {
              s: {
                [action === "HookRead" ? "hook" : "pub"]: version,
                ...(base && { hookBase: base }),
                "...": 0,
              },
            },
          });
          continue;
        }
        if (action === "Restore") {
          lines.push({
            action,
            params: [versions.ordinal(params[0])],
            state: { s: { pub: version, restore: version, "...": 0 } },
          });
          continue;
        }
        const e = editors.ordinal(params[0]);
        const previous = last.get(e);
        if (action === "SaveBegin") {
          if (!previous && !browser)
            lines.push(
              { action: "Type", params: [e] },
              { action: "SendSave", params: [e] },
            );
          else if (
            !browser ||
            previous === "SaveBlocked" ||
            previous === "Reload"
          ) {
            if (!browser && previous !== "SaveBlocked")
              lines.push({
                action: previous === "SaveAdvance" ? "Reload" : "LostReply",
                params: [e],
              });
            lines.push({ action: "Retry", params: [e] });
          }
        }
        last.set(e, action);
        const observed =
          action === "SavePublish"
            ? { pub: version }
            : { tabs: { [e]: { v: version, "...": 0 }, "...": 0 } };
        lines.push({
          action,
          params: [e],
          ...(version && { state: { s: { ...observed, "...": 0 } } }),
        });
      }
      return {
        lines,
        constants: [
          `  Tabs = ${last.size}`,
          `  Edits = ${browser ? steps.filter((s) => s.action === "Type").length : last.size}`,
          `  AgentEdits = ${writes}`,
          `  CanRestore = ${steps.some((step) => step.action === "Restore") ? "TRUE" : "FALSE"}`,
          `  Faults = ${steps.length}`,
          '  Bug = "none"',
        ].join("\n"),
      };
    },
  },
  AgentOwner: {
    spec: "specs/tla/owner/AgentOwner.tla",
    restart: "Crash",
    hidden: 0,
    invariants:
      "TypeOK OneOpenStore OpenStoreIsLive NothingAfterDelete NoMessageLost NoMessageTwice StopHolds",
    async record(dir) {
      await run(
        "agent close, retry and clear",
        [
          "bun",
          "test",
          "--timeout",
          "30000",
          "tests/backend/durable_host.test.ts",
          "tests/backend/durable_deliver.test.ts",
          "tests/backend/durable_open_phases.test.ts",
          "tests/backend/web_app.test.ts",
          "tests/backend/durable_restart.test.ts",
          "tests/backend/tree_lifecycle.test.ts",
          "-t",
          "Stop during startup|rotation write retry|stall logs identify overlapping open phases|unfinished open closes|a failed clear close keeps|retire joins an idle close|concurrent rotation checks|during the replacement open|retire keeps the storage|deletion pauses on a damaged task page",
        ],
        { RECURSE_MODEL_TRACE_DIR: dir },
      );
    },
    translate(steps) {
      const lines: Step[] = [];
      let messages = 0,
        queued = 0,
        stopping = false;
      for (const { action } of steps) {
        if (action === "AskShutdown") {
          if (queued && steps.some((step) => step.action === "AskStop")) {
            lines.push({ action: "Promote", params: [1] });
            queued--;
          }
          stopping = true;
        }
        if (stopping && (action === "OpenStart" || action === "AskDelete")) {
          lines.push({ action: "Exit" }, { action: "Restart" });
          stopping = false;
        }
        const send = action === "SendCommit" || action === "SendHold";
        if (send) lines.push({ action: "AskSend", params: [++messages] });
        if (action === "ClearRequest") lines.push({ action: "AskClear" });
        if (action === "IdleClose") lines.push({ action: "IdleTimer" });
        if (send || action === "ClearRequest" || action === "IdleClose")
          lines.push({ action: "LineReady" });
        if (action === "SendCommit" || action === "SubmitHeld") queued++;
        if (action === "ClearCheck") {
          while (queued > 0) {
            lines.push(
              { action: "Promote", params: [1] },
              { action: "RunEnd", params: [1] },
            );
            queued--;
          }
        }
        lines.push({ action });
        if (send) lines.push({ action: "SendAnswer" });
      }
      return {
        lines,
        constants: [
          `  Msgs = {${Array.from({ length: messages }, (_, i) => i + 1).join(",")}}`,
          "  Clears = 1",
          "  Crashes = 1",
          "  Fails = 3",
          "  Hangs = TRUE",
          "  CanStop = TRUE",
          "  CanDelete = TRUE",
          "  RepeatShutdown = TRUE",
          "  CanIdle = TRUE",
          "  CanBreak = TRUE",
          "  Demand = TRUE",
          "  RetryAcrossClear = FALSE",
          '  Bug = "none"',
        ].join("\n"),
      };
    },
    negative: {
      name: "B1: reopen after a failed clear close without retrying it",
      async record(dir) {
        const lines = [
          "OpenStart",
          "OpenPrepare",
          "OpenAttach",
          "OpenReady",
          "ClearRequest",
          "ClearCheck",
          "ClearStart",
          "CloseFails",
          "OpenStart",
        ];
        mkdirSync(join(dir, "AgentOwner"), { recursive: true });
        writeFileSync(
          join(dir, "AgentOwner", "lost.jsonl"),
          lines.map((action) => JSON.stringify({ action })).join("\n"),
        );
      },
    },
  },
  AgentTree: {
    spec: "specs/tla/tree/AgentTree.tla",
    hidden: 0,
    invariants:
      "TypeOK MutualExclusion BusyOnlyIfHeld CloseBeforeRelease TokenOwnership NoCycle NoOrphan MovedOutSurvives QuotaRespected",
    async record(dir) {
      await run(
        "backend create, move, delete and admission tests",
        [
          "bun",
          "test",
          "--timeout",
          "30000",
          "tests/backend/mutation_guard.test.ts",
          "tests/backend/tree_lifecycle.test.ts",
          "tests/backend/http_conversations.test.ts",
          "tests/backend/subagent.test.ts",
          "-t",
          "work spawned inside a hold|real lifecycle flocks|being deleted|FI-1|consumer seams|concurrent user creates|cannot exceed the service quota|subagent move returns",
        ],
        { RECURSE_MODEL_TRACE_DIR: dir },
      );
    },
    translate(steps) {
      const agents = ordinals();
      const callers = ordinals();
      const jobs = ordinals();
      let limit: unknown = null;
      const lines = steps.map((step) => {
        const { action, params } = step;
        limit = (step as { limit?: unknown }).limit ?? limit;
        if (Array.isArray(params))
          return { action, params: params.map(callers.ordinal) };
        const named = Object.fromEntries(
          Object.entries(params ?? {}).map(([key, value]) => [
            key,
            key === "p"
              ? callers.ordinal(value)
              : key === "j"
                ? jobs.ordinal(value)
                : value === null
                  ? 0
                  : agents.ordinal(value),
          ]),
        );
        return Object.keys(named).length
          ? { action, params: named }
          : { action };
      });
      const count = agents.set().split(",").length;
      return {
        lines,
        constants: [
          '  Bug = "none"',
          `  Agents = ${agents.set()}`,
          `  Callers = ${callers.set()}`,
          `  Reapers = ${jobs.set()}`,
          `  Quota = ${typeof limit === "number" ? limit : count}`,
          "  Contention = TRUE",
          "  Bounded = FALSE",
          "  None = None",
          "  External = External",
        ].join("\n"),
      };
    },
  },
  ConversationRun: {
    spec: "specs/tla/conversation/ConversationRun.tla",
    hidden: 3,
    invariants:
      "SingleDelivery MessageAccounted AdmissionOrder RetryKeepsRun WithdrawnNeverPlaced BeforeExpiry WaitingWarms CancellationFinal MinimumRequired OwnTurnFinished InputQueueEmpty WarmingWaitsForTree SwitchesIndependent DeadlineRespected CurrentCapture NoDoubleExpiry DotMatches ShownCurrent SendsNeverWaitForCache ReplyUnreadUntilSeen AckCoversOnlySeenReplies",
    async record(dir) {
      const env = { RECURSE_MODEL_TRACE_DIR: dir };
      await run("web build", ["bun", "run", "build"], {});
      await run(
        "backend send, cache and unread tests",
        [
          "bun",
          "test",
          "--timeout",
          "30000",
          "tests/backend/api_v1_messages.test.ts",
          "tests/backend/durable_interrupt.test.ts",
          "tests/backend/durable_deliver.test.ts",
          "tests/backend/durable_cache_warm.test.ts",
          "tests/backend/push_notifications.test.ts",
        ],
        env,
      );
      await run(
        "browser send and unread groups",
        ["bun", "tests/mobile_browser/index.ts", "composer", "sidebar"],
        env,
      );
    },
    translate(steps) {
      const { ordinal, set } = ordinals();
      let delivered = 0;
      const lines = steps.map(({ action, params, placed, state }) => {
        const entries = placed?.map((key) => [++delivered, ordinal(key)]);
        const s = entries && {
          delivered: { ...Object.fromEntries(entries), "...": 0 },
          "...": 0,
        };
        return {
          action,
          ...(params && { params: (params as string[]).map(ordinal) }),
          ...((s || state) && { state: { ...state, ...(s && { s }) } }),
        };
      });
      const count = (...actions: string[]) =>
        steps.filter(({ action }) => actions.includes(action)).length;
      const views = count("Open", "Leave", "Serve", "Teardown", "Judge");
      const caching = count("Capture", "DispatchCompact", "Replay");
      const overlap = (start: string, end: string) => {
        let open = 0;
        let low = 0;
        let high = 0;
        for (const { action } of steps) {
          open += action === start ? 1 : action === end ? -1 : 0;
          low = Math.min(low, open);
          high = Math.max(high, open);
        }
        return high - low;
      };
      return {
        lines,
        constants: [
          '  Bug = "none"',
          `  Messages = ${set()}`,
          `  Devices = ${views ? "{d1}" : "{}"}`,
          `  MaxOpens = ${Math.max(overlap("Serve", "Teardown"), overlap("Open", "Leave") + 1)}`,
          `  Caching = ${caching ? "TRUE" : "FALSE"}`,
          "  Bounded = FALSE",
        ].join("\n"),
        constraint: [
          "NoTreeReads",
          ...(count("Save") ? [] : ["OneSaved"]),
          ...(count("Open", "Leave", "Serve", "Teardown") ? [] : ["NoStreams"]),
        ].join(" "),
      };
    },
  },
  RemoteRelay: {
    spec: "specs/tla/relay/RemoteRelay.tla",
    hidden: 0,
    invariants:
      "TypeOK SingleDelivery NoPrematureLoss PauseOnlyIdle NoPollingWake NoAutomaticWhileRevoked RevocationOwnership",
    async record(dir) {
      await run(
        "remote send and idle tests",
        [
          "bun",
          "test",
          "--timeout",
          "30000",
          "tests/backend/remote_send.test.ts",
          "tests/backend/remote_idle.test.ts",
        ],
        { RECURSE_MODEL_TRACE_DIR: dir },
      );
    },
    translate(steps) {
      const ids = (...actions: string[]) =>
        steps
          .filter(({ action }) => actions.includes(action))
          .map(({ params }) => (params as { m: string }).m);
      const back = new Set(
        ids("Queue", "Claim", "Result", "Unconfirm", "Drop"),
      );
      const out = new Set(ids("Submit", "Accept").filter((m) => !back.has(m)));
      const messages = ordinals();
      const ops = ordinals();
      for (const m of out) messages.ordinal(m);
      const lines = steps.map(({ action, params }) => {
        const named = { ...(params as Record<string, unknown>) };
        if ("m" in named) named.m = messages.ordinal(named.m);
        if ("o" in named) named.o = ops.ordinal(named.o);
        return Object.keys(named).length
          ? { action, params: named }
          : { action };
      });
      const all = messages.set().slice(1, -1).split(", ").map(Number);
      const range = (from: number, to: number) =>
        `{${all.filter((n) => n > from && n <= to).join(", ")}}`;
      const count = (action: string) =>
        steps.filter((step) => step.action === action).length;
      return {
        lines,
        constants: [
          `  Out = ${range(0, out.size)}`,
          `  Back = ${range(out.size, all.length)}`,
          `  Ops = ${count("Explicit") ? ops.set() : "{}"}`,
          '  Bug = "none"',
          `  MaxRetries = ${count("Retry")}`,
          `  MaxRevocations = ${count("Revoke")}`,
          `  MaxLoads = ${count("Load")}`,
        ].join("\n"),
      };
    },
  },
  ShellHandoff: {
    spec: "specs/tla/shell/ShellHandoff.tla",
    hidden: 0,
    invariants:
      "TypeOK OutputRetained LiveTracked HandoffSettled CompletionResponsibility TaskOwnsGroup",
    restart: "Crash",
    async record(dir) {
      const env = { RECURSE_MODEL_TRACE_DIR: dir };
      await run(
        "shell completion, monitor, stop, eviction and SIGKILL tests",
        [
          "bun",
          "test",
          "--timeout",
          "30000",
          "tests/extensions/core/shells/durable.test.ts",
          "tests/extensions/core/shells/recovery.test.ts",
          "-t",
          "wakes the idle conversation exactly once|a monitor delivers output lines|stop processes then stops them|posted exactly once when the host dies|recorded with current-owner die|sends TERM, then KILLs|eviction removes old terminated records|programs a command leaves running",
        ],
        env,
      );
      await run(
        "server killed with a running background shell",
        [
          "bun",
          "test",
          "--timeout",
          "30000",
          "tests/backend/durable_restart.test.ts",
          "-t",
          "a server killed with a running background shell",
        ],
        env,
      );
    },
    translate(steps) {
      let readers = 0;
      let most = 1;
      for (const { action } of steps) {
        readers += action === "BeginRead" ? 1 : action === "EndRead" ? -1 : 0;
        most = Math.max(most, readers);
      }
      return {
        lines: steps.map(({ action, params }) =>
          params ? { action, params } : { action },
        ),
        constants: [
          "  ReadPinBug = FALSE",
          "  FlushBug = FALSE",
          "  CompletionHandoffBug = FALSE",
          "  UntrackedBug = FALSE",
          `  MaxReaders = ${most}`,
        ].join("\n"),
      };
    },
  },
  ViewportHolds: {
    spec: "specs/tla/viewport/ViewportHolds.tla",
    hidden: 0,
    invariants:
      "HoldKept ReaderWins OneHold JumpEnds JumpLands NaturalFollow PendingBottom",
    async record(dir) {
      await run("web build", ["bun", "run", "build"], {});
      await run(
        "browser thread scrolling groups",
        [
          "bun",
          "tests/mobile_browser/index.ts",
          "compact-rows",
          "provider-replay",
          "thread-focus",
        ],
        { RECURSE_MODEL_TRACE_DIR: dir },
      );
    },
    translate: (steps) => ({
      lines: steps.map(({ action }) => ({ action })),
      constants: '  Bug = "none"',
    }),
  },
  Permissions: {
    spec: "specs/tla/permissions/Permissions.tla",
    hidden: 0,
    invariants:
      "TypeOK OnlyUserWidens ToolsAllowed MessagesAllowed SubagentsAllowed EditorsAllowed MoversAllowed DeletesAllowed",
    async record(dir) {
      await run(
        "permission set route tests",
        [
          "bun",
          "test",
          "--timeout",
          "120000",
          "tests/backend/permission_sets.test.ts",
        ],
        { RECURSE_MODEL_TRACE_DIR: dir },
      );
    },
    translate(logged) {
      // tool_search only loads a tool that a set allows, so sets never name it.
      const steps = logged.filter(
        ({ action, params }) =>
          action !== "ToolCall" ||
          (params as unknown[] | undefined)?.[1] !== "tool_search",
      );
      type Logged = {
        tools: string[] | null;
        environments: string[] | null;
        messages: string | null;
        subagents: "none" | { maxEffort?: number } | null;
        settings: string[];
      } | null;
      const agents = ordinals();
      const id = (value: unknown) =>
        value === null || value === undefined ? 0 : agents.ordinal(value);
      const tools = new Set(["bash", "settings"]);
      const environments = new Set(["local"]);
      const names = new Set<string>();
      const sets = (value: unknown): value is Logged & object =>
        typeof value === "object" && value !== null && "messages" in value;
      for (const { action, params, state } of steps) {
        const perm = (state as { perm?: Record<string, unknown> } | undefined)
          ?.perm;
        const list = [
          ...((params ?? []) as unknown[]),
          ...Object.values(perm ?? {}),
        ];
        if (action === "ToolCall") {
          tools.add(String(list[1]));
          environments.add(String(list[2]));
        }
        for (const value of list)
          if (sets(value)) {
            for (const tool of value.tools ?? []) tools.add(tool);
            for (const environment of value.environments ?? [])
              environments.add(environment);
          }
        const name = {
          EditDefinition: 1,
          SetDefault: 1,
          UserCreate: 2,
          AgentCreate: 3,
        }[action];
        if (name !== undefined && typeof list[name] === "string")
          names.add(list[name] as string);
      }
      for (const name of ["permissive", "custom", "default"])
        names.delete(name);
      names.add("read-only");
      const set = (value: Logged) => ({
        tools: value?.tools ?? [...tools],
        environments: value?.environments ?? [...environments],
        messages:
          ["family", "tree", "all"].indexOf(value?.messages ?? "all") + 1,
        sub:
          value?.subagents === "none" ? 0 : (value?.subagents?.maxEffort ?? 6),
        settings: value?.settings ?? ["permissions"],
      });
      const lines = steps.map(({ action, params, state }) => {
        const list = [...((params ?? []) as unknown[])];
        const at =
          {
            EditDefinition: [0],
            SetDefault: [0],
            UserCreate: [0, 1],
            AgentCreate: [0, 1, 2],
            ToolCall: [0],
            Message: [0, 1],
            Delete: [0, 1],
            Move: [0, 1, 2],
            Revive: [0, 1, 2],
            Reap: [0],
            UserChange: [0],
          }[action] ?? [];
        for (const index of at) list[index] = id(list[index]);
        if (action === "EditDefinition") list[2] = set(list[2] as Logged);
        if (action === "UserChange") list[1] = set(list[1] as Logged);
        if (action === "UserCreate") list[3] = set(list[3] as Logged);
        if (action === "AgentCreate") {
          list[4] = set(list[4] as Logged);
          list[5] = list[5] ?? 6;
        }
        const perm = (state as { perm?: Record<string, unknown> } | undefined)
          ?.perm;
        return {
          action,
          params: list,
          ...(perm && {
            state: {
              perm: Object.fromEntries(
                Object.entries(perm).map(([key, value]) =>
                  key === "..."
                    ? [key, value]
                    : [String(id(key)), set(value as Logged)],
                ),
              ),
            },
          }),
        };
      });
      const tla = (values: unknown[]) =>
        `{${values.map((value) => JSON.stringify(value)).join(", ")}}`;
      const record = (x: ReturnType<typeof set>) =>
        `[tools |-> ${tla(x.tools)}, environments |-> ${tla(x.environments)}, messages |-> ${x.messages}, sub |-> ${x.sub}, settings |-> ${tla(x.settings)}]`;
      const catalog = new Set<string>(["ReadOnly"]);
      for (const { action, params } of lines) {
        const at = {
          EditDefinition: 2,
          UserChange: 1,
          UserCreate: 3,
          AgentCreate: 4,
        }[action];
        const value = at === undefined ? undefined : params[at];
        if (
          !value ||
          (action !== "EditDefinition" &&
            action !== "UserChange" &&
            params[action === "AgentCreate" ? 3 : 2] !== "custom")
        )
          continue;
        catalog.add(record(value as ReturnType<typeof set>));
      }
      // Trying every value of every parameter on each line takes minutes, so
      // Next tries only those a logged step names.
      const tried = lines.map(({ params }) => {
        const of = (type: string) =>
          tla(params.filter((value) => typeof value === type));
        const values = params.filter(sets) as unknown[] as ReturnType<
          typeof set
        >[];
        return `Steps(${of("number")}, ${of("string")}, {${values.map(record).join(", ")}})`;
      });
      return {
        lines,
        module: `TraceCatalog == {${[...catalog].join(",\n  ")}}\nTraceNext ==\n  \\/ ${[...new Set(tried)].join("\n  \\/ ")}`,
        constants: [
          '  Bug = "none"',
          "  Catalog <- TraceCatalog",
          "  Next <- TraceNext",
          `  Agents = ${agents.set()}`,
          `  Tools = {${[...tools].map((tool) => JSON.stringify(tool)).join(", ")}}`,
          `  Environments = {${[...environments].map((environment) => JSON.stringify(environment)).join(", ")}}`,
          "  MaxEffort = 6",
          `  Names = {${[...names].map((name) => JSON.stringify(name)).join(", ")}}`,
          "  Bounded = FALSE",
        ].join("\n"),
      };
    },
    negative: {
      name: "a tool call outside the agent's set",
      async record(dir) {
        const limited = { tools: ["read"], messages: null, settings: [] };
        const lines = [
          { action: "UserCreate", params: ["a", null, "custom", limited] },
          { action: "ToolCall", params: ["a", "read", "local"] },
          { action: "ToolCall", params: ["a", "bash", "local"] },
        ];
        mkdirSync(join(dir, "Permissions"), { recursive: true });
        writeFileSync(
          join(dir, "Permissions", "permissions.jsonl"),
          lines.map((line) => JSON.stringify(line)).join("\n"),
        );
      },
    },
  },
  StoreLifecycle: {
    spec: "specs/tla/StoreLifecycle.tla",
    hidden: 0,
    invariants:
      "TypeOK NoReadMoved NoLostCommit SingleOwnerPerPath OwnerConnectionCurrent RotationClosed NoNativeRenameCrash",
    async record(dir) {
      await run(
        "backend store tests",
        [
          "bun",
          "test",
          "--timeout",
          "20000",
          "tests/backend/durable_deliver.test.ts",
          "tests/backend/agent_archive.test.ts",
          "tests/backend/message_search_fuzz.test.ts",
          "-t",
          "view session identity follows|a failed archive|drains cold readers before deletion|archive expiry waits|message search catches missed commits",
        ],
        { RECURSE_MODEL_TRACE_DIR: dir },
      );
    },
    closed: [
      ["AdmitRead", "ReleaseRead"],
      ["BeginRotation", "EndRotation"],
    ],
    translate(steps, spec) {
      const { ordinal, set } = ordinals();
      const signatures = new Map(
        [...spec.matchAll(/^(\w+)\(([^)]*)\)\s*==/gm)].map((match) => [
          match[1]!,
          match[2]!.split(",").map((name) => name.trim()),
        ]),
      );
      const count = (...actions: string[]) =>
        Math.max(
          1,
          steps.filter((step) => actions.includes(step.action)).length,
        );
      const lines = steps.map(({ action, params }) => {
        const named = { ...(params as Record<string, unknown>) };
        if (signatures.get(action)?.includes("s")) named.s = "a";
        if (named.r !== undefined) named.r = ordinal(named.r);
        return Object.keys(named).length
          ? { action, params: named }
          : { action };
      });
      return {
        lines,
        constants: [
          "  Stores = {a}",
          "  ColdViewBug = FALSE",
          "  SearchFenceBug = FALSE",
          "  Exclusive = TRUE",
          `  Writes = ${count("Commit")}`,
          `  Rotations = ${count("Rename", "Retire")}`,
          `  ReaderIds = ${set()}`,
        ].join("\n"),
      };
    },
    negative: {
      name: "rename with an open SQLite reader",
      record: (dir) =>
        run(
          "store bug fixture",
          ["bun", "tests/dev/rotation_bug.ts", join(dir, "..", "bug-store")],
          { RECURSE_MODEL_TRACE_DIR: dir },
        ),
    },
  },
};

const workers = Math.max(1, Math.floor((await usableCpus()) / 2));
const traced = MODELS[model];
if (!traced) throw new Error(`no trace check for ${model}`);
const spec = readFileSync(join(root, traced.spec), "utf8");
const checks = mkdtempSync(join(scratch, `model-trace-${model}.`));
writeFileSync(join(checks, `${model}.tla`), spec);

async function conform(dir: string) {
  const folder = join(dir, model!);
  const files = readdirSync(folder).filter((name) => name.endsWith(".jsonl"));
  const instances = new Map<string, string[]>();
  for (const file of files) {
    const key = traced!.restart ? file.replace(/\.\d+\.jsonl$/, "") : file;
    instances.set(key, [...(instances.get(key) ?? []), file]);
  }
  const traces = [...instances.keys()];
  const seen = new Set<string>();
  const failures: { status: number; text: string }[] = [];
  const pending: Array<() => Promise<void>> = [];
  for (const [name, parts] of instances) {
    const read = (file: string) =>
      readFileSync(join(folder, file), "utf8")
        .trim()
        .split("\n")
        .map((text) => JSON.parse(text) as Step);
    const steps = parts
      .sort(
        (a, b) =>
          statSync(join(folder, a)).mtimeMs - statSync(join(folder, b)).mtimeMs,
      )
      .flatMap((file, index) =>
        index ? [{ action: traced!.restart! }, ...read(file)] : read(file),
      );
    for (const { action } of steps) seen.add(action);
    const tally = (action: string) =>
      steps.filter((step) => step.action === action).length;
    for (const [open, close] of traced!.closed ?? [])
      if (tally(open) !== tally(close))
        failures.push({
          status: -1,
          text: `${name}: ${tally(open)} ${open} but ${tally(close)} ${close} at the end`,
        });
    const { lines, constants, constraint, module } = traced!.translate(
      steps,
      spec,
    );
    const root = module ? `${model}Trace${pending.length}` : model;
    if (module)
      writeFileSync(
        join(checks, `${root}.tla`),
        `---- MODULE ${root} ----\nEXTENDS ${model}\n${module}\n====\n`,
      );
    const base = name.replace(/\.jsonl$/, "");
    const trace = join(checks, `${base}.jsonl`);
    writeFileSync(
      trace,
      `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
    );
    writeFileSync(
      join(checks, `${base}.cfg`),
      `SPECIFICATION Spec\nCONSTANTS\n${constants}\nINVARIANTS ${traced!.invariants}\n${constraint ? `CONSTRAINT ${constraint}\n` : ""}`,
    );
    pending.push(async () => {
      const child = Bun.spawn(
        [
          checker!,
          "conform",
          "-hidden",
          String(traced!.hidden),
          "-config",
          `${base}.cfg`,
          "-trace",
          trace,
          `${root}.tla`,
        ],
        { cwd: checks, stdout: "pipe", stderr: "pipe" },
      );
      const output =
        (await new Response(child.stdout).text()) +
        (await new Response(child.stderr).text());
      const status = await child.exited;
      if (status !== 0)
        failures.push({ status, text: `${name} (exit ${status}):\n${output}` });
    });
  }
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(workers, pending.length) }, async () => {
      while (next < pending.length) await pending[next++]!();
    }),
  );
  return { traces, seen, failures };
}

let dir = recorded ? resolve(recorded) : join(scratch, "model-trace");
if (!recorded) {
  mkdirSync(dir, { recursive: true });
  dir = mkdtempSync(join(dir, `${model}.`));
  await traced.record(join(dir, "real"));
}
const { traces, seen, failures } = await conform(join(dir, "real"));
const { logged } = modelActions(spec);
const missing = logged.filter((action) => !seen.has(action));
console.log(
  `${model}: ${traces.length} traces, ${traces.length - failures.length} conform; recorded in ${dir}`,
);
for (const failure of failures) console.error(failure.text);
if (missing.length)
  console.error(
    `${model}: no recorded trace has these actions; add a test that takes them: ${missing.join(", ")}`,
  );
let control = true;
if (traced.negative) {
  if (!recorded) await traced.negative.record(join(dir, "negative"));
  const negative = await conform(join(dir, "negative"));
  control =
    negative.traces.length > 0 &&
    negative.failures.some((failure) => failure.status === 20);
  console.log(
    `${model} negative control (${traced.negative.name}): ${negative.failures.length} of ${negative.traces.length} traces fail conform${control ? "" : " — expected one to exit 20"}`,
  );
  for (const failure of negative.failures) console.log(failure.text);
}
if (failures.length || missing.length || !traces.length || !control)
  process.exit(1);
