// API commands share the agent's registry and cleanup, but have no tool call
// to notify. The caller reads the log directly, including after a timeout.
import { randomUUID } from "node:crypto";
import type {
  Conversation,
  ConversationId,
  DocumentReader,
  Harness,
} from "@earendil-works/pi-durable";
import { maskNamedCredentials } from "../../../tool_projection";
import type { ShellRegistry, Shell } from "./registry.ts";

async function output(registry: ShellRegistry, shell: Shell) {
  const text = await registry.trimmedOutput(shell);
  return {
    id: shell.id,
    running: !shell.completed,
    exit_code: shell.exitCode,
    output: maskNamedCredentials(text),
  };
}

export function commands(
  registries: ReadonlyMap<string, ShellRegistry>,
  prepare: (
    api: DocumentReader & { conversationId: ConversationId },
    command: string,
    launch: string,
  ) => Promise<{
    registry: ShellRegistry;
    shell: Shell;
    attach: (conversation: Conversation) => Promise<void>;
  }>,
  unwatch: (id: string) => void,
) {
  return {
    async command(
      conversation: Conversation,
      harness: Harness,
      command: string,
    ) {
      const api = {
        conversationId: conversation.id,
        snapshot: harness.snapshot.bind(harness),
        snapshotAsOf: harness.snapshotAsOf.bind(harness),
      };
      const { registry, shell, attach } = await prepare(
        api,
        command,
        randomUUID(),
      );
      using _output = registry.retainOutput(shell);
      let handedOff = false;
      try {
        await registry.waitForLaunch(shell);
        if (shell.status === "error")
          return {
            error: shell.launchError ?? "spawn",
            detail:
              shell.launchError === "live-cap"
                ? "Live background-shell limit reached. Wait for a shell to exit or stop one."
                : (shell.launchErrorMessage ?? "Command failed to start"),
          };
        await attach(conversation);
        handedOff = true;
      } finally {
        if (!handedOff) {
          unwatch(shell.id);
          await registry.discardUnowned(shell);
        }
      }
      await registry.waitForExit(shell, 10_000);
      return output(registry, shell);
    },
    async output(key: string, id: string) {
      const registry = registries.get(key);
      const shell = registry?.get(id);
      if (!registry || !shell || shell.mode === "foreground") return null;
      return output(registry, shell);
    },
  };
}
