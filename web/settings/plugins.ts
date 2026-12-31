// Settings → Plugins. Keep the editor mounted while a setting is being changed.
import { call, PAGE_READ } from "../api.js";
import { askToConfirm } from "../confirm-dialog.js";
import {
  DOCUMENT_ICON,
  SIDE_ICON,
  EXPLORER_ICON,
  SETTINGS_ICON,
  CHANGES_ICON,
  FILES_ICON,
  LOCK_ICON,
  PEN_ICON,
  PLUGIN_ICON,
  KEY_ICON,
  SHIELD_ICON,
} from "../icons.js";
import type { ApiBody, ApiReply } from "../../src/shared/api/index.js";
import { isSkipped } from "../../src/shared/extension_points/index.js";
import { pagePlugins } from "../plugins.js";
import { pluginFields } from "./plugin-fields.js";
import {
  isSettingsPage,
  arrangeRows,
  buildSection,
  settingsDetail,
  type SettingsSection,
} from "./layout.js";

type State = ApiReply<"POST /api/settings/plugins">;

const accessLabel: Record<string, string> = {
  "request.guest": "Guest access",
  "share.item": "Share links",
  "request.sign-in": "Sign-in",
  "tool.review": "Safety review",
  "models.providers": "AI providers",
};
function mark(part: string) {
  const icon = document.createElement("span");
  icon.className = "plugin-access";
  icon.title = accessLabel[part]!;
  icon.setAttribute("role", "img");
  icon.setAttribute("aria-label", icon.title);
  icon.innerHTML = part === "tool.review" ? SHIELD_ICON : KEY_ICON;
  return icon;
}

/** By the `icon` of a plugin's plugin.json. */
const ICONS: Record<string, string> = {
  branch: CHANGES_ICON,
  document: DOCUMENT_ICON,
  side: SIDE_ICON,
  files: FILES_ICON,
  lock: LOCK_ICON,
  pen: PEN_ICON,
  search: EXPLORER_ICON,
  settings: SETTINGS_ICON,
};

export function buildPluginsSection(
  body: HTMLElement,
  sections: () => readonly SettingsSection[],
): void {
  body.innerHTML = `<div class="plugins-settings" role="region" aria-label="Plugins">
    <p class="msg err" role="alert" hidden></p>
    <div class="own-plugins" hidden>
      <div class="sec-head"><h3 id="own-plugins">Your plugins</h3><a class="btn quiet" href="/plugins/off">Turn all off…</a></div>
      <div class="group" role="group" aria-labelledby="own-plugins"></div>
    </div>
    <div class="plugin-add">
      <form class="remote-add" autocomplete="off">
        <div class="group">
          <label class="item field">Install from a Git address or folder<input id="install-plugin" required spellcheck="false" placeholder="https://github.com/name/plugin"></label>
          <div class="item actions"><p class="msg err" role="alert" hidden></p><button class="btn">Install…</button></div>
        </div>
      </form>
    </div>
    <div class="included">
      <div class="sec-head" hidden><h3>Included with Recurse</h3></div>
      <div class="group"></div>
    </div>
  </div>`;
  const error = body.querySelector<HTMLElement>(".msg.err")!;
  const list = body.querySelector<HTMLElement>(".included .group")!;
  const own = body.querySelector<HTMLElement>(".own-plugins")!;
  const add = body.querySelector<HTMLElement>(".plugin-add")!;
  const form = add.querySelector("form")!;
  const installer = settingsDetail(add, "Add a plugin");
  const say = (text: string, place = error) => {
    place.textContent = text;
    place.hidden = !text;
  };
  /** The plugin that an update just found nothing newer for. */
  let newest = "";
  let shown: State | undefined;
  let changing = 0,
    reading = false,
    dirty = true;
  const read = async (sent: Promise<Response> | Response): Promise<State> => {
    const response = await sent;
    const reply = (await response.json().catch(() => null)) as
      | (State & { detail?: string })
      | null;
    if (!response.ok || !reply)
      throw new Error(reply?.detail || "Couldn't update plugins. Try again.");
    return reply;
  };
  const alert = (text: string, more = "") =>
    Object.assign(document.createElement("small"), {
      className: `msg err${more}`,
      role: "alert",
      textContent: text,
    });
  /** Send a change with its control off, then show how the plugins are now. */
  const change = async (
    control: HTMLInputElement | HTMLButtonElement,
    send: () => Promise<Response>,
    name = "",
  ) => {
    const { id, textContent: label } = control;
    const place = control.form?.querySelector<HTMLElement>(".msg") ?? error;
    control.closest(".item")?.querySelector(".refused")?.remove();
    changing++;
    dirty ||= reading;
    control.disabled = true;
    control.textContent = "Working…";
    newest = "";
    let refused = false;
    say("", place);
    try {
      const state = await read(send());
      if (state.newer === false) newest = name;
      previous.delete(name);
      const adding = add.querySelector("dialog[open]");
      if (editing() && !adding) dirty = true;
      else show(state);
      if (control.form) {
        const from = form.querySelector("input")!.value.trim();
        const installed = state.own.find((p) => p.from === from);
        form.reset();
        if (adding)
          installer.close(
            installed && rows.get(installed.name)?.querySelector("input"),
          );
      }
    } catch (cause) {
      const failure = (cause as Error).message;
      dirty = true;
      if (control instanceof HTMLInputElement) {
        control.checked = !control.checked;
        refused = true;
      }
      if (control.form) say(failure, place);
      else
        control
          .closest(".item")
          ?.querySelector("span")!
          .append(alert(failure, " refused"));
    } finally {
      changing--;
      await refresh();
      control.disabled = false;
      control.textContent = label;
      if (!editing() && !body.querySelector("[data-setting]:focus-within"))
        (
          document.getElementById(id) ??
          add.querySelector<HTMLElement>(control.form ? "input" : "button")!
        ).focus();
      if (refused)
        rows
          .get(name)
          ?.querySelector('[role="alert"]')
          ?.scrollIntoView({ block: "nearest" });
    }
  };
  const send = (
    name: string,
    action: ApiBody<"POST /api/settings/plugins">["action"],
    discard?: boolean,
  ) =>
    call(
      "POST /api/settings/plugins",
      { body: { name, action, discard } },
      { timeoutMs: 330_000 },
    );
  /** A plugin's icon, title, description and switch. */
  const row = (plugin: State["plugins"][number], id: string) => {
    const root = document.createElement("label");
    root.className = "item check";
    root.innerHTML = `${Object.hasOwn(ICONS, plugin.icon!) ? ICONS[plugin.icon!] : PLUGIN_ICON}<span><strong id="${id}"></strong><small id="${id}-about"></small><small role="status"></small></span><input type="checkbox" class="switch" id="${id}-switch" role="switch" aria-labelledby="${id}" aria-describedby="${id}-about">`;
    const [about, progress] = root.querySelectorAll("small");
    root.querySelector("strong")!.textContent = plugin.title;
    about!.textContent = plugin.description;
    for (const part of plugin.parts ?? [])
      root.querySelector("strong")!.append(mark(part));
    if (shown?.signIn === "none" && plugin.parts?.includes("request.sign-in"))
      progress!.textContent = "Set a password to use this plugin for sign-in.";
    const box = root.querySelector("input")!;
    if (plugin.nameTaken) {
      box.remove();
      return root;
    }
    box.checked = plugin.on;
    box.onchange = async () => {
      if (!box.checked && plugin.stops?.length) {
        box.checked = true;
        if (
          !(await askToConfirm({
            title: `Turn off ${plugin.title}?`,
            detail: document.createTextNode(
              `This also stops: ${plugin.stops.join(", ")}.`,
            ),
            keep: "Cancel",
            confirm: "Turn off",
          }))
        )
          return;
        box.checked = false;
      }
      if (box.checked && plugin.name === "sandbox")
        progress!.textContent = "Downloading and checking…";
      await change(
        box,
        () => send(plugin.name, box.checked ? "on" : "off"),
        plugin.name,
      );
      if (plugin.name === "sandbox") progress!.textContent = "";
    };
    return root;
  };
  const rows = new Map<string, HTMLElement>();
  const previous = new Map<string, string>();
  const keyOf = (p: State["plugins"][number]) =>
    p.nameTaken ? `folder:${p.name}` : p.name;
  const render = (plugin: State["plugins"][number]) => {
    const { name, title, from } = plugin;
    const keyName = keyOf(plugin);
    const root = rows.get(keyName) ?? document.createElement("div");
    const skip = plugin.skipped || (plugin.error && isSkipped(keyName));
    const key = JSON.stringify([plugin, shown?.signIn, newest === name, skip]);
    if (previous.get(keyName) === key) return root;
    previous.set(keyName, key);
    const focused = root.querySelector(":focus")?.id;
    rows.set(keyName, root);
    const id = `plugin-${keyName}`;
    const update = async () => {
      const sent = await send(name, "update");
      const { changed } = await read(sent.clone());
      const answers = {
        title: `Discard the changes made to ${title} here?`,
        detail: document.createTextNode(`Changed: ${changed}`),
        keep: "Keep changes",
        confirm: "Discard and update",
      };
      return changed ? send(name, "update", await askToConfirm(answers)) : sent;
    };
    const remove = async (made: HTMLButtonElement) => {
      const detail = document.createElement("div");
      if (!plugin.nameTaken)
        detail.innerHTML = `<label><input type="checkbox"> Also delete what it saved</label>`;
      detail.prepend(
        from?.startsWith("/")
          ? `The folder ${from} stays.`
          : "This deletes its code.",
      );
      const answers = { keep: "Cancel", confirm: "Remove", detail };
      const data = detail.querySelector("input");
      if (await askToConfirm({ title: `Remove ${title}?`, ...answers }))
        await change(made, () => send(name, "remove", data?.checked), name);
    };
    for (const child of root.querySelectorAll(
      ":scope > :not(.plugin-section, [data-setting]:focus-within, [data-unsaved])",
    ))
      child.remove();
    const label = row(plugin, id);
    const actions = document.createElement("div");
    actions.className = "item plugin-actions";
    actions.innerHTML =
      '<span><small role="status"></small></span><span class="control"></span>';
    const about = actions.querySelector("span")!;
    if (skip || plugin.error) {
      const reason = skip
        ? `Skipping this plugin’s changes after 3 errors. ${plugin.installed ? "Update it" : "Turn it off and on"} to try again.`
        : "";
      about.prepend(alert([reason, plugin.error].filter(Boolean).join(" ")));
    }
    const source = about.querySelector<HTMLElement>('[role="status"]')!;
    source.textContent = `${from ? `From ${from}` : ""}${newest === name ? ". There is nothing newer at this address." : ""}`;
    if (plugin.installed) {
      const buttons = actions.querySelector(".control")!;
      buttons.innerHTML = `<button type="button" class="btn quiet" id="${id}-Update" aria-describedby="${id}">Update</button><button type="button" class="btn quiet" id="${id}-Remove…" aria-describedby="${id}">Remove…</button>`;
      const [check, drop] = buttons.querySelectorAll("button");
      if (plugin.nameTaken) check!.remove();
      else check!.onclick = () => change(check!, update, name);
      drop!.onclick = () => remove(drop!);
    }
    root.prepend(label);
    if (plugin.installed || plugin.settings) label.after(actions);
    else label.querySelector("span")!.append(...about.children);
    if (plugin.settings) void pluginFields(root, name, about);
    if (focused) document.getElementById(focused)?.focus();
    return root;
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const from = form.querySelector("input")!.value.trim();
    const answers = {
      title: `Install the plugin from ${from}?`,
      detail: document.createTextNode(
        "This plugin's code can read and change everything in this Recurse, including your sign-ins. Install it only if you trust who wrote it.",
      ),
      keep: "Cancel",
      confirm: "Install",
    };
    if (await askToConfirm(answers))
      await change(form.querySelector("button")!, () =>
        call("POST /api/settings/plugins/install", { body: { from } }),
      );
  };
  const editors = new Map<string, HTMLElement>();
  const show = (state: State) => {
    if (!body.isConnected) return;
    shown = state;
    const { own: installed, plugins } = state;
    const names = new Set([...plugins, ...installed].map(keyOf));
    for (const [name, row] of rows)
      if (!names.has(name)) {
        row.remove();
        rows.delete(name);
        previous.delete(name);
      }
    arrangeRows(list, plugins.map(render));
    own.hidden = !installed.length;
    body.querySelector<HTMLElement>(".included .sec-head")!.hidden =
      !installed.length || !plugins.length;
    arrangeRows(
      own.querySelector<HTMLElement>(".group")!,
      installed.map(render),
    );
    const stale = new Set(editors.keys());
    for (const s of sections()) {
      if (isSettingsPage(s.cat)) continue;
      const root = s.cat.startsWith("plugin:")
        ? rows.get(s.cat.slice(7))
        : undefined;
      if (root && !root.querySelector<HTMLInputElement>(".switch")!.checked)
        continue;
      const key = `${s.cat}:${s.title}`;
      stale.delete(key);
      const parent = root ?? body;
      const existing = editors.get(key);
      if (existing?.parentElement === parent) continue;
      existing?.remove();
      const part = document.createElement("div");
      editors.set(key, part);
      if (root) part.className = "plugin-section";
      parent.append(part);
      buildSection(part, s, !root);
    }
    for (const key of stale) {
      editors.get(key)!.remove();
      editors.delete(key);
    }
  };
  const editing = () => body.querySelector("dialog[open]");
  const busy = () => changing || editing();
  async function refresh() {
    while (dirty && !reading && !busy() && body.isConnected) {
      reading = true;
      dirty = false;
      const state = await read(
        call("GET /api/settings/plugins", {}, PAGE_READ),
      ).catch((cause: Error) => say(cause.message));
      reading = false;
      if (state) say("");
      if (busy()) dirty = true;
      if (state && !dirty) show(state);
    }
  }
  pagePlugins.changed = (started) => {
    if (started) previous.delete(started);
    dirty = true;
    void refresh();
  };
  body.addEventListener("close", refresh, true);
  void refresh();
}
