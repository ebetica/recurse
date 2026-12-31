// Platform actions share the composer input and status, but never queue a message.
import { can } from "./access.js";
import { hasStagedAttachments } from "./attachments.js";
import { backendFor } from "./backends/index.js";
import { parseConversationId } from "./backends/conversation-id/index.js";
import {
  configureSendMenu,
  pendingSavedRecovery,
  returnComposerText,
} from "./composer/index.js";
import { askToConfirm } from "./confirm-dialog.js";
import { unavailableReason } from "./conversation/index.js";
import { $, inputEl } from "./dom.js";
import { poll } from "./polling/index.js";
import { dropRowThread } from "./row-thread-state.js";
import { renameConversation } from "./sidebar/index.js";
import { setComposerCommandRunner } from "./skills.js";
import { currentUiOwnerId, DRAFT, state } from "./state.js";
import { openAgentFinderRevive, openFoundAgent } from "./agent-finder/ui.js";
import {
  COMPOSER_COMMAND_ENDPOINT,
  availableCommands,
  alternateSend,
  commandFeedback,
  matchComposerCommand,
  pluginCommand,
  shouldDropHeldThread,
} from "./composer/commands.js";

interface ComposerActions {
  setStatus(text: string, kind: string): void;
  clearComposer(ownerId: string): void;
}
let actions: ComposerActions;
let composerCommandStatusKey: string | null = null;

export function commandOwnsStatus(): boolean {
  return !!composerCommandStatusKey?.startsWith(`${state.selectedId}:`);
}

export function releaseCommandStatus(): void {
  composerCommandStatusKey = null;
}

// One-shot platform commands never retry or become model prompts.
const runningComposerCommands = new Set<string>();

function setComposerCommandStatus(
  key: string,
  convId: string,
  text: string,
  kind = "",
  claim = false,
): void {
  if (!claim && composerCommandStatusKey !== key) return;
  if (state.selectedId !== convId) {
    if (composerCommandStatusKey === key) {
      composerCommandStatusKey = null;
      actions.setStatus("", "");
    }
    return;
  }
  composerCommandStatusKey = key;
  actions.setStatus(text, kind);
}

function composerCommandAvailable(name: string, convId: string): boolean {
  // Guests send only messages; commands act as the owner (web/access.ts).
  if (!can("operate")) return false;
  if (name === "revive" && parseConversationId(convId).label) return false;
  const node = state.nodes[convId];
  return availableCommands({
    isDraft: convId === DRAFT,
    hasParent: !!node?.parent,
  }).some((command) => command.name === name);
}

function dismissCommandStatus(key: string, text: string, delay: number): void {
  // Invariant: Auto-dismiss only this command's note; another command or real
  // send may have taken over the shared status surface during the request.
  setTimeout(() => {
    if (
      composerCommandStatusKey === key &&
      $("#send-status")!.textContent === text
    ) {
      composerCommandStatusKey = null;
      actions.setStatus("", "");
    }
  }, delay);
}

async function runComposerCommand(
  name: string,
  convId: string,
  key: string,
  question?: string,
  command?: ReturnType<typeof pluginCommand>,
): Promise<void> {
  const endpoint = COMPOSER_COMMAND_ENDPOINT[name];
  const submitted = command ? inputEl.value : "";
  const fail = (message: string) => {
    if (submitted) returnComposerText(convId, submitted);
    setComposerCommandStatus(key, convId, message, "command-error");
  };
  setComposerCommandStatus(key, convId, `/${name}…`, "pending", true);
  try {
    // Invariant: This is a user mutation, so failures participate in
    // global connection health. A timeout says its status is unknown.
    let data: { queued?: boolean } = {};
    if (command) {
      const error = await command.run!(question!);
      if (error) return fail(error);
    } else if (name === "rename") {
      if (!(await renameConversation(convId, question!))) {
        setComposerCommandStatus(
          key,
          convId,
          "/rename failed",
          "command-error",
        );
        return;
      }
    } else {
      const backend = backendFor(convId);
      const params = { cid: parseConversationId(convId).cid };
      const health = { availability: "core", timeoutMs: 60_000 } as const;
      const r = await backend.call(
        endpoint === "clear"
          ? "POST /api/conversations/{cid}/clear"
          : "POST /api/conversations/{cid}/compact",
        { params },
        health,
      );
      if (!r.ok) {
        setComposerCommandStatus(
          key,
          convId,
          `/${name} failed`,
          "command-error",
        );
        return;
      }
      data = await r.json().catch(() => ({}));
      if (shouldDropHeldThread(name, r.ok, !!data.queued))
        dropRowThread(convId);
    }
    const msg = commandFeedback(name, data);
    setComposerCommandStatus(key, convId, msg);
    dismissCommandStatus(key, msg, 3000);
    state.openConvHash = "";
    poll();
  } catch {
    // Invariant: The server may have committed before the connection failed. Do
    // not offer a one-click retry (especially for take-over); refresh
    // authoritative state.
    fail(`/${name} status unknown`);
    state.openConvHash = "";
    poll();
  } finally {
    runningComposerCommands.delete(key);
  }
}

// Synchronous admission keeps autocomplete/exact-submit text intact when the
// destructive clear is cancelled or the same command is already in flight.
// /clear returns false and asks; Clear starts it and empties an exact /clear.
function startComposerCommand(
  name: string,
  convId: string,
  question?: string,
  confirmed = false,
): boolean {
  if (!composerCommandAvailable(name, convId)) return false;
  const command = pluginCommand(name);
  if (!command?.alternateSend && !COMPOSER_COMMAND_ENDPOINT[name]) return false;
  const key = `${convId}:${name}`;
  if (runningComposerCommands.has(key)) return false;
  if (name === "clear" && !confirmed) {
    void askToConfirm({
      title: "Clear history and discard queued messages?",
      keep: "Keep history",
      confirm: "Clear",
    }).then((clear) => {
      if (!clear || !startComposerCommand(name, convId, question, true)) return;
      if (
        state.selectedId === convId &&
        matchComposerCommand(inputEl.value)?.name === "clear"
      )
        actions.clearComposer(convId);
    });
    return false;
  }
  runningComposerCommands.add(key);
  void runComposerCommand(name, convId, key, question, command);
  return true;
}

// /revive: the archive finder; a revived agent opens once the tree lists it.
function startRevive(): boolean {
  return openAgentFinderRevive((result) => {
    const key = "revive";
    const text = [
      `Revived ${result.title ?? result.id}.`,
      ...result.notes,
    ].join(" ");
    setComposerCommandStatus(key, state.selectedId, text, "", true);
    dismissCommandStatus(key, text, 6000);
    void (async () => {
      for (let tries = 0; tries < 20 && !state.nodes[result.id]; tries++) {
        await poll();
        if (!state.nodes[result.id])
          await new Promise((r) => setTimeout(r, 500));
      }
      openFoundAgent(result.id);
    })();
  });
}

function composerCommandError(
  name: string,
  convId: string,
  question?: string,
): string {
  const send = pluginCommand(name)?.alternateSend;
  if (send && hasStagedAttachments())
    return `Remove attachments to ${send.label.toLowerCase()}`;
  if (!convId || !composerCommandAvailable(name, convId))
    return `/${name} unavailable`;
  if (send?.disabled) return send.disabled;
  if (send && !question) return send.empty;
  if (name === "rename" && !question) return "Usage: /rename <title>";
  return "";
}

function submitComposerCommand(
  name: string,
  convId: string,
  question?: string,
): void {
  const error = composerCommandError(name, convId, question);
  if (error)
    setComposerCommandStatus(
      `${convId}:${name}`,
      convId,
      error,
      "command-error",
      true,
    );
  else if (startComposerCommand(name, convId, question))
    actions.clearComposer(convId);
}

export function sendAlternate(): void {
  if (pendingSavedRecovery || unavailableReason(state.selectedId)) return;
  const command = alternateSend();
  if (command)
    submitComposerCommand(command.name, state.selectedId, inputEl.value.trim());
}

// A rejected command still consumes the submit; leave its text for correction.
export function submitTypedCommand(): boolean {
  const cmd = matchComposerCommand(inputEl.value);
  if (!cmd) return false;
  const convId = state.selectedId;
  const own = pluginCommand(cmd.name);
  if (own && !own.alternateSend) {
    actions.clearComposer(currentUiOwnerId());
    own.run!(cmd.question ?? "");
    return true;
  }
  if (cmd.question === undefined) {
    if (hasStagedAttachments()) return false;
    if (cmd.name === "revive") {
      if (startRevive()) actions.clearComposer(currentUiOwnerId());
      return true;
    }
    if (state.draft || !convId || convId === DRAFT) return false;
  }
  submitComposerCommand(cmd.name, convId, cmd.question);
  return true;
}

export function initComposerCommands(callbacks: ComposerActions): void {
  actions = callbacks;
  setComposerCommandRunner((name) => {
    const own = pluginCommand(name);
    if (own && !own.alternateSend) {
      own.run!("");
      return true;
    }
    if (name === "revive") {
      inputEl.value = "";
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
      return startRevive();
    }
    const convId = state.selectedId;
    if (!convId || convId === DRAFT) return false;
    if (own?.alternateSend || name === "rename") {
      inputEl.value = `/${name} `;
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
      inputEl.focus();
      return true;
    }
    return startComposerCommand(name, convId);
  });

  if (can("operate"))
    configureSendMenu(
      (name) =>
        composerCommandError(name, state.selectedId, inputEl.value.trim()),
      sendAlternate,
    );
  else $("#send-menu")!.remove();
}
