// Pi types belong to the server only. Contract declarations run in the page too.
import type { OpenQuestion } from "./shared/conversation_view";
import type { PermissionSet } from "./permissions";
export type { Points } from "./shared/extension_points/points";
import type { Models, Usage } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type {
  AnyTask,
  TaskInspection,
  Task,
  ToolExecutionApi,
  SignalToken,
  CompactionHooks,
  GenerationHooks,
  JsonObject,
  PromptInput,
  PromptSection,
  ToolHooks,
  ToolRegistration,
  ToolExecutionResult,
} from "@earendil-works/pi-durable";

import type { Connection } from "@earendil-works/pi-env";
import type { RecurseEvent } from "./shared/api_v1_schema/events";
import type { Calls, Contract, Part, Plugin } from "./shared/plugin";
export type { Pane } from "./shared/extension_points";
export {
  contract,
  method,
  part,
  type Contract,
  type Calls,
  type Api,
  type PluginWeb,
  type SettingsDetail,
} from "./shared/plugin";
type Fn = (...args: never[]) => unknown;
interface AgentPermissions {
  allowed(): PermissionSet;
  /** Folders it may write in. */
  writable(): Promise<string[]>;
  /** Real destination of a write from the agent's current working directory. */
  destination(path: string): Promise<string>;
  /** What a permission set lists to allow this tool. */
  entryFor(tool: string): string;
  pluginTitle(name: string): string;
  inTree(): boolean;
}
export interface Agent {
  permissions?(): AgentPermissions;
  readonly id: string;
  /** The agent, or the side conversation that shares its tools and prompt. */
  agentOf(conversation: PromptInput["conversationId"]): string;
  /** Label of the environment it works on now. */
  environment(agent: string): string;
}
interface PluginConnection {
  connection: Connection;
  /** Recurse's installation there. */
  install: { bun: string; root: string } | null;
}
export type WorkScope = (label?: string) => Promise<{
  cwd: string;
  env: Record<string, string>;
  environment?: PluginConnection;
}>;
export type VariableChange = {
  /** Its source, such as `plugin:<name>`; see `environmentSources`. */
  hook: string;
  /** Names the source for the safety review. */
  label: string;
  /** For the agent's later bash commands; null removes one. */
  env: Record<string, string | null>;
};

export interface AgentEvent extends Agent {
  signal: AbortSignal;
  /** The agent that owns the session; `id` can be its side conversation. */
  root: string;
  /** Id of the Pi task. */
  task: string;
  environmentName: string;
  /** Working directory, variables and connection, by default where the call runs. */
  scope: WorkScope;
  key(): Promise<{ conversation: string; run: string }>;
}
export const shownEnvironment = (changes: VariableChange[]) =>
  changes.flatMap(({ label, env }) =>
    Object.entries(env).map(([name, value]) => ({ name, value, hook: label })),
  );
export type Start = {
  /** Added before the message that started the run. */
  text?: string;
  /** Variables for its later bash commands. */
  env?: Record<string, string>;
  changes?: VariableChange[];
  /** Names shown as the source of `text`. */
  sources?: string[];
};
type Event<F extends Fn> = (
  event: Parameters<F>[0],
  agent: AgentEvent,
) => ReturnType<F>;
type Execute = ToolRegistration["execute"];
type Result = Awaited<ReturnType<Execute>> | string | Record<string, unknown>;
export const onDemand = (hint: string) => ({ deferred: true, hint }) as const;
type PluginTool = Omit<ToolRegistration, "execute"> & {
  hint?: string;
  execute(...args: Parameters<Execute>): Result | Promise<Result>;
};
export interface BackgroundJob {
  /** What this call does, in the list of running work. */
  label: string;
  /** The kind of work, such as Search. */
  name: string;
  /** Result text after it was cancelled. */
  cancelled: string;
  /** What stopping it does. */
  stop: string;
  run(context: Context): Promise<ToolExecutionResult>;
  process(
    done: Promise<unknown>,
  ): Promise<{ pid: number; exited: Promise<number>; ended?: boolean }>;
}
export interface OpenAgent extends Agent {
  /** Current working directory, variables and connection after opening. */
  scope(): Promise<{
    cwd: string;
    env: Record<string, string>;
    connection: Connection;
    inheritEnv?: boolean;
  }>;
  cwd: string;
  /** The agent's own data folder. */
  dataDir: string;
  /** Aborted when the agent closes. */
  signal: AbortSignal;
  /** Cleanup to finish before the agent has closed. */
  waitUntil(work: Promise<unknown>): void;
  /** Wraps `emit` to hide the agent's token in streamed output. */
  streamMask(emit: (text: string) => void): Promise<(text: string) => void>;
  /** Runs a tool's work so that it can go on in the background like bash. */
  background(
    job: BackgroundJob,
    api: Parameters<Execute>[1],
    context: Context,
  ): Promise<ToolExecutionResult>;
}
export interface AgentNotes {
  agent: string;
  stamp(text: string): string;
  send(text: string, id: string): Promise<boolean>;
  accepted(acknowledge: () => Promise<void>): void;
}
export type GuestPermission =
  | boolean
  | {
      scope: "agent" | "owner" | "cid" | "none";
      cid?: string;
      write?: "json" | "any";
    };
export function isGuestPermission(value: unknown): value is GuestPermission {
  if (typeof value === "boolean") return true;
  const rule = value as Exclude<GuestPermission, boolean>;
  return (
    !!rule &&
    ["none", "agent", "owner", "cid"].includes(rule.scope) &&
    (rule.scope !== "cid" || typeof rule.cid === "string") &&
    (rule.write === undefined || rule.write === "json" || rule.write === "any")
  );
}
type SignIn = "signed-in" | false | Response;
export interface ProviderToken {
  access: string;
  refresh?: string;
  /** Expiration time in milliseconds since 1970. */
  expires?: number;
}
export interface ModelProvider {
  name: string;
  models?: Omit<import("./models").ProviderSpec, "env_key" | "plugin"> & {
    env_key?: string;
  };
  signIn?: {
    start(
      signal: AbortSignal,
    ): Promise<{ url: string; code?: string; state: string }>;
    finish(
      code: string | undefined,
      state: string,
      signal: AbortSignal,
    ): Promise<ProviderToken>;
    refresh?(refresh: string, signal: AbortSignal): Promise<ProviderToken>;
  };
}
type Stream = Models["streamSimple"];
interface CacheRefresh {
  signal: AbortSignal;
  maxAgeMs: number;
  replayable(
    model: Parameters<Stream>[0],
    options: Parameters<Stream>[2],
  ): boolean;
  refresh(
    model: Parameters<Stream>[0],
    tokens: number,
  ):
    | { options: NonNullable<Parameters<Stream>[2]>; recordUsage: boolean }
    | undefined;
}
type CompactItem = {
  type: "compaction";
  encrypted_content: string;
  id: string;
};
type ReviewPath = {
  /** The resolved local path, or the submitted remote path. */
  path: unknown;
  /** Where this end of a copy lives. */
  environment: string;
  /** Owner configuration reached through this path, including aliases. */
  protectedConfig?: string;
};
type ReviewAttempt = {
  /** Reported attempts include the provider, model and usage. */
  status: "reported" | "unreported";
  provider?: string;
  model?: string;
  usage?: Omit<Usage, "totalTokens">;
};
type ReviewAnswer = (
  | {
      allow: true;
      /** If the action runs without a verdict, explain why. */
      unavailable?: {
        /** Reason the check could not finish. */
        reason: string;
        /** Provider, journal or model configuration problem. */
        category: "provider" | "journal" | "configuration";
        /** Diagnostic code for a missing or invalid model setting. */
        configurationCode?: string;
        /** Provider HTTP status, for the owner only. */
        status?: number;
        /** Diagnostic for the owner only, never for the model. */
        detail?: string;
      };
    }
  | {
      /** Tell the agent why the action was refused. */
      block: string;
    }
) & {
  /** Provider requests to count even for blocked calls. */
  attempts?: ReviewAttempt[];
};
interface AgentPoints {
  /** Machines other than local. Only confirm removals of your own pairings. */
  environments: (recovery?: {
    label: string;
    pairing: string;
    removed(): void;
  }) => readonly {
    readonly label: string;
    readonly launcher?: string;
    /** Stable, unique, not a credential. Absent only before first launch. */
    readonly pairing?: string;
    state():
      | {
          connected: true;
          data?: string;
          agents?: string;
          install?: { bun: string; root: string };
          session?: object;
        }
      | {
          connected: false;
          connecting: boolean;
          reason: string;
          canStart?: boolean;
          agents?: never;
          install?: never;
          data?: never;
        };
    ready(): Promise<void>;
    connection(agent: string, token?: string): Connection;
    release(agent: string): void;
    /** A lost reply returns false, a confirmed stop or absence returns true. */
    stopGroup(pgid: number, agent: string): Promise<boolean>;
  }[];
  /** Is this machine or launcher known, without reserving or starting it? */
  "environment.exists": (spec: string) => Promise<boolean>;
  /** Reserve a machine until the agent's creation settles. */
  "environment.place": (
    spec: string,
    agent: string,
    settled: Promise<void>,
  ) => Promise<string>;
  /** Synchronous. Keep extra text separate: compaction replaces its whole message. Review runs once unchanged; only onResponse and onProviderStreamEvent are observed, without waiting. */
  "model.request": (request: {
    agent: string;
    /** Shared by the agent and its side conversations. */
    session: object;
    now: number;
    purpose: "turn" | "compaction" | "summary" | "review";
    /** A turn can supply a refresh policy for the final request at the cache deadline. */
    cache?: CacheRefresh;
    model: Parameters<Stream>[0];
    context: Parameters<Stream>[1];
    options: Parameters<Stream>[2];
    /** Pass a block to next only when the payload transform can send the saved item. */
    checkpoint?:
      | {
          item: CompactItem;
          block?: string;
          reject(
            response: Awaited<ReturnType<ReturnType<Stream>["result"]>>,
          ): void;
        }
      | undefined;
  }) => ReturnType<Stream>;
  /** Send once with this conversation's history, sign-in and model. Return nothing for a readable summary. */
  "model.compact": (request: {
    model: Parameters<Stream>[0];
    signal: AbortSignal;
    send(
      options: Pick<
        NonNullable<Parameters<Stream>[2]>,
        | "transport"
        | "headers"
        | "onPayload"
        | "onProviderStreamEvent"
        | "signal"
      >,
    ): Promise<void>;
  }) => Promise<CompactItem | undefined>;
  "models.providers": () => readonly ModelProvider[];
  "request.sign-in": (request: {
    method: string;
    url: InstanceType<typeof URL>;
    headers: InstanceType<typeof Headers>;
    signal: AbortSignal;
  }) => SignIn | Promise<SignIn>;
  /** After share-link authentication. No credentials, headers or body. */
  "request.guest": (
    link: {
      kind: "tree" | "artifact";
      scope: { agents: string; artifact?: { id: string; version: string } };
      canMessage: boolean;
    },
    request: {
      method: string;
      path: string;
      params: Readonly<Record<string, string>>;
      query: URLSearchParams;
    },
  ) => GuestPermission | Promise<GuestPermission>;
  "message.notes": (message: {
    agent: string;
    text: string;
    allowed(tool: string): boolean;
  }) => readonly string[];
  "share.item": (
    agent: string,
    item: { id: string; version: string },
  ) => Promise<{ title: string } | undefined>;
  "agent.notes": (input: AgentNotes) => Promise<void>;
  "agent.revisions": (
    agents: readonly string[],
  ) => Promise<Record<string, ReadonlyMap<string, string | null>>>;
  /** Before an agent's first request, and for agents open when the plugin starts. */
  "agent.open": (agent: OpenAgent) => Promise<void>;
  /** Its tools. For two with one name, the later wins. */
  "agent.tools": (agent: Agent) => readonly PluginTool[];
  /** The sections of its system prompt. */
  "agent.prompt": (agent: Agent) => readonly PromptSection[];
  /** When a run starts, before its first request. */
  "agent.start": (
    agent: AgentEvent & { run: string; messages: readonly unknown[] },
  ) => Promise<Start>;
  /** Each request to the model; the messages returned are for that request only. */
  "agent.request": Event<GenerationHooks["beforeRequest"]>;
  /** A final answer; return a message to keep the agent working. */
  "agent.finish": Event<GenerationHooks["onYield"]>;
  /** Before a compaction; return a summary or decline it. */
  "agent.compact": Event<CompactionHooks["beforeCompact"]>;
  /** Only calls otherwise sent to the reviewer. */
  "tool.review": (
    call: Parameters<ToolHooks["beforeTool"]>[0],
    agent: {
      /** Agent requesting the action. */
      id: string;
      /** Its current title, if set. */
      title?: string;
      /** Where the tool will run. */
      environmentName: string;
      /** Stop waiting when the call is cancelled. */
      signal?: AbortSignal;
      /** Stable key for per-conversation history, with Pi's session ID. */
      session: { readonly id: string };
      /** Facts about the action after permission checks. */
      context: {
        /** Working directory on this machine. */
        cwd: string;
        /** Working directory on another environment, if known. */
        environmentCwd?: string;
        /** The named environment, if the call or agent specified one. */
        environment?: string;
        /** Arguments as executed, including expanded paths. */
        input: Record<string, unknown>;
        /** Only built-in writes and edits can be reviewed by path alone. */
        file?: { protectedConfig?: string };
        /** Both ends of a built-in copy. */
        copy?: { from: ReviewPath; to: ReviewPath };
        /** Script that called this MCP tool and its server. */
        script?: { toolCallId: string; mcpServer?: string };
        /** Variables supplied by hooks, in their display form. */
        hookVariables?: readonly string[];
      };
      /** Messages on the active branch, starting at its last compaction. */
      rows(): Promise<
        readonly {
          type: string;
          id: string;
          parentId: string | null;
          message?: unknown;
        }[]
      >;
      /** The agent's shell registry, not a system process list. */
      shells():
        | readonly {
            id: string;
            command: string;
            status: string;
            mode?: string;
            pid?: number;
            pgid?: number;
          }[]
        | undefined;
      /** Acting model at the start of the run. */
      model?: { provider: string; id: string };
      /** Settings' JSON with trusted review model candidates and revision. */
      policy?: string;
      /** Additional instructions from the owner, not from the conversation. */
      rules: readonly string[];
      /** Look up trusted models and run classifiers without handling credentials. */
      models: Pick<
        Models,
        "getModel" | "getModelOfType" | "checkAuth" | "classify"
      > & {
        /** Check the selected model's sign-in before making a billable request. */
        signedIn(model: Parameters<Models["getAuth"]>[0]): Promise<boolean>;
      };
      /** Ask a model for a verdict; captured with purpose review. */
      complete: Models["completeSimple"];
    },
  ) => Promise<ReviewAnswer>;
  /** Called before a tool runs, and again with its `result`. */
  "tool.call": (
    call: Parameters<ToolHooks["beforeTool"]>[0] & {
      result?: ToolExecutionResult;
    },
    agent: AgentEvent,
  ) => Promise<
    | {
        arguments?: JsonObject;
        block?: string;
        changes?: VariableChange[];
        result?: ToolExecutionResult;
      }
    | undefined
  >;
}

declare module "./shared/extension_points/points" {
  interface Points extends AgentPoints {}
}
export interface ToolCall {
  api: ToolExecutionApi;
  context: Context;
  /** A retry of the tool call repeats nothing; this tells apart several calls to one function. */
  key?: string;
}
export interface AgentTasks {
  list(): Promise<readonly TaskInspection[]>;
  start<I, S extends { phase: string }, R, H extends object>(
    task: Task<I, S, R, H>,
    input: I,
  ): Promise<void>;
  /** Signal the first task `select` accepts; false if none took it. */
  signal<T>(
    select: (record: TaskInspection["record"]) => boolean,
    token: SignalToken<T>,
    key: string,
    value: T,
    admit?: boolean,
  ): Promise<boolean>;
  /** A repeatable owner reply. Sandbox grants key off its operator submission id. */
  reply(id: string, text: string): Promise<void>;
  /** Trusted plugins only: requires an unfinished question task. Once expires with the run receiving reply `id`. */
  allow(
    id: string,
    permissions: PermissionSet,
    duration: "once" | "always" | "tree",
  ): Promise<void>;
}
export type PluginEvent =
  | RecurseEvent
  | { type: "agents.ready" }
  | { type: "provider.changed"; provider: string; when: "before" | "after" }
  | (Maintenance & { waitUntil(work: Promise<unknown>): void });
export interface FinishedScope {
  root: string;
  scope: WorkScope;
  waitUntil(work: Promise<unknown>): void;
}
export type Maintenance =
  | { type: "agent.cleanup"; agent: string }
  | { type: "environment.connected"; environment: string }
  | { type: "server.ready" };
export type ProviderFetch = (provider: string) => {
  prepare(): Promise<undefined>;
  send(input: string | URL, init?: RequestInit): Promise<Response>;
  changed(): Promise<boolean>;
};
export interface ScriptEvents {
  prepare(code?: string): Promise<void>;
  finish(
    result: ToolExecutionResult,
    tool: ToolCall,
  ): Promise<ToolExecutionResult | undefined>;
  idle(): Promise<void>;
}
export interface PluginServer extends Plugin {
  /** Includes _home. Null unless Recurse can account for every live agent. */
  agents():
    | readonly { id: string; environment: string; workdir?: string }[]
    | null;
  /** Only agent tokens. Pass the label of the connection, not a request field. */
  agentRequest(request: Request, environment: string): Promise<Response>;
  environmentSupplier(label: string): string | undefined;
  /** A machine changed or this one just connected. */
  environmentsChanged(connected?: string): void;
  /** Follow scripts, including background ones, until the agent or plugin closes. */
  scripts(agent: OpenAgent, events: ScriptEvents): void;
  /** The server's trash folder. */
  readonly trashDir: string;
  /** Variables of the Recurse server process. */
  readonly instanceEnv: Readonly<Record<string, string | undefined>>;
  /** Agents waiting for answers and whether all agents could be opened. */
  withQuestions(): { agents: string[]; complete: boolean };
  /** Send with a provider sign-in without reading its token. */
  providerFetch: ProviderFetch;
  activity(agent: string, label: string): () => void;
  /** Which sources of variables still apply to an agent. One that wraps agent.start is listed. */
  environmentSources(list: (agent: string) => Promise<string[]>): void;
  /** Follow API events, agent recovery and server maintenance. */
  on<T extends PluginEvent["type"]>(
    event: T,
    listener: (
      event: PluginEvent & { type: T },
      ...args: T extends "agent.finished" ? [agent: FinishedScope] : []
    ) => void | Promise<void>,
  ): void;
  /** Pi's agent directory. */
  readonly agentDir: string;
  /** Recurse's data folder. */
  readonly instanceDir: string;
  use<C extends Contract>(contract: C): Calls<C, ToolCall> | undefined;
  /** Register a Pi task per agent. Sleeping background tasks with `asks` never keep the server awake, even with a deadline. */
  task(
    make: (agent: string) => AnyTask,
    asks?: {
      open(
        record: TaskInspection["record"],
      ): (OpenQuestion & { needs?: string }) | undefined;
      answer(
        agent: string,
        id: string,
        answer: string | null,
      ): Promise<boolean>;
    },
  ): void;
  tasks(agent: string): AgentTasks;

  checkMarkdown(bytes: ArrayLike<number>): Promise<string | null>;
  /** Check a new activation before saving it. Not run during a restart. */
  beforeEnable(check: (signal: AbortSignal) => Promise<unknown>): void;
  readonly dataDir: string;
  /** Label of the default environment, which holds agents' memories. */
  readonly home: string;
  /** Cleanup to finish before Recurse shuts down. */
  waitUntil(work: Promise<unknown>): void;
  /** Whether Git is available and the project is a ready Git repository. */
  gitReady?(): Promise<boolean>;
  /** Help of a command in Recurse's tools folder, by file name. */
  toolHelp?(name: string): Promise<string | undefined>;
  /** Run a write to Recurse's data under its storage lease. */
  mutate<T>(work: () => Promise<T>): Promise<T>;
  /** Pi's connection to an environment, by default `home`; undefined when disconnected. */
  connection(environment?: string): Promise<PluginConnection | undefined>;
  /** Pi's files on an environment, by default `home`; undefined when disconnected. */
  files(environment?: string): ExecutionEnv | undefined;
  /** The top agent of its tree. */
  treeRoot(agent: string): string | undefined;
  escapeReminderMarkers(text: string): string;
  /** A line in Recurse's log. With `fields`, `text` can name an event, such as sync_done. */
  log(text: string, fields?: Record<string, unknown>): void;
  message(
    agent: string,
    text: string,
    options?: { startTurn?: boolean },
  ): Promise<boolean>;
  route<Fields, Reply>(
    key: string,
    handler: import("./shared/browser_request").AddressHandler<Fields, Reply>,
  ): void;
  route(
    method: string,
    path: string,
    handler: (request: Request, path: string) => Response | Promise<Response>,
  ): void;
  /** Give this plugin's contract its functions. */
  provide<C extends Contract>(
    contract: C,
    implementation: Calls<C, ToolCall>,
  ): void;
  provide<F extends Fn>(part: Part<F>, implementation: F): F;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Recurse's own names, as managed_tools.ts protects them, and Bun's/Node's. */
const REFUSED = /^(?:RECURSE_|PI_)|^CHAT_DATA_DIR$|^(?:BUN|NODE)_/i;
/** `env` as a hook returned it; throws why it is invalid. */
export function checkEnvironment(env: unknown): Record<string, string | null> {
  if (typeof env !== "object" || env === null || Array.isArray(env))
    throw new Error("returned env that is not an object");
  for (const [name, value] of Object.entries(env)) {
    if (!NAME.test(name)) throw new Error(`returned invalid env name ${name}`);
    if (REFUSED.test(name)) throw new Error(`may not set ${name}`);
    if (value !== null && (typeof value !== "string" || value.includes("\0")))
      throw new Error(`returned an invalid value for ${name}`);
  }
  return env as Record<string, string | null>;
}
