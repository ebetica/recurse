// Signs in to an MCP server from its question card. The question names the
// server; only owner Settings supplies its host and account state.
import type { PluginWeb } from "recurse/plugin";
import { MCP_CALLBACK_PATH, type ApiRoutes } from "./addresses";
import type { McpServerStatus } from "./contract";
export const mcpBackend = (page: PluginWeb, label: string) =>
  page.remote<ApiRoutes>(label);
export const mcpOriginCallback = () => `${location.origin}${MCP_CALLBACK_PATH}`;

const watched = new Set<McpSignIn>();
let timer: ReturnType<typeof setTimeout> | undefined;
let revision = 0;
async function refresh() {
  clearTimeout(timer);
  const current = ++revision;
  if (document.hidden || !watched.size) return;
  await Promise.all(
    [...Map.groupBy(watched, (card) => card.backend)].map(
      async ([backend, cards]) => {
        let servers: McpServerStatus[] | undefined;
        try {
          const response = await backend.call(
            "GET /api/settings/mcp-servers/status",
            {},
            { idleMs: 30_000 },
          );
          if (response.ok) servers = (await response.json()).servers;
        } catch {}
        if (current === revision)
          for (const card of cards) if (watched.has(card)) card.update(servers);
      },
    ),
  );
  if (current === revision) timer = setTimeout(refresh, 5000);
}

const states = {
  waiting: "Waiting for approval. If you closed the sign-in page, try again.",
  expired: "Sign-in expired after two hours.",
  failed: "Sign-in failed. The server couldn’t verify the authorization.",
  cancelled: "Sign-in cancelled. Access wasn’t granted.",
};

export class McpSignIn {
  readonly answer = "Signed in";
  get disabled() {
    return this.busy || !this.host;
  }
  /** Empty until the server is known, and when it can't be signed in to. */
  host = "";
  status = "";
  action = "Sign in";
  signedIn = false;
  busy = false;
  form?: HTMLFormElement;
  private error = "";

  constructor(
    private readonly agent: string,
    private readonly name: string,
    private readonly paint: () => void,
    readonly backend: ReturnType<typeof mcpBackend>,
    private readonly pasteSignInForm: PluginWeb["pasteSignInForm"],
  ) {}

  watch() {
    watched.add(this);
    document.addEventListener("visibilitychange", refresh);
    void refresh();
  }

  unwatch() {
    watched.delete(this);
    if (!watched.size)
      document.removeEventListener("visibilitychange", refresh);
  }

  update(servers?: McpServerStatus[]) {
    if (this.busy) return;
    const server = servers?.find(
      ({ name, state }) => name === this.name && state !== "disabled",
    );
    const state = server?.signInState;
    this.host = server?.signInHost ?? "";
    this.signedIn =
      !!server?.signedIn && server.state !== "needs-sign-in" && !state;
    if (servers && (this.signedIn || state !== "waiting"))
      this.form = undefined;
    this.action = this.signedIn
      ? "Continue"
      : this.error || state
        ? "Try again"
        : "Sign in";
    if (!servers) this.status = "Couldn’t check MCP sign-in. Checking again…";
    else if (!this.host)
      this.status = "This MCP server is no longer available for sign-in.";
    else if (this.signedIn) this.status = "You are signed in.";
    else if (this.error) this.status = this.error;
    else if (state === "failed" && server?.signInDetail)
      this.status = `Sign-in failed. ${server.signInDetail}`;
    else if (state === "waiting" && this.form) this.status = "";
    else if (state) this.status = states[state];
    else
      this.status = server?.signedIn
        ? "The server rejected your credentials. Sign in again."
        : "";
    this.paint();
  }

  /** Start signing in, or finish with the pasted `answer`. Whether the account was signed in already. */
  async start(answer?: string): Promise<boolean> {
    if (this.signedIn && answer === undefined) return true;
    if (this.busy) return false;
    this.busy = true;
    this.error = "";
    this.status = answer ? "Finishing sign-in…" : "Starting sign-in…";
    this.paint();
    const { name, host } = this;
    let already = false;
    try {
      const response = await (answer === undefined
        ? this.backend.call("POST /api/settings/mcp-servers/sign-in", {
            body: { name, host, agent: this.agent },
          })
        : this.backend.call("POST /api/settings/mcp-servers/finish-sign-in", {
            body: { name, url: answer },
          }));
      const body = (await response.json()) as {
        signedIn?: boolean;
        url?: string;
        redirectUrl?: string;
        detail?: string;
      };
      if (!response.ok)
        this.error =
          body.detail || "Sign-in failed. Check the server settings.";
      else if (body.url && body.redirectUrl) {
        if (body.redirectUrl === mcpOriginCallback()) {
          this.busy = false;
          if (watched.has(this)) location.assign(body.url);
          return false;
        }
        this.form = this.pasteSignInForm({
          name,
          url: body.url,
          redirectUrl: body.redirectUrl,
          onSubmit: (value) => void this.start(value),
        });
      } else already = answer === undefined && !!body.signedIn;
    } catch {
      this.error = "Sign-in failed. Check your connection.";
    }
    this.busy = false;
    await refresh();
    return already;
  }
}
