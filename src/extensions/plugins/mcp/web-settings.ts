// The Settings editor calls the owner addresses understood by older remotes.
import type { PluginWeb, SettingsDetail } from "recurse/plugin";
import { mcpBackend } from "./web-card";
import { buildMcpStatus } from "./web-status";
async function errDetail(r: Response, fallback: string): Promise<string> {
  try {
    return ((await r.json()) as { detail?: string }).detail || fallback;
  } catch {
    return fallback;
  }
}

// Checked before Save so a paste slip shows under the box; the server still
// validates the shape.
function mcpJsonError(text: string): string | null {
  try {
    JSON.parse(text);
    return null;
  } catch {
    return "This isn't valid JSON. Check for a missing comma, quote or brace.";
  }
}

export default function buildMcpSection(
  body: HTMLElement,
  page: PluginWeb,
  remote: string,
  detail?: SettingsDetail,
): void {
  const backend = mcpBackend(page, remote);
  const { call } = backend;
  body.innerHTML = `
    <form>
      <textarea class="tokenjson" rows="10" autocomplete="off"
        spellcheck="false" aria-label="MCP servers JSON" disabled></textarea>
      <p class="msg err json-err" role="alert" hidden></p>
      <div class="actions"><p class="msg"></p>
        <button type="submit" class="primary" disabled>Save</button></div>
    </form>
    <style>
.mcp-settings > .row:first-child { flex-wrap: nowrap; margin-bottom: var(--space-4); }
.mcp-settings > .row:first-child input { flex: 1; min-width: 0; font-family: var(--font-mono); }
.mcp-settings > .hint { margin: 0 0 var(--space-4); }
.mcp-settings textarea { margin-top: var(--space-5); }
.mcp-state { display: inline-flex; align-items: center; gap: var(--space-2); margin-left: var(--space-3);
  color: var(--muted); font-size: 0.78125rem; }
.mcp-state::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.mcp-state[data-state="connected"]::before { background: var(--running); }
.mcp-state[data-state="failed"]::before { background: var(--danger); }
    </style>`;
  const form = body.querySelector("form")!;
  const input = body.querySelector<HTMLTextAreaElement>("textarea")!;
  const button = body.querySelector<HTMLButtonElement>("button")!;
  const msg = body.querySelector<HTMLElement>(".msg:not(.json-err)")!;
  const jsonErr = body.querySelector<HTMLElement>(".json-err")!;
  body.classList.add("mcp-settings");
  let value = "";
  const refreshStatus = buildMcpStatus(
    body,
    page,
    remote,
    backend,
    (summary) => {
      value = summary;
      row?.refresh();
    },
  );
  const row = detail?.("Servers", () => value);
  let loaded = false;
  const showJsonErr = (text: string) => {
    jsonErr.textContent = text;
    jsonErr.hidden = !text;
    input.setAttribute("aria-invalid", text ? "true" : "false");
  };
  const show = (cls: string, text: string) => {
    msg.className = "msg " + cls;
    msg.textContent = text;
  };
  call("GET /api/settings/mcp-servers")
    .then(async (r) => {
      if (r.status === 400) {
        show("err", `${await errDetail(r, "")}. Saving replaces the file.`);
        loaded = true;
        input.disabled = button.disabled = false;
        return;
      }
      if (!r.ok) throw new Error(await errDetail(r, ""));
      input.value = (await r.json()).text;
      show("", "");
      // Invariant: Save replaces the whole file, and the stored servers would
      // replace typed text, so editing and Save wait for them.
      loaded = true;
      input.disabled = button.disabled = false;
    })
    .catch((error: Error) =>
      show("err", error.message || "Couldn't load the MCP servers."),
    );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!loaded) return;
    show("", "");
    const invalid = mcpJsonError(input.value);
    showJsonErr(invalid ?? "");
    if (invalid) return;
    // Invariant: the saved text replaces the box, so it stays read-only, not
    // disabled (which would drop its focus), until the save settles.
    input.readOnly = button.disabled = true;
    try {
      const r = await call("PUT /api/settings/mcp-servers", {
        body: { text: input.value },
      });
      if (!r.ok) {
        show("err", await errDetail(r, "Couldn't save."));
        return;
      }
      input.value = (await r.json()).text;
      show("ok", "Saved. Agents use the new servers from their next turn.");
      refreshStatus();
    } catch {
      show("err", "Network error. Try again.");
    } finally {
      input.readOnly = false;
      button.disabled = !loaded;
    }
  });
}
