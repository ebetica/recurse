// Settings mounts only the open category; closing removes its controls.
// Label controls; add text only for non-obvious consequences or actionable
// errors. Do not expose implementation names. Each section or list item has at
// most one primary button for its main action.
import { $ } from "./dom.js";
import {
  leaveSettingsPage,
  pushSettingsEntry,
  settingsDepth,
} from "./browser-history.js";
import { call as homeCall, jpost as homeJpost } from "./api.js";
import { setSettingsLabel, settingsClient } from "./settings/target.js";
import { backends } from "./backends/backend.js";
import {
  buildClaudeSection,
  buildOpenAISection,
  buildProviderApiKeySection,
  buildCustomKeysSection,
  buildMuseSubscriptionSection,
  SHOW_MUSE_SUBSCRIPTION,
} from "./settings/auth.js";
import {
  buildPromptCacheSection,
  buildMaximumContextSection,
  buildLadderSection,
} from "./settings/models.js";
import { clearSkillsCache } from "./skills.js";
import { buildThemeSection, cancelThemeCssPreview } from "./settings/theme.js";
import { buildBrandingSection } from "./settings/branding.js";
import { buildSidebarSection } from "./settings/sidebar.js";
import { buildTwoFactorSection } from "./settings/two-factor.js";
import { buildMcpStatus } from "./settings/mcp.js";
import { buildConnectedBackends } from "./settings/backends.js";
import {
  buildHooksSection,
  buildEnvironmentsSection,
  buildNotificationsSection,
  buildPermissionsSection,
} from "./settings/index.js";
import { hideVersion, showVersion } from "./settings/updates.js";
import {
  CATEGORY_LABELS,
  categoryButton,
  categoryPage,
  closeSettingsDetails,
  relayoutSettingsDetails,
  settingsDetail,
  settingsSectionShell,
  type Category,
} from "./settings/layout.js";

// The repeated "read a {detail} error message off the response, else fall back"
// dance, in one place. Behaves exactly like the inlined version it replaces:
// a missing/blank detail or a non-JSON body yields the fallback string.
async function errDetail(r: Response, fallback: string): Promise<string> {
  try {
    return ((await r.json()) as { detail?: string }).detail || fallback;
  } catch {
    return fallback;
  }
}

type BuildFn = (body: HTMLElement) => void;
type Section = { title: string; cat: Category; build: BuildFn };
const section = (title: string, cat: Category, build: BuildFn): Section => ({
  title,
  cat,
  build,
});
/** Sections for the Recurse chosen in Settings, in page order. */
const remoteSections = [
  section("Claude", "providers", buildClaudeSection),
  section("OpenAI", "providers", buildOpenAISection),
  ...(SHOW_MUSE_SUBSCRIPTION
    ? [section("Muse", "providers", buildMuseSubscriptionSection)]
    : []),
  section("Gemini", "providers", (body) =>
    buildProviderApiKeySection(body, "Gemini"),
  ),
  section("OpenRouter", "providers", (body) =>
    buildProviderApiKeySection(body, "OpenRouter"),
  ),
  section("Custom model keys", "providers", buildCustomKeysSection),
  section("Effort levels", "models", buildLadderSection),
  section("Context", "models", buildPromptCacheSection),
  section("Maximum context window", "models", buildMaximumContextSection),
  section("MCP servers", "agents", buildMcpSection),
];
/** This Recurse's own sections, before the chosen Recurse's in a category. */
const homeSections = [
  section("Notifications", "agents", buildNotificationsSection),
  section("Permissions", "agents", buildPermissionsSection),
  section("Hooks", "agents", buildHooksSection),
  section("Deleted agents' history", "agents", buildDeletedHistorySection),
  section("Theme", "appearance", buildThemeSection),
  section("Name and icon", "appearance", buildBrandingSection),
  section("Sidebar", "appearance", buildSidebarSection),
  section("Connected remotes", "remotes", buildConnectedBackends),
  section("Environments", "environments", buildEnvironmentsSection),
  section("Change password", "account", buildPasswordSection),
  section("Two-factor sign-in", "account", buildTwoFactorSection),
  section("Session", "account", buildSessionSection),
];
/** The category last chosen in this browser; Settings reopens on it. */
const LAST_CATEGORY_KEY = "recurse.settingsCategory";
// Login sections show the provider's tile and login state.
const PROVIDERS = new Set(["Claude", "OpenAI", "Muse", "Gemini", "OpenRouter"]);

const settingsOverlay = $("#settings-overlay")!;
const settingsModal = $("#settings-modal")!;
const settingsBackend = $<HTMLSelectElement>("#settings-backend")!;
settingsBackend.onchange = () => renderSettings(settingsBackend.value);
let showCategory: (cat: Category, drill: boolean) => void = () => {};
/** Open Settings; a category opens that page directly, also on phones. */
export function openSettings(cat?: Category) {
  settingsBackend.replaceChildren(
    ...backends().map(({ label }) => {
      const option = document.createElement("option");
      option.value = label;
      option.textContent = label || "This Recurse";
      return option;
    }),
  );
  settingsBackend.hidden = backends().length < 2;
  renderSettings("");
  if (cat) showCategory(cat, true);
  if (cat && phoneSettings.matches) pushSettingsEntry(2);
  // Invariant: Focus moves into Settings: the back link when a phone shows a
  // category page, else the chosen (or first) category button.
  const back = settingsModal.querySelector<HTMLElement>(
    ".settings-cat:not([hidden]) .settings-back",
  );
  const nav = $("#settings-nav")!;
  const target = back?.offsetParent
    ? back
    : (nav.querySelector<HTMLElement>("button.on") ??
      nav.querySelector<HTMLElement>("button"));
  if (target) setTimeout(() => target.focus(), 30);
}
const settingsRelease = $("#settings-release")!;
/** Mount one category for this Recurse or a remote, never hidden forms. */
function renderSettings(label: string) {
  cancelThemeCssPreview();
  closeSettingsDetails();
  setSettingsLabel(label);
  settingsBackend.value = label;
  showVersion(settingsRelease, label);
  const pane = $("#settings-sections")!;
  const nav = $("#settings-nav")!;
  pane.replaceChildren();
  nav.replaceChildren();
  const sections = label
    ? remoteSections
    : [...homeSections, ...remoteSections];
  const cats = (Object.keys(CATEGORY_LABELS) as Category[]).filter((cat) =>
    sections.some((s) => s.cat === cat),
  );
  let last: string | null = null;
  try {
    last = localStorage.getItem(LAST_CATEGORY_KEY);
  } catch {}
  let current = cats.find((cat) => cat === last) ?? cats[0]!;
  let mounted: Category | null = null;
  const back = () => {
    if (leaveSettingsPage()) return;
    show(current, false);
    nav.querySelector<HTMLElement>(`[data-cat="${current}"]`)?.focus();
  };
  const show = (cat: Category, drill: boolean) => {
    settingsModal.classList.toggle("drilled", drill);
    for (const btn of nav.querySelectorAll("button"))
      btn.classList.toggle("on", btn.dataset.cat === cat);
    current = cat;
    if (mounted === cat && (!phoneSettings.matches || drill)) return;
    cancelThemeCssPreview();
    closeSettingsDetails();
    pane.replaceChildren();
    mounted = null;
    if (phoneSettings.matches && !drill) return;
    const page = categoryPage(cat, back);
    page.hidden = false;
    pane.appendChild(page);
    for (const s of sections.filter((x) => x.cat === cat)) {
      const { section, body } = settingsSectionShell(
        s.title,
        PROVIDERS.has(s.title),
      );
      // Invariant: a section named like its page keeps its name only for
      // screen readers, so the page doesn't show it twice.
      if (s.title === CATEGORY_LABELS[cat])
        section.querySelector(".sec-head")!.classList.add("sr-only");
      page.appendChild(section);
      s.build(body);
    }
    mounted = cat;
  };
  showCategory = show;
  for (const cat of cats) {
    const btn = categoryButton(cat);
    btn.onclick = () => {
      try {
        localStorage.setItem(LAST_CATEGORY_KEY, cat);
      } catch {}
      show(cat, true);
      const link = pane.querySelector<HTMLElement>(".settings-back");
      if (link?.offsetParent) {
        pushSettingsEntry(2);
        link.focus();
      }
    };
    nav.appendChild(btn);
  }
  show(current, false);
}
const phoneSettings = matchMedia("(max-width: 700px)");
phoneSettings.addEventListener("change", () => {
  if (!settingsOverlay.classList.contains("on")) return;
  const category = $("#settings-nav button.on")?.dataset.cat as
    | Category
    | undefined;
  if (!category) return;
  if (phoneSettings.matches && $("#settings-sections .settings-cat")) {
    settingsModal.classList.add("drilled");
    if (settingsDepth() === 1) pushSettingsEntry(2);
  } else if (!phoneSettings.matches) showCategory(category, false);
  relayoutSettingsDetails();
});
export function showSettingsList() {
  const selected = $("#settings-nav button.on")!;
  showCategory(selected.dataset.cat as Category, false);
  selected.focus();
}

export function clearSettings() {
  cancelThemeCssPreview();
  closeSettingsDetails();
  $("#settings-sections")!.replaceChildren();
  hideVersion(settingsRelease);
  showCategory = () => {};
}

function buildPasswordSection(body: HTMLElement): void {
  body.dataset.themeProtected = "change-password";
  body.innerHTML = `
    <form autocomplete="off">
      <div class="group">
        <label class="item field">Current password
          <input type="password" name="current" autocomplete="current-password"></label>
        <label class="item field">New password
          <input type="password" name="new" autocomplete="new-password"></label>
        <label class="item field">Confirm new password
          <input type="password" name="confirm" autocomplete="new-password"></label>
      </div>
      <div class="actions"><p class="msg"></p>
        <button type="submit" class="primary">Change password</button></div>
    </form>`;
  settingsDetail(body, "Change password");
  const form = body.querySelector("form")!,
    msg = body.querySelector<HTMLElement>(".msg")!;
  const btn = body.querySelector<HTMLButtonElement>("button.primary")!;
  const val = (n: string) =>
    (form.elements.namedItem(n) as HTMLInputElement).value;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    msg.className = "msg";
    msg.textContent = "";
    if (val("new").length < 12) {
      msg.className = "msg err";
      msg.textContent = "New password must be at least 12 characters.";
      return;
    }
    if (val("new") !== val("confirm")) {
      msg.className = "msg err";
      msg.textContent = "New passwords don't match.";
      return;
    }
    btn.disabled = true;
    try {
      const r = await homeCall(
        "POST /api/password",
        { body: { current: val("current"), new: val("new") } },
        { renewsSession: true },
      );
      if (r.ok) {
        clearSkillsCache();
        form.reset();
        msg.className = "msg ok";
        msg.textContent = "Password changed. Other sessions are signed out.";
      } else {
        const detail = await errDetail(r, "Couldn't change the password.");
        msg.className = "msg err";
        msg.textContent = detail;
      }
    } catch {
      msg.className = "msg err";
      msg.textContent = "Network error. Try again.";
    } finally {
      btn.disabled = false;
    }
  });
}

function buildDeletedHistorySection(body: HTMLElement): void {
  const { call } = settingsClient();
  body.innerHTML = `<form>
    <div class="group"><label class="item">Keep deleted agents' history
      <span class="control"><input id="deleted-agent-history" type="number"
        aria-label="Keep deleted agents' history (days)" min="1" max="36500"
        step="1" required disabled> days</span></label></div>
    <div class="actions"><p class="msg"></p>
      <button type="submit" class="primary" disabled>Save</button></div></form>`;
  const form = body.querySelector("form")!;
  const input = body.querySelector("input")!;
  const button = body.querySelector("button")!;
  const msg = body.querySelector<HTMLElement>(".msg")!;
  const detail = settingsDetail(body, "Deleted agents' history", () =>
    input.value ? `${input.value} days` : "Checking…",
  );
  call("GET /api/settings/deleted-agent-history")
    .then((r) => r.json())
    .then((state) => {
      input.value = String(state.days);
      detail.refresh();
    })
    .catch(() => {
      msg.textContent = "Couldn't load deleted agents' history settings.";
    })
    // Invariant: the stored value loads before the operator can type, so it
    // never replaces their edit.
    .finally(() => (input.disabled = button.disabled = false));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    button.disabled = true;
    try {
      const r = await call("POST /api/settings/deleted-agent-history", {
        body: { days: input.valueAsNumber },
      });
      if (!r.ok) {
        msg.textContent = await errDetail(r, "Couldn't save.");
        return;
      }
      input.value = String((await r.json()).days);
      detail.refresh();
      msg.textContent = "Saved. Applies during the next cleanup.";
    } catch {
      msg.textContent = "Network error. Try again.";
    } finally {
      button.disabled = false;
    }
  });
}

// ---- section: MCP servers ----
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

function buildMcpSection(body: HTMLElement): void {
  const { call } = settingsClient();
  body.innerHTML = `
    <form>
      <textarea class="tokenjson" rows="10" autocomplete="off"
        spellcheck="false" aria-label="MCP servers JSON" disabled></textarea>
      <p class="msg err json-err" role="alert" hidden></p>
      <div class="actions"><p class="msg"></p>
        <button type="submit" class="primary" disabled>Save</button></div>
    </form>`;
  const form = body.querySelector("form")!;
  const input = body.querySelector<HTMLTextAreaElement>("textarea")!;
  const button = body.querySelector<HTMLButtonElement>("button")!;
  const msg = body.querySelector<HTMLElement>(".msg:not(.json-err)")!;
  const jsonErr = body.querySelector<HTMLElement>(".json-err")!;
  body.classList.add("mcp-settings");
  const refreshStatus = buildMcpStatus(body);
  settingsDetail(body, "MCP servers", () => "Manage servers");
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
  show("", "Loading…");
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

function buildSessionSection(body: HTMLElement): void {
  body.innerHTML = `
    <p class="hint" hidden></p>
    <div class="group"><button type="button" class="item danger">Log out</button></div>`;
  void homeCall("GET /api/settings/sign-in").then(async (r) => {
    const login = r.ok ? (await r.json()).proxy_login : null;
    if (!login) return;
    const hint = body.querySelector<HTMLElement>(".hint")!;
    hint.textContent = `Signed in through your sign-in proxy as ${login}`;
    hint.hidden = false;
  });
  body.querySelector("button")!.onclick = async () => {
    clearSkillsCache();
    try {
      await homeJpost("/logout");
    } catch {}
    location.reload();
  };
}
