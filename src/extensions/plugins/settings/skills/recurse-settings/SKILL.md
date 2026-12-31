---
name: recurse-settings
description: Manage Recurse effort levels, permission sets, remotes, themes, app name/icon and sidebar settings.
---

# Recurse settings

Call `recurse_settings` directly, or `tools.recurse_settings({action: ..., ...})` from codemode with the same arguments. Change settings only when the user asks. File paths resolve against the tool's current cwd; no stdin.

## Models

- `levels` lists effort levels and reachability. `set_level` uses `level`, an exact Pi `model` id and `reasoning`. Copy ids from Pi's model list; never invent them. Unreachable levels fail until their provider/model is available.
- `set_level` applies to new agents and agents whose level is chosen again. Existing agents keep their recorded model and reasoning. The level-1 safety reviewer and automatic naming still follow the current ladder.

## Permissions

A permission set limits what an agent may do. New agents get the default set unless created with `--permissions <name>`; a creating agent's own set caps its child's, field by field. Each agent keeps its own copy of the set it was created with, so editing a set changes only agents created afterwards. What the user always allows when an agent asks with `extend_permissions` changes that agent's copy, which is then called `custom`; "Always allow for this tree" changes the copy of every agent in its tree.

- `list_permissions` shows the default and each set.
- `set_permissions` adds or replaces the set `name` from the JSON file at `path`. Names use lowercase letters, digits and hyphens. `permissive` and `read-only` are built in and can't be edited or removed, and so is `deployment` when the server sets `RECURSE_DEFAULT_PERMISSIONS` (a JSON set; empty means unset, and an invalid one refuses every agent creation): it is the default until `set_default_permissions` chooses another, which then wins.
- `remove_permissions` removes the set `name`; choose another default first if it is the default.
- `set_default_permissions` makes `name` the set new agents get.

A set is a JSON object; every field is optional, and a missing field means no limit, except `folders`:

```json
{
  "tools": ["files", "shell", "mcp:github"],
  "environments": ["local", "gpu1"],
  "messages": "tree",
  "subagents": { "maxEffort": 3, "remote": false },
  "settings": ["read", "appearance"],
  "folders": ["/home/me/shared"]
}
```

- `tools`: tool names (`read`, `bash`, …; `env` from older sets means `env_vars`), groups (`files`, `shell`, `settings`, `artifact`, `publish`), `mcp:<server>` or `plugin:<name>` (the tools of a plugin the user added).
- `environments`: environment labels, `local` included; an empty list allows none. It limits the file and shell tools (`read`, `write`, `edit`, `grep`, `find`, `bash`, `chdir`, both ends of `copy`) and where agents are created or revived (`create --environment`); `publish` and `artifact` files (`from_file`, `set_file`) are read on the agent's current environment, `recurse_settings` files on this server. Labels not set up yet are kept as given. On a remote backend (`create --remote`), `local` means that backend's own host.
- `messages`: `family` (ancestors and descendants), `tree` (the same root) or `all` (any agent, including remotes). Moving and reviving agents need `all`.
- `subagents`: `"none"`, or `{ "maxEffort": 1-6, "remote": true|false }`.
- `settings`: `recurse_settings` actions or groups: `read` (list and view), `appearance` (name, icon, themes), `share` (`share_link`), `sidebar` (change the sidebar script), `remotes` (`add_remote`), `levels` (`set_level`), `permissions` (edit sets and the default), `environments` (add or remove). Missing, an otherwise unlimited set allows all; a set with any other limit allows only `read`, `appearance` and `share`. Using any of them also needs the `settings` tool.
- `folders`: absolute paths of folders the agent may write in besides its own, such as its working folder and worktrees; missing means none. It applies only while the Sandbox plugin is on (Settings → Plugins). A child gets its creator's folders unless its own set lists some.
- `websites`, `memory`, `processes`, `cores`: what each command may use while the Sandbox plugin is on; missing means no limit, and `websites: []` means none.

`subagent.ts create --permissions-json '<set>'` gives one child an unnamed set, capped the same way.

## Remotes

- `add_remote` uses `label` and `url` to request a connection. Ask the user to sign in to that backend in Settings → Access → Remotes. Never ask for or handle passwords, tokens or keys. Requesting a connection does not sign in or contact the remote.
- `list_remotes` lists labels, URLs, connection states, API compatibility and last-contact information, never keys. Cached status refreshes in the background.
- These actions share server-side connection operations with Settings. They do not grant Settings HTTP or credential access.

## Environments

An environment is another computer running `./recurse serve`; agents' file tools and commands can run there. Environment variables are a different thing: the `env_vars` tool sets those.

- `add_environment` uses `label` (1–6 lowercase letters, digits or dashes; not `local`), `url` (the address `serve` printed, `https://host:port#sha256=…`) and `path`, a file holding the environment token. Ask the user to save the token in a new file you name; never print or copy it. The token is used once and not stored. An address without its `#sha256=` part is refused with the certificate's fingerprint, to confirm with the user.
- `remove_environment` uses `label`: the environment stops this server's commands and retires its folders there, then the entry is deleted, even if the environment is unreachable.
- Scripts on the server add, list and remove environments with `./recurse environment` (see its `--help`).
- `list_environments` lists each environment's label, address, fingerprint and status (`connected`, `connecting`, `unreachable` or `incompatible`, with a reason).
- With more than one environment, file tools, `bash`, `grep`, `find` and `chdir` take an optional `environment` label, `copy` moves files between environments (`fromEnvironment`, `toEnvironment`), and `bun $RECURSE_SRC/tools/subagent.ts create --environment <label>` places a child there.

## Appearance

- `set_name` uses `name`; `reset_name` restores the default.
- `set_icon` imports a PNG or SVG from `path`, at most 1 MiB; `reset_icon` restores the default. Name/icon changes appear after reload.
- `themes` lists themes; `select_theme` uses `name` (`system` follows the device) and optional `appearance` (`system`, `dark` or `light`). Legacy `dark`/`light` names must be supplied together; mismatched pairs keep dark.
- `add_theme` imports a Ghostty palette file from `path`, using `name`. It requires `background`, `foreground` and all 16 palette slots; other keys are ignored. Optional `css_path` attaches a CSS file (at most 50,000 characters). `remove_theme` uses `name`.
- `select_theme` with `name` and `css_path` replaces the CSS of an existing custom theme and selects it live. An empty CSS file clears its styling. Built-in themes cannot have custom CSS.
- Theme changes reach open pages without a restart. Exported/imported custom palettes keep their CSS.

### Custom styling

Prefer palette colours before adding CSS. Use stable `[data-theme="…"]` hooks: `sidebar`, `sidebar-row`, `chat-header`, `thread`, `user-message`, `assistant-message`, `composer`, `button`, `input`, `dialog`, `pane`, `background`. Reuse theme variables such as `var(--bg)`, `var(--text)` and `var(--accent)`; avoid fragile internal classes. Respect `prefers-reduced-motion`. Images must be embedded data URLs, not remote resources.

You cannot see the result unless you inspect it in a browser or the user shares it. Make small changes and ask for feedback. If styling makes the app unusable, open its URL with `?customCss=off`; select a built-in theme to undo custom styling.

## Tree links

`share_link` uses local `conversations` ids and returns a sign-in-required link to their complete root trees. Children resolve to roots. It does not grant access or change authentication.

## Tags

Tags label agents, for example by project. Names use 1–24 lowercase letters, digits or hyphens; each conversation holds at most 16 tags. `archived`, `snoozed` and `pinned` are reserved.

Tagging UI is turned on by a custom sidebar script; the built-in layout has no tag controls. Users use its **Tag…** box to type or pick a tag, and **Untag** to remove its project tag. Agents use `bun $RECURSE_SRC/tools/subagent.ts tag <id> --add project-name` or `--remove project-name`; they cannot change reserved tags.

Sidebar scripts read `r.tags[name]`, use actions with `ask: "tag"` to ask for a name (`clear: "ask"` removes one), and return tagged rows in sections with `hideWhenEmpty: true`. Export `newAgent = { ask: "tag" }` to show an optional tag control on the New agent draft. A section's `{ label: "New agent", start: true, set: "project" }` preselects its tag; the control can change or clear it. The example script does both. Optional `newAgent.defaults = { project: { effort: 3 } }` applies an editable effort level when that tag is chosen.

Sections may group one level of child sections; the example's tag groups contain Active, Inbox and Archive.

## Sidebar

The sidebar script API is experimental and may change without migration; Recurse updates may require editing the script.

Rows expose `unread`, true when the agent itself sends a new reply while no device is viewing its conversation. The shared renderer shows its dot automatically for built-in and custom layouts, including remotes that supply the state. Opening the conversation clears it server-side, even with notifications off.

- `sidebar_script` shows the instance's current script (built-in unless customised) and its last 10 versions.
- `set_sidebar_script` replaces it with `script`: an ES module, at most 16 KB, whose default export `sidebar(rows, now)` returns sections. It must run on current rows before saving. The result lists each section's row count.
- `undo_sidebar_script` restores the previous version; `reset_sidebar_script` restores the built-in script.

Give a `rowActions` entry `swipe: "left"` or `swipe: "right"` to show it on a phone in script order. The first action runs on a full swipe unless it sets `fullSwipe: false`. Use `do: "toggleUnread"`, `do: "more"` or `do: "delete"` for the built-in swipe commands. Subagents that are not explicitly listed inherit their section's `do` commands, not its tag actions. Delete always asks for confirmation and needs `fullSwipe: true` even to ask on a full swipe.
