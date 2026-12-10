// Settings → Permissions: named permission sets and the default for new
// agents. Built-in sets are shown but can't be edited or deleted. The
// environments control appears only when more than one environment is set up.
import { askToConfirm } from "../confirm-dialog.js";
import { call } from "../api.js";
import {
  rememberPermissionSets,
  type PermissionSet,
  type PermissionSets,
} from "../permission-sets.js";
import { settingsDetail } from "./layout.js";

const GROUPS: [string, string][] = [
  ["files", "Read and edit files"],
  ["shell", "Run commands"],
  ["settings", "Change settings"],
  ["artifact", "Artifacts"],
  ["publish", "Share files"],
];
const SETTINGS: [string, string][] = [
  ["read", "View settings"],
  ["appearance", "Name, icon and themes"],
  ["share", "Share links"],
  ["sidebar", "Sidebar script (runs in your browser)"],
  ["remotes", "Add remotes"],
  ["levels", "Effort levels"],
  ["permissions", "Permission sets"],
  ["environments", "Environments"],
];
const MESSAGES: [string, string][] = [
  ["family", "Its parents and subagents"],
  ["tree", "Its whole tree"],
  ["all", "Any agent"],
];

/** One line in the operator's words. */
function summary(set: PermissionSet): string {
  const tools = set.tools
    ? `Tools: ${set.tools.join(", ") || "none"}`
    : "All tools";
  const environments = set.environments
    ? `Environments: ${set.environments.join(", ") || "none"}`
    : "";
  const messages = `Messages: ${(MESSAGES.find(([key]) => key === (set.messages ?? "all")) ?? ["", ""])[1].toLowerCase()}`;
  const limit = set.subagents;
  const subagents =
    limit === "none"
      ? "No subagents"
      : [
          limit?.maxEffort
            ? `Subagents up to effort ${limit.maxEffort}`
            : "Subagents",
          limit?.remote === false ? "this Recurse only" : "",
        ]
          .filter(Boolean)
          .join(", ");
  const settings = set.settings
    ? `Settings: ${set.settings.map((entry) => (SETTINGS.find(([key]) => key === entry) ?? ["", entry])[1].toLowerCase()).join(", ") || "none"}`
    : "";
  return [tools, environments, messages, subagents, settings]
    .filter(Boolean)
    .join(" · ");
}

export function buildPermissionsSection(body: HTMLElement): void {
  body.innerHTML = `<div class="permissions-settings">
    <div class="group"><label class="item"><span>Default for new agents</span>
      <select data-default disabled></select></label></div>
    <p class="msg err" role="alert" hidden></p>
    <div class="group permissions-list" aria-label="Permission sets"></div>
    <div><button class="secondary" type="button" data-add disabled>Add set</button></div>
    <form hidden>
      <label for="permissions-name">Name</label>
      <input id="permissions-name" autocomplete="off" spellcheck="false" placeholder="reviewer">
      <fieldset><legend>Tools</legend>
        <label><input type="radio" name="tools" value="all" checked> All tools</label>
        <label><input type="radio" name="tools" value="some"> Only these</label>
        <div data-tool-list>
          ${GROUPS.map(([value, label]) => `<label><input type="checkbox" name="group" value="${value}"> ${label}</label>`).join("")}
          <label for="permissions-tools">Other tools, separated by commas</label>
          <input id="permissions-tools" autocomplete="off" spellcheck="false" placeholder="mcp:github">
        </div>
      </fieldset>
      <fieldset data-environments hidden><legend>Environments</legend>
        <label><input type="radio" name="environments" value="all" checked> All environments</label>
        <label><input type="radio" name="environments" value="some"> Only these</label>
        <div data-environment-list></div>
      </fieldset>
      <fieldset><legend>Can message</legend>
        ${MESSAGES.map(([value, label]) => `<label><input type="radio" name="messages" value="${value}"${value === "all" ? " checked" : ""}> ${label}</label>`).join("")}
      </fieldset>
      <fieldset><legend>Subagents</legend>
        <label><input type="radio" name="subagents" value="none"> None</label>
        <label><input type="radio" name="subagents" value="some" checked> Allowed</label>
        <label for="permissions-effort">Highest effort</label>
        <select id="permissions-effort"><option value="">Any</option>${[1, 2, 3, 4, 5, 6].map((level) => `<option>${level}</option>`).join("")}</select>
        <label><input type="checkbox" name="remote" checked> On remote backends</label>
      </fieldset>
      <fieldset><legend>Settings it may change</legend>
        <label><input type="radio" name="settings" value="all" checked> Standard: all when nothing else is limited, otherwise viewing, appearance and share links</label>
        <label><input type="radio" name="settings" value="some"> Only these</label>
        <div data-settings-list>
          ${SETTINGS.map(([value, label]) => `<label><input type="checkbox" name="setting" value="${value}"> ${label}</label>`).join("")}
        </div>
      </fieldset>
      <div class="actions"><button class="secondary" type="button" data-cancel>Cancel</button>
        <button class="primary" type="submit">Save</button></div>
    </form>
  </div>`;
  const panel = body.querySelector<HTMLElement>(".permissions-settings")!;
  const fallback = panel.querySelector<HTMLSelectElement>("[data-default]")!;
  const error = panel.querySelector<HTMLElement>(".msg.err")!;
  const list = panel.querySelector<HTMLElement>(".permissions-list")!;
  const add = panel.querySelector<HTMLButtonElement>("[data-add]")!;
  const form = panel.querySelector("form")!;
  const name = form.querySelector<HTMLInputElement>("#permissions-name")!;
  const other = form.querySelector<HTMLInputElement>("#permissions-tools")!;
  const effort = form.querySelector<HTMLSelectElement>("#permissions-effort")!;
  const environmentBox = form.querySelector<HTMLElement>(
    "[data-environments]",
  )!;
  const environmentList = form.querySelector<HTMLElement>(
    "[data-environment-list]",
  )!;
  // Remote environments' labels; local is always one more.
  let remotes: string[] = [];
  // The edited set's environments, kept when the control is hidden.
  let editedEnvironments: string[] | undefined;
  // The edited set's single settings actions, which have no checkbox.
  let editedActions: string[] = [];
  const field = (selector: string) =>
    form.querySelectorAll<HTMLInputElement>(selector);
  settingsDetail(body, "Permissions", () => "Manage permission sets");
  const say = (text: string) => {
    error.textContent = text;
    error.hidden = !text;
  };
  const request = async (response: Promise<Response>) => {
    const done = await response;
    const state = (await done.json().catch(() => null)) as
      | (PermissionSets & { detail?: string })
      | null;
    if (!done.ok || !state)
      throw new Error(state?.detail || "Couldn't update permissions.");
    render(state);
  };
  const change = (sent: Promise<Response>) =>
    request(sent).then(
      () => true,
      (cause: Error) => {
        say(cause.message);
        return false;
      },
    );
  const pick = (group: string, value: string) => {
    for (const input of field(`[name=${group}]`))
      input.checked = input.value === value;
  };
  const sync = () => {
    const some = field("[name=tools][value=some]")[0]!.checked;
    form.querySelector<HTMLElement>("[data-tool-list]")!.hidden = !some;
    environmentList.hidden = !field("[name=environments][value=some]")[0]!
      .checked;
    form.querySelector<HTMLElement>("[data-settings-list]")!.hidden = !field(
      "[name=settings][value=some]",
    )[0]!.checked;
    const allowed = field("[name=subagents][value=some]")[0]!.checked;
    effort.disabled = field("[name=remote]")[0]!.disabled = !allowed;
  };
  form.onchange = sync;
  const edit = (entry?: { name: string; set: PermissionSet }) => {
    const set = entry?.set ?? {};
    form.hidden = false;
    add.hidden = true;
    name.value = entry?.name ?? "";
    name.readOnly = !!entry;
    pick("tools", set.tools ? "some" : "all");
    const groups = new Set(GROUPS.map(([value]) => value));
    for (const input of field("[name=group]"))
      input.checked = !!set.tools?.includes(input.value);
    other.value = (set.tools ?? []).filter((t) => !groups.has(t)).join(", ");
    editedEnvironments = set.environments;
    environmentBox.hidden = !remotes.length;
    pick("environments", set.environments ? "some" : "all");
    environmentList.replaceChildren(
      ...[...new Set(["local", ...remotes, ...(set.environments ?? [])])].map(
        (label) => {
          const option = document.createElement("label");
          const input = document.createElement("input");
          input.type = "checkbox";
          input.name = "environment";
          input.value = label;
          input.checked = !!set.environments?.includes(label);
          option.append(input, ` ${label}`);
          return option;
        },
      ),
    );
    pick("messages", set.messages ?? "all");
    pick("settings", set.settings ? "some" : "all");
    for (const input of field("[name=setting]"))
      input.checked = !!set.settings?.includes(input.value);
    const settingGroups = new Set(SETTINGS.map(([value]) => value));
    editedActions = (set.settings ?? []).filter((a) => !settingGroups.has(a));
    const limit = set.subagents;
    pick("subagents", limit === "none" ? "none" : "some");
    effort.value =
      limit && limit !== "none" && limit.maxEffort
        ? String(limit.maxEffort)
        : "";
    field("[name=remote]")[0]!.checked = !(
      limit &&
      limit !== "none" &&
      limit.remote === false
    );
    sync();
    (entry
      ? form.querySelector<HTMLInputElement>("[name=tools]:checked")!
      : name
    ).focus();
  };
  const close = () => {
    form.hidden = true;
    add.hidden = false;
  };
  const collect = (): PermissionSet => {
    const set: PermissionSet = {};
    if (field("[name=tools][value=some]")[0]!.checked)
      set.tools = [
        ...[...field("[name=group]")]
          .filter((i) => i.checked)
          .map((i) => i.value),
        ...other.value
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
      ];
    if (environmentBox.hidden) {
      if (editedEnvironments) set.environments = editedEnvironments;
    } else if (field("[name=environments][value=some]")[0]!.checked)
      set.environments = [...field("[name=environment]")]
        .filter((i) => i.checked)
        .map((i) => i.value);
    const messages = [...field("[name=messages]")].find(
      (i) => i.checked,
    )!.value;
    if (messages !== "all")
      set.messages = messages as PermissionSet["messages"];
    if (field("[name=subagents][value=none]")[0]!.checked)
      set.subagents = "none";
    else {
      const limit: { maxEffort?: number; remote?: boolean } = {};
      if (effort.value) limit.maxEffort = Number(effort.value);
      if (!field("[name=remote]")[0]!.checked) limit.remote = false;
      if (Object.keys(limit).length) set.subagents = limit;
    }
    if (field("[name=settings][value=some]")[0]!.checked)
      set.settings = [
        ...[...field("[name=setting]")]
          .filter((i) => i.checked)
          .map((i) => i.value),
        ...editedActions,
      ];
    return set;
  };
  const row = (entry: PermissionSets["sets"][number], isDefault: boolean) => {
    const root = document.createElement("div");
    root.className = "mcp-server";
    const info = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = entry.name;
    const detail = document.createElement("div");
    detail.className = "mcp-detail";
    detail.textContent = [
      entry.built_in && "Built in",
      isDefault && "Default",
      summary(entry.set),
    ]
      .filter(Boolean)
      .join(" · ");
    info.append(title, detail);
    root.append(info);
    if (entry.built_in) return root;
    const open = document.createElement("button");
    open.type = "button";
    open.className = "secondary";
    open.textContent = "Edit";
    open.setAttribute("aria-label", `Edit ${entry.name}`);
    open.onclick = () => edit(entry);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "secondary danger";
    remove.textContent = "Delete";
    remove.setAttribute("aria-label", `Delete ${entry.name}`);
    remove.disabled = isDefault;
    if (isDefault) remove.title = "Choose another default first";
    remove.onclick = async () => {
      if (
        await askToConfirm({
          title: `Delete the permission set ${entry.name}? Agents that already use it keep it.`,
          keep: "Cancel",
          confirm: "Delete",
        })
      )
        void change(
          call("POST /api/settings/permissions/delete", {
            body: { name: entry.name },
          }),
        );
    };
    root.append(open, remove);
    return root;
  };
  const render = (state: PermissionSets) => {
    say("");
    rememberPermissionSets(state);
    fallback.replaceChildren(
      ...state.sets.map(({ name }) => {
        const option = document.createElement("option");
        option.textContent = option.value = name;
        option.selected = name === state.default;
        return option;
      }),
    );
    fallback.disabled = add.disabled = false;
    list.replaceChildren(
      ...state.sets.map((entry) => row(entry, entry.name === state.default)),
    );
  };
  fallback.onchange = () => {
    fallback.disabled = true;
    void change(
      call("POST /api/settings/permissions/default", {
        body: { name: fallback.value },
      }),
    ).then((done) => {
      if (!done)
        request(call("GET /api/settings/permissions")).catch(() => undefined);
      fallback.disabled = false;
    });
  };
  add.onclick = () => edit();
  form.querySelector<HTMLButtonElement>("[data-cancel]")!.onclick = close;
  form.onsubmit = async (event) => {
    event.preventDefault();
    const body = { name: name.value.trim(), set: collect() };
    if (await change(call("POST /api/settings/permissions/set", { body })))
      close();
  };
  void call("GET /api/v1/environments")
    .then(async (response) => (response.ok ? await response.json() : null))
    .then((found) => {
      remotes =
        found?.environments.map((environment) => environment.label) ?? [];
    })
    .catch(() => undefined);
  list.textContent = "Loading…";
  request(call("GET /api/settings/permissions")).catch((cause: Error) =>
    say(cause.message),
  );
}
