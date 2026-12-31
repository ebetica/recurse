// What an agent may do while the Sandbox plugin is on, and what the owner allows it
// on top. Core uses this also while the plugin is off: a question asked before can
// still be answered. "Allow once" holds while the message with the answer is
// unsettled, which Pi does when the run it is in ends.
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineDoc,
  type Conversation,
  type DocumentReader,
  type Storage,
  hook,
  ToolTask,
} from "@earendil-works/pi-durable";
import {
  expandToolCallPaths,
  piToolPath,
  writableFolders,
  allowAlso,
  realTarget,
  inFolders,
  WRITE_TARGETS,
  type PermissionSet,
} from "../../../permissions";
import { answerRequest } from "../../../shared/message_origins";

type Grant = { question: string; added: Record<string, JsonValue> };
const OnceDoc = defineDoc<{ once: Grant[] }>({
  kind: "recurse.allowed-once",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ once: [] }),
  checkpointWhen: () => false,
});

interface PermissionHost {
  /** The agent's own folders, which need no permission. */
  ownFolders(): string[];
  /** What the agent may do now, what is allowed once included. */
  allowed(): PermissionSet;
  allowAlways(added: PermissionSet, tree: boolean): Promise<void>;
  /** Replace what is allowed once; null: nothing. */
  allowOnce(added: PermissionSet | null): void;
  /** What a set lists for a tool: its name, or its plugin. */
  entryFor(tool: string): string;
  pluginTitle(name: string): string;
  /** Whether the agent's tree has other agents. */
  inTree(): boolean;
  /** Where the next tool call runs. */
  scope(): Promise<{ cwd: string; env: Record<string, string> }>;
  conversation(): Conversation;
  documents(): DocumentReader;
  storage(): Pick<Storage, "submissionByRequest">;
  enabled(): boolean;
  canAsk(): boolean;
  environment(): string;
}

export function createFolderLimits(host: PermissionHost) {
  /** Where `tool` writes when `field` of `args` names it. */
  const placed = async (
    tool: string,
    field: string,
    args: Record<string, unknown>,
  ) => {
    const { cwd, env } = await host.scope();
    const expanded = { ...args };
    await expandToolCallPaths(tool, expanded, env);
    const path = piToolPath(String(expanded[field]));
    if (path === undefined) throw new Error(`not a path: ${args[field]}`);
    return realTarget(resolve(cwd, path));
  };
  const writable = () => writableFolders(host.ownFolders(), host.allowed());
  const { canAsk } = host;

  // Questions answered here whose answer the agent hasn't got yet.
  const undelivered = new Set<string>();
  const readOnce = async (context: Context, grant?: Grant) => {
    const conversation = host.conversation();
    const { id } = conversation;
    if (grant) {
      await conversation.commit(async (tx) => {
        const doc = await tx.doc(OnceDoc, id);
        if (!doc.once.some(({ question }) => question === grant.question))
          doc.once.push(grant);
      }, context);
      undelivered.add(grant.question);
    }
    const doc = await host.documents().snapshot(OnceDoc, id, context);
    const expired = new Set<string>();
    let added: PermissionSet | null = null;
    for (const { question, added: set } of doc?.once ?? []) {
      const answer = await host.storage().submissionByRequest(
        id,
        // As the delivery stamps the owner's messages.
        `op:operator::${answerRequest(question)}`,
        context,
      );
      if (answer) undelivered.delete(question);
      if (
        undelivered.has(question) ||
        answer?.status === "queued" ||
        answer?.status === "placed"
      )
        added = allowAlso(
          added ?? {
            tools: [],
            environments: [],
            websites: [],
            messages: "family",
          },
          set,
        );
      else expired.add(question);
    }
    host.allowOnce(added);
    if (expired.size)
      await conversation.commit(async (tx) => {
        const current = await tx.doc(OnceDoc, id);
        current.once = current.once.filter(
          ({ question }) => !expired.has(question),
        );
      }, context);
  };
  let reading: Promise<void> = Promise.resolve();
  /** Serialize grants with pruning so a new grant isn't dropped before delivery. */
  const refreshOnce = (context: Context, grant?: Grant) =>
    (reading = reading
      .catch(() => undefined)
      .then(() => readOnce(context, grant)));

  return {
    permissions: () => ({
      allowed: host.allowed,
      writable,
      entryFor: host.entryFor,
      pluginTitle: host.pluginTitle,
      inTree: host.inTree,
      destination: (path: string) => placed("write", "path", { path }),
    }),
    extension: {
      name: "recurse-folder-permissions",
      hooks: [
        hook(ToolTask, {
          beforeTool: async (call) => {
            const [field, target] = WRITE_TARGETS[call.name] ?? [];
            if (
              !field ||
              !host.enabled() ||
              (call.arguments[target!] ?? host.environment()) !== "local"
            )
              return;
            const path = await placed(call.name, field, call.arguments);
            if (await inFolders(await writable(), path)) return;
            return {
              block: `${call.name} is refused: ${path} is outside the folders you may write to.${canAsk() ? " If the task needs it, ask the user with extend_permissions." : ""}`,
            };
          },
        }),
      ],
    },
    writable,
    canAsk,
    refreshOnce,
    /** Apply the owner's answer to question `id`; may run again after a crash. */
    answered: async (
      id: string,
      added: PermissionSet,
      duration: "once" | "always" | "tree",
      context: Context,
    ): Promise<void> => {
      for (const folder of added.folders ?? [])
        await mkdir(folder, { recursive: true }).catch(() => undefined);
      if (duration === "once")
        await refreshOnce(context, { question: id, added: { ...added } });
      else await host.allowAlways(added, duration === "tree");
    },
  };
}
