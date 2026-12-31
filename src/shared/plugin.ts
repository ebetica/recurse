// Public interface for a plugin's contract.ts, server.ts and web.ts.
// Browser modules: recurse/comments (web/document-comments.ts) annotates documents and syncs drafts.
// recurse/document-view (web/document-view.ts) opens tabs, Markdown, reviews and images.
// recurse/ui (web/plugin-ui.ts) provides controls; recurse/api (web/plugin-api.ts) builds typed API addresses.
import type { ApiRoutes } from "./api/routes";
import type { ApiArgs, ApiKey, ApiResponse } from "./api";
import type { Static, TObject, TSchema } from "typebox";
import type { apiSchema } from "./api_v1_schema";
import type { Points } from "./extension_points/points";

type Routes = {
  [K in keyof typeof apiSchema.routes as K extends `${infer M} /api/v1${infer P}`
    ? `${M} ${P}`
    : never]: (typeof apiSchema.routes)[K];
};
type Params<K> = K extends `${string}{${infer P}}${infer Rest}`
  ? Record<P, string> & Params<Rest>
  : unknown;
type Shape<R, K extends string> =
  R extends Record<K, infer S extends TSchema> ? Static<S> : unknown;
type Values<K extends keyof Routes> = Params<K> &
  Shape<Routes[K], "query"> &
  (Routes[K] extends { bytes: true }
    ? { body: NonNullable<RequestInit["body"]> }
    : Shape<Routes[K], "request">);
export type Api = <K extends keyof Routes>(
  address: K,
  ...args: {} extends Values<K> ? [values?: Values<K>] : [values: Values<K>]
) => Promise<
  Routes[K] extends { raw: true } ? Response : Shape<Routes[K], "response">
>;

export const method = <I extends TObject, O extends TSchema>(
  input: I,
  output: O,
  options?: { ownerOnly?: boolean },
) => {
  if (input?.type !== "object")
    throw new Error("A method needs an object schema for its input.");
  return { input, output, ...options };
};
type Methods = Record<string, ReturnType<typeof method>>;
export const contract = <M extends Methods>(name: string, methods: M) => ({
  name,
  methods,
});
export type Contract = ReturnType<typeof contract>;
export type Calls<C extends Contract, Context = never> = {
  [K in keyof C["methods"]]: (
    values: Static<C["methods"][K]["input"]>,
    context?: Context,
    signal?: AbortSignal,
  ) => Promise<Static<C["methods"][K]["output"]>>;
};
type Fn = (...args: never[]) => unknown;
export interface Part<F extends Fn> {
  readonly name: string;
  readonly type?: F;
}
export const part = <F extends Fn>(name: string): Part<F> => ({ name });
export interface Plugin {
  readonly name: string;
  /** Aborted when this version of the plugin stops. */
  readonly signal: AbortSignal;
  /** The saved values; they change in place after a save. */
  readonly settings: Readonly<Record<string, unknown>>;
  /** Call API v1 as the owner. */
  readonly api: Api;
  /** Another plugin's functions; undefined while it is off or doesn't fit the contract. */
  use<C extends Contract>(contract: C): Calls<C> | undefined;
  /** Change a part of Recurse, or replace it by not calling `next`. */
  wrap<K extends keyof Points>(
    name: K,
    wrapper: (next: Points[K]) => Points[K],
  ): void;
  wrap<F extends Fn>(part: Part<F>, wrapper: (next: F) => F): void;
  /** Make a part of its own; call what it returns, which runs others' wrappers. */
  provide<F extends Fn>(part: Part<F>, implementation: F): F;
}
export interface PasteSignIn {
  /** Provider or server name, used in the link and field labels. */
  name: string;
  /** The provider's sign-in page. */
  url: string;
  /** The redirect address whose unreachable page the user pastes back. */
  redirectUrl: string;
  /** Text already typed, kept across re-renders. */
  answer?: string;
  onInput?: (answer: string) => void;
  busy?: boolean;
  onSubmit: (answer: string) => void;
}

type SectionArgs = Parameters<
  ReturnType<Points["settings.sections"]>[number]["build"]
>;
export type SettingsDetail = SectionArgs[1];
interface RequestHealth {
  idleMs?: number;
  timeoutMs?: number;
  availability?: "core" | "optional";
}

interface PageImage {
  name: string;
  url: string;
  path?: string;
}
type View = Points["file.view"];
type Element = Parameters<View>[0];

export interface PluginWeb extends Plugin {
  /** Return false while unsaved work prevents stopping, then call retry. */
  guardStop(check: (retry: () => void) => boolean): void;
  openImage(
    agent: string,
    image: PageImage,
    options?: {
      gallery?: readonly PageImage[];
      opener?(image: PageImage): Element | null;
    },
  ): void;
  /** Open Changes at a file; false if it isn't listed. */
  showChanges(agent: string, path: string): boolean;
  sideChats(): readonly {
    id: string;
    side_of?: string;
    title: string;
    status: string;
    queued: number;
    replied_at?: number | null;
    promoting?: boolean;
    promotion_error?: string;
  }[];
  refreshAgents(): Promise<void>;
  /** Snapshot of one agent (default: selected); revision is this plugin's agent.revisions marker. */
  agent(id?: string): {
    id: string;
    title?: string;
    draft: boolean;
    removed: boolean;
    revision?: string | null;
  } | null;
  /** Who is reading and what this page allows; shared is the item a restricted link opens. */
  access(): {
    guest: boolean;
    reader: string;
    canOperate: boolean;
    canMessage: boolean;
    shared?: string;
  };
  /** Send as the person at the page: true means accepted; on failure you get false and keep the text. */
  send(agent: string, text: string): Promise<boolean>;
  /** Draw a file in a container until the signal is aborted, including plugin viewers. */
  view(
    body: Element,
    file: Parameters<View>[1],
    signal: AbortSignal,
    options?: {
      ready?(view: Awaited<ReturnType<View>>, signal: AbortSignal): void;
      draw?(body: Element, signal: AbortSignal): void | Promise<void>;
    },
  ): Promise<Awaited<ReturnType<View>>>;
  /** Add files to the current draft. False if none could be added. */
  attach(files: readonly File[]): boolean;
  /** Queue a file upload with the other uploads to this agent. */
  upload(
    agent: string,
    path: string,
    file: File,
    signal: AbortSignal,
  ): Promise<{ id: string }>;
  /** Open a pane of this plugin, schedule reads and relay keys from its focused frame. */
  pane(id: string): {
    open(): boolean;
    /** Open or focus an item. False if the key is invalid or the tab can't open. */
    tab(key: string): boolean;
    close(): void;
    defer(open: () => void): boolean;
    fullscreen(on?: boolean): void;
    refresh(): void;
    read(
      agent: string,
      load: (signal?: AbortSignal) => Promise<unknown> | void,
    ): void;
    readonly windowKeys: readonly string[];
    relay(key: string): void;
  };
  /** Only the plugin's entry changes; the page keeps the agent, phone and other panels' state. */
  history(): {
    phone: boolean;
    list: boolean;
    write(state: unknown, url: string, push?: boolean): void;
    address(url: string): void;
    leave(steps: number): void;
    /** Close a viewer on navigation. Call the returned function to dismiss it. */
    dismissOnBack(close: () => void): () => void;
  };
  /** A conversation's local drafts for this plugin. Flush before leaving to verify the write. */
  drafts(agent: string): {
    read(): unknown;
    save(value: unknown): boolean;
    flush(): boolean;
  };
  /** Load an editor when Settings opens. */
  settingsBuilder(
    load: () => Promise<{
      default(
        body: SectionArgs[0],
        page: PluginWeb,
        remote: string,
        detail?: SettingsDetail,
      ): void;
    }>,
  ): (body: SectionArgs[0], remote: string, detail?: SettingsDetail) => boolean;
  /** Whether copying to the clipboard succeeded. */
  copyText(text: string): Promise<boolean>;
  /** The form for pasting the answer to a sign-in. */
  pasteSignInForm(
    options: PasteSignIn,
  ): typeof globalThis extends { HTMLFormElement: { prototype: infer F } }
    ? F
    : unknown;
  /** A connected Recurse, or this one for the empty label. */
  remote<R = {}>(
    label: string,
  ): {
    directUrl: string;
    url(path: string): string;
    fetch(
      path: string,
      options?: RequestInit,
      limit?: { idleMs?: number; timeoutMs?: number },
    ): Promise<Response>;
    call<K extends ApiKey<ApiRoutes & R>>(
      key: K,
      ...args: {} extends ApiArgs<K, ApiRoutes & R>
        ? [values?: ApiArgs<K, ApiRoutes & R>, health?: RequestHealth]
        : [values: ApiArgs<K, ApiRoutes & R>, health?: RequestHealth]
    ): Promise<ApiResponse<K, ApiRoutes & R>>;
  };
  confirm(options: {
    title: string;
    keep: string;
    confirm: string;
  }): Promise<boolean>;
  /** A route of this plugin, or a full URL on this instance. */
  fetch(path: string | URL, options?: RequestInit): Promise<Response>;
  /** Draw the page again after this plugin's data changed. */
  repaint(): void;
}
