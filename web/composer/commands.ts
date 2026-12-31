// Slash platform commands call endpoints, never enter model prompts. They share
// skill autocomplete but remain labeled actions; composer-commands.ts executes.

import {
  type Command,
  point,
} from "../../src/shared/extension_points/index.js";
import { actionStatusText } from "../thread-render/thread-markers.js";

// Order = the order shown in the autocomplete's Actions group.
const COMPOSER_COMMANDS: readonly Command[] = [
  {
    name: "compact",
    description: "Summarize context and continue with less history · Action",
  },
  {
    name: "clear",
    description: "Delete this history and start fresh · Action",
  },
  {
    name: "rename",
    description: "Rename this conversation · Action",
  },
  {
    name: "revive",
    description:
      "Bring back a deleted or cleared agent with its history · Action",
  },
];

const allCommands = point("composer.commands", () => COMPOSER_COMMANDS);
/** A command from a plugin, also one that replaces Recurse's own. */
export const pluginCommand = (name: string): Command | undefined =>
  allCommands().find((command) => command.name === name && command.run);

export const alternateSend = () =>
  allCommands().find((command) => command.run && command.alternateSend);

// Conversation-free actions remain available in drafts; revive opens a finder.
const GLOBAL_COMMANDS = new Set(["revive"]);

const COMMAND_NAMES = new Set(COMPOSER_COMMANDS.map((c) => c.name));

// The dedicated endpoint each command posts to, under /api/conversations/{id}/.
export const COMPOSER_COMMAND_ENDPOINT: Record<string, string> = {
  compact: "compact",
  clear: "clear",
  rename: "rename",
};

interface ComposerCommandMatch {
  name: string;
  question?: string;
}

/** Keep /btw reserved when its plugin is off: a side question must never go to the main chat. */
export function matchComposerCommand(
  text: string,
): ComposerCommandMatch | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const body = trimmed.slice(1);
  const typed = /^\S+/.exec(body)?.[0] ?? "";
  if (typed === "btw" || pluginCommand(typed))
    return { name: typed, question: body.slice(typed.length).trim() };
  if (body === "rename" || body.startsWith("rename "))
    return { name: "rename", question: body.slice(6).trim() };
  return COMMAND_NAMES.has(body) ? { name: body } : null;
}

export interface CommandContext {
  isDraft: boolean;
  hasParent: boolean;
}

export function availableCommands(ctx: CommandContext): readonly Command[] {
  if (ctx.isDraft)
    return allCommands().filter(
      (c) => (c.run && !c.alternateSend) || GLOBAL_COMMANDS.has(c.name),
    );
  return allCommands();
}

// Commands whose name matches the typed partial, prefix hits first — mirrors
// the skill picker's ordering so the merged menu reads consistently.
export function matchingCommands(
  query: string,
  ctx: CommandContext,
  includePlatformActions = true,
): Command[] {
  if (!includePlatformActions) return [];
  const folded = query.toLowerCase();
  return availableCommands(ctx)
    .filter((c) => c.name.toLowerCase().includes(folded))
    .sort((a, b) => {
      const ar = a.name.toLowerCase().startsWith(folded) ? 0 : 1;
      const br = b.name.toLowerCase().startsWith(folded) ? 0 : 1;
      return ar - br || a.name.localeCompare(b.name);
    });
}

// Drops held rows only for confirmed immediately applied Clear of this cid.
// Failures, queued actions and other commands keep history until application.
export function shouldDropHeldThread(
  name: string,
  ok: boolean,
  queued: boolean,
): boolean {
  return ok && !queued && name === "clear";
}

export function commandFeedback(
  name: string,
  data: {
    queued?: boolean;
  },
): string {
  if (name === "compact" || name === "clear")
    return actionStatusText(name, !!data.queued) || "Done";
  return "Done";
}
