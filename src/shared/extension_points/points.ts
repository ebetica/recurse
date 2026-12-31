// The parts of Recurse a plugin can wrap, by name, and what each one takes and
// gives back. `next` in a wrapper is the version below it. What a page draws is a
// Lit template, text, a DOM node or a list of these; Lit's `nothing` leaves it
// out. In a page `agent` is the open agent's id, or `__draft__` for a new one.

import type { OpenAIStatus, ProviderStatus } from "../api";
import type { OpenQuestion } from "../conversation_view";

interface Notice {
  cid: string;
  title: string;
  body: string;
}

type Drawn = unknown;

type PageElement = typeof globalThis extends {
  HTMLElement: { prototype: infer E };
}
  ? E
  : unknown;

export type MessageLink =
  | { action: "show"; href: string; anchor: PageElement }
  | {
      action: "open";
      href: string;
      anchor: PageElement;
      preventDefault(): void;
    }
  | { action: "history"; href: string };

interface PageMessage {
  /** Set once the message is saved; then it stays. Unique only within its agent. */
  readonly id?: string;
  /** Markdown, or for the user's own message plain text. */
  readonly content: string;
}
interface PageTool {
  readonly call_id?: string;
  readonly name?: string | null;
  readonly input?: string | null;
}
interface SidebarAgent {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly children: number;
  readonly queued: number;
  /** It has an open question for the user. */
  readonly question?: boolean;
  /** Seconds since 1970. */
  readonly updated: number;
  readonly unread?: boolean;
  readonly machine?: string;
  readonly safety_off?: boolean;
}
export interface Command {
  /** What to type after the slash. */
  readonly name: string;
  readonly description: string;
  /** Gets what was typed after the name. Recurse's own have none. */
  run?(text: string): void | Promise<void | string>;
  /** Offer this text command on hold Send and Ctrl/Cmd+Enter. A resolved string reports an error. */
  readonly alternateSend?: { label: string; empty: string; disabled?: string };
}
export interface Shortcut {
  /** Any one of these. t, d, q, g, w and Escape can't be replaced. */
  readonly keys: readonly string[];
  readonly description: string;
  /** Recurse's own have none. */
  run?(): void;
}
interface PaneContext {
  /** The open agent, or __draft__ before its first message. */
  readonly agentId: string;
  /** Whether the agent is in the tree. */
  readonly listed: boolean;
}

interface PaneDraw extends PaneContext {
  /** Aborted when the page discards this body, not when it keeps it for later. */
  readonly signal: AbortSignal;
  /** First refresh after bringing back a kept body. */
  readonly resumed: boolean;
  /** Draw beside the title, or replace the title when naming the selected item. */
  controls(content: Drawn, namesItem?: boolean): PageElement;
  loading(busy: boolean): void;
}
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

type PaneNavigation =
  | "next"
  | "previous"
  | "top"
  | "bottom"
  | "half-down"
  | "half-up"
  | "open"
  | "back"
  | "previous-section"
  | "next-section"
  | "filter"
  | "copy";

interface PaneFinderItem {
  key: string;
  name: string;
  open(): void;
}

export interface Pane {
  /** Local to the plugin. */
  readonly id: string;
  readonly title: string;
  /** One item in its own tab. The layout saves the key. Return null for an invalid key. */
  tab?(key: string): Omit<Pane, "id" | "tab"> | null;
  /** One-based place among panes, not counting Chat. Defaults to the end. */
  readonly order?: number;
  /** SVG markup. */
  readonly icon?: string;
  /** The user selected an agent. Schedule background reads with page.pane(id).read. */
  visit?(agentId: string): void;
  /** Undefined while discovering whether there's anything to show. */
  available?(on: PaneContext): boolean | undefined;
  /** Draw immediately. Fill in slower content when it arrives. */
  render?(body: PageElement, on: PaneDraw): void;
  refresh?(body: PageElement, on: PaneDraw): void;
  badge?(on: PaneContext): string | number | null | undefined;
  attention?(): boolean;
  navigate?(body: PageElement, command: PaneNavigation): boolean;
  /** On an update or switch-off, decline silently and call retry when the pane can leave. */
  guardClose?(
    body: PageElement,
    retry: () => void,
    updating?: boolean,
  ): boolean;
  leave?(body: PageElement): void;
  /** Remember a selection per agent, in this session unless persist is set. */
  remember?: {
    version: number;
    persist?: boolean;
    save(body: PageElement, on: PaneContext): Json;
    restore(body: PageElement, on: PaneContext, value: Json | undefined): void;
  };
  /** Reuse a body showing this key for the same agent. Null opts out. */
  keep?(on: PaneContext): string | null;
  /** Open on new content. Null means empty and undefined means still loading. */
  newest?(on: PaneContext): string | null | undefined;
  /** Mark new content instead of opening the pane. */
  notifyOnly?: boolean;
  /** Items in the pane finder, shown as kind/name. */
  kind?: string;
  find?(): readonly PaneFinderItem[];
}
interface SettingsSection {
  readonly title: string;
  readonly cat:
    | "models"
    | "agents"
    | "plugins"
    | `plugin:${string}`
    | "appearance"
    | "access";
  /** Call `settingsDetail` after filling `body` to open it as a sub-page or sheet. */
  build(
    body: PageElement,
    settingsDetail: (
      label: string,
      value?: () => string,
      row?: PageElement,
    ) => { refresh(): void; open(): void; close(): void },
  ): void;
}

interface LimitedCommand {
  /** Every folder it may write in; it may read everything. */
  readonly folders: readonly string[];
  /** Host names, or *.name for every host below one; an empty list allows none. */
  readonly websites?: readonly string[];
  /** Like 512M or 4G, for all its processes together. */
  readonly memory?: string;
  readonly processes?: number;
  /** Missing, like every limit above, means no limit. */
  readonly cores?: number;
  readonly env: Record<string, string>;
  /** Recurse's data folder. */
  readonly dataDir: string;
  /** A private folder of the agent, for files the command needs. */
  readonly scratch: string;
  readonly signal?: AbortSignal;
}
interface SandboxedCommand {
  /** Goes before the command and passes it its variables. */
  readonly argv: readonly string[];
  /** What `argv` starts with. Values must not go in `argv`, which others can read. */
  readonly env: Record<string, string>;
  /** The limits a failed command's output points to. */
  refusal(output: string): ("folders" | "websites" | "processes")[];
}

interface ShownFile {
  readonly agent: string;
  readonly name: string;
  readonly url: string;
  readonly size?: number;
  readonly mediaType?: string;
  /** Text already read by the caller. */
  readonly text?: string;
  /** Open the text in the code editor. */
  readonly edit?: {
    readonly: boolean;
    change(text: string): void;
    save(): void;
    diff?(): void;
  };
}

interface FileView {
  focus?(offset?: number): void;
  offset?(): number;
  find?(): void;
}

export interface Points {
  "provider.status": (
    provider: string,
    status: ProviderStatus | OpenAIStatus,
  ) => Promise<ProviderStatus | OpenAIStatus>;
  /** Every request, except a guest's and the ones that manage plugins. */
  "http.request": (exchange: {
    readonly request: Request;
    readonly path: string;
  }) => Response | Promise<Response>;
  /** The title an agent gets from its first message, within 10 seconds. */
  "agent.title": (
    title: string,
    about: { readonly id: string; readonly message: string },
  ) => string | Promise<string>;
  /** Paths relative to a local folder for file mentions and Explorer. */
  "files.find": (
    agent: string,
    cwd: string,
    query: string,
    signal: AbortSignal,
  ) => Promise<string[]>;
  /** Bash text to execute after review and permission checks, before sandboxing. */
  "command.run": (
    command: string,
    scope: {
      readonly agent: string;
      readonly environment: string;
      readonly cwd: string;
      readonly env: Readonly<Record<string, string>>;
      /** For local helpers: the agent's launch environment without tool overrides. */
      readonly baseEnv: Readonly<Record<string, string>>;
    },
  ) => string | Promise<string>;
  /** Limits a command while the Sandbox plugin is on; throws why it can't. */
  "command.sandbox": (command: LimitedCommand) => Promise<SandboxedCommand>;
  /** A notification about an agent (`cid`); null sends none. */
  "agent.notification": (notice: Notice) => Notice | null;

  /** Under each reply: a response's usage and expand buttons on its last. */
  "message.footer": (message: PageMessage, agent: string) => Drawn;
  /** A reply's text, also while it is being written. */
  "message.reply": (message: PageMessage, agent: string) => Drawn;
  /** Draw a file or its editor until aborted. Wrap to add a file type. */
  "file.view": (
    body: PageElement,
    file: ShownFile,
    signal: AbortSignal,
  ) => FileView | Promise<FileView>;
  /** A link as shown, on a plain click, or when opening a history entry. */
  "message.link": (link: MessageLink) => void;
  /** What's in the bubble of a message a person sent. */
  "message.user": (message: PageMessage, agent: string) => Drawn;
  /** One tool call. */
  "message.tool": (tool: PageTool, agent: string) => Drawn;
  /** What's in an agent's row. The row itself opens, drags and selects. */
  "sidebar.row": (agent: SidebarAgent) => Drawn;
  /** Controls before the effort level, and whether the draft can take files. */
  "composer.start": (agent: string, canAttach: boolean) => Drawn;
  /** More buttons in the message box, beside the effort level. */
  "composer.actions": (agent: string) => Drawn;
  /** Cards above the message box. */
  "composer.cards": (
    agent: string,
    view: {
      readonly questions: readonly OpenQuestion[];
      readonly guest: boolean;
      readonly remote?: string;
      readonly directUrl?: string;
    },
  ) => Drawn;
  /** A message's text as it is sent; null keeps it and its files in the box. */
  "composer.send": (text: string, agent: string) => string | null;
  /** The commands offered after a slash. */
  "composer.commands": () => readonly Command[];
  /** The keys that work when not typing. */
  "page.shortcuts": () => readonly Shortcut[];
  /** The panes beside the conversation. */
  "page.panes": () => readonly Pane[];
  /** For this Recurse, or the connected one called `remote`. */
  "settings.sections": (remote: string) => readonly SettingsSection[];
}

/** Each name, and the module that calls `point` for it. */
const locations = {
  "message.notes": "src/agents/instance.ts",
  "share.item": "src/web/app.ts",
  "agent.notes": "src/agents/instance.ts",
  "agent.revisions": "src/web/app.ts",
  "agent.open": "src/extensions/plugins/own/parts.ts",
  environments: "src/agents/durable/host/places.ts",
  "environment.exists": "src/agents/durable/host/places.ts",
  "environment.place": "src/agents/durable/host/places.ts",
  "agent.tools": "src/extensions/plugins/own/parts.ts",
  "agent.prompt": "src/extensions/plugins/own/parts.ts",
  "provider.status": "src/web/app.ts",
  "model.request": "src/agents/durable/host/registry.ts",
  "model.compact": "src/agents/durable/host/registry.ts",
  "agent.request": "src/extensions/plugins/own/events.ts",
  "agent.finish": "src/extensions/plugins/own/events.ts",
  "agent.compact": "src/extensions/plugins/own/events.ts",
  "agent.start": "src/extensions/plugins/own/events.ts",
  "tool.call": "src/extensions/plugins/own/events.ts",
  "tool.review": "src/safety/durable.ts",
  "http.request": "src/web/app.ts",
  "request.sign-in": "src/web/app.ts",
  "models.providers": "src/models/catalog.ts",
  "request.guest": "src/web/app.ts",
  "agent.title": "src/agents/durable/host/title.ts",
  "files.find": "src/web/explorer.ts",
  "command.run": "src/extensions/core/shells/shells.ts",
  "command.sandbox": "src/permissions/sandbox.ts",
  "agent.notification": "src/push_notifications.ts",
  "message.footer": "web/thread-render.ts",
  "message.reply": "web/thread-render.ts",
  "file.view": "web/file-view.ts",
  "message.link": "web/message-link.ts",
  "message.user": "web/thread-render/user-bubble.ts",
  "message.tool": "web/thread-render.ts",
  "sidebar.row": "web/sidebar/agent-row.ts",
  "composer.start": "web/composer/action.ts",
  "composer.actions": "web/composer/action.ts",
  "composer.cards": "web/thread-render/composer-cards.ts",
  "composer.send": "web/composer.ts",
  "composer.commands": "web/composer/commands.ts",
  "page.shortcuts": "web/keymap.ts",
  "page.panes": "web/panes/registry.ts",
  "settings.sections": "web/settings.ts",
};

export const POINTS: Readonly<Record<keyof Points, string>> = locations;
