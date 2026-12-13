# Sidebar scripts

The script API is experimental: it is documented but may change without
migration. Recurse updates may require editing a custom script.

## Source files

- `default_sidebar.js` keeps roots in Pinned, Inbox, Active and Archive,
  hiding each section when it is empty;
  `default_sidebar.d.ts` documents every script row field.
- [Shared row and action contracts](../../src/shared/sidebar_script/README.md) project
  cached local/remote Agent metadata and check sections and actions. API v1
  fields retain their contract; sidebar extras remain experimental.
- [The worker engine](../../src/shared/sidebar_script/engine/README.md) runs the pure,
  stateless `sidebar(rows, now)` in a fresh sandbox.
- `index.ts` exposes the shared change signal, tag views, dialogs and tree
  helpers without importing the tree renderer.
- `tag-state.ts` owns optimistic tags until a tree read begun after the answer
  confirms them. `dialogs.ts` shares one tag, snooze or confirmation popover
  between sidebar actions and the optional draft control. Dialogs and hold
  menus are fixed outside the list, so they also clear the installed app's
  top inset when opened near the first row.
- `sections.ts` draws sections; `script.ts` manages the worker and saved script.
- [style.css](style.css) keeps the agent list, shared agent rows, section
  actions, and tag and hold menus together. It ships in `app.css` so the
  list and the active-agent dialog use the same row styles on first paint.
- `actions.ts` and `hold.ts` handle tag actions and hold menus. App startup
  supplies `action-handlers.ts` with the tree refresh shared by link lookup
  and sidebar mutations, the draft action for sections and remote headers, and
  the open-agent action used by the active-agent dialog and tree changes.
- `agent-row.ts` draws one agent row (state ring, title, badges and chips, row
  actions, last activity, draft placeholder). The list and the active-agent
  dialog share it; the list passes its click handlers in.
- `drag.ts` owns desktop agent drop targets and feedback. `row-touch.ts` owns
  phone holds and hands the row's swipe actions to `swipe-tray.ts`. The tray
  lives inside its row so its buttons scroll and clip with the list.
- [Agent history](../agent-history.ts) keeps browser history and the address
  bar in step with the open agent. It completes boot links by correcting the
  URL before opening the linked artifact or reporting an unavailable agent.
  The tree renderer registers its Back/Forward and hash listeners.
- [Agent controls](../agent-controls.ts) own the open agent's Up, Share link
  and Delete outside the list: their availability, the Delete arm/confirm
  chord and hold tip, and the surviving selection after an accepted delete.
- `visible-tree.ts` decides which rows the list shows and in what order:
  stable activity ranks, folds, script sections per backend and the draft
  placeholder. Phone holds and swipes read the sections and row actions it
  last painted.
- `rename.ts` renames a conversation from the inline row editor or the
  composer `/rename`, holding ordered optimistic titles until the tree
  reflects the latest edit.
- `tree-changes.ts` deletes subtrees and moves agents optimistically: rows
  hide or move at once, tree reads are masked until a later read of the
  owning backend reflects the change, and a refusal restores the rows with
  the server's reason. The caller chooses the surviving selection after an
  accepted delete.
- `focus.ts` refreshes the list before focusing its cursor, with the phone menu
  fallback, and writes the tree's screen-reader announcements. App startup supplies rendering; pane exits import only this helper.
  The [tree renderer](../sidebar.ts) keeps focus on a surviving control when
  a refresh reorders its row.
- `agent-folds.ts` remembers, on this device, which agents list their
  subagents (opened with l/Right, folded with h/Left), so the agent list keeps
  its shape across reloads and server restarts. A one-time reset discards saved
  opens from the old format, which included automatic reveals, while preserving
  the saved h/Left fold. Storage holds at most 500
  agent ids, discarding the oldest opens first and deleted home agents after
  an authoritative tree read. The device setting "Subagent levels shown
  automatically" (Settings → Appearance → Sidebar, default 0) sets the
  automatic folds. The selected agent always lists its subagents, and its
  ancestors and those of taken-over agents stay open unless manually folded or
  limited by the tree's size caps; when selection moves away, that agent folds
  again. The setting N always shows the first N levels below every top-level
  agent, whatever is selected; 0 opens nothing else. Opening another row with l/Right
  does not save a reveal. Pressing l/Right on the selected
  agent keeps its children open after leaving. A selected agent's h/Left fold
  lasts until selection changes.
  `sections.ts` remembers section folds separately.

Side conversations are excluded from both script inputs and stay in the Side
pane. Rows require no extra record, transcript or GitHub reads. Usage is not in the
tree snapshot and is omitted. Branch and current directory are optional and only
included if recorded. Remote rows use qualified ids and set `remote` to true.
The state marker shows a failed turn only while the agent is idle, so a retry
shows as running. Top-level and taken-over agents mark replies unread when
no device is viewing their conversation, even
with push notifications off. Other subagents report to their parent instead. A manual mark
changes the same state on that agent's own backend. The shared row renderer centers an accent dot in place
of the activity time, preserving its space and tooltip on desktop, phones and the
active-agent dialog. Row action overlays cover the dot. Section headers have no
unread indicator. Opening the main conversation clears it on the owning server and all
devices over tree events; viewing the conversation when the reply arrives keeps it cleared. This applies to
custom layouts and remote rows whose backend supplies `unread`, without extra
polling. Older remotes default to false.
The same arrangement is shown under each backend label, with independent folds.
Section labels sit close above their first row. Hovered or focused section
headers show compact actions without moving rows. Actions scroll sideways if
their labels do not fit. Phones use the hold menu; fold targets extend upward
to keep 44px tap targets without adding space below the label.
Sections may set the optional boolean `hideWhenEmpty` to hide their header,
actions and empty text when no checked rows remain for that backend. It defaults
to false. Hidden sections leave no space and keep their fold preference when rows
return; section order and action targets are unchanged.
Tag actions overlay the local tree immediately, before sending to the owning
backend. The built-in layout renders synchronously; custom layouts render when
the worker answers, discarding superseded results. New rows wait for their checked
layout rather than flashing in Unsorted. The overlay survives older
tree reads until a read started after the durable POST answer confirms it.
Home and remote tree changes also arrive over one visible-tab event stream, so
agent changes and actions on other devices do not wait for the fallback poll.
Older remotes without v1 tag fields keep their rows but omit tag actions.
Tagging UI is opt-in through a custom sidebar script; the built-in layout has no
tag actions, tag sections or draft tag control. The project-group example enables
Tag…, Untag, nested Active, Inbox and Archive sections, and the optional draft
control.

## Moving agents

Desktop drags onto a row nest under that agent; drags at its top or bottom edge
choose its parent, including top level. The indented line shows the destination
level, not a saved position: the script and activity order still sort siblings.
Section headers are not move targets. Moves keep the subtree together, refuse
cycles and remain local-only. Phones and keyboard navigation are unchanged.

## Nested sections

A section has either `rows` or `sections`, never both. For example:

```js
{ title: "recurse", sections: [
  { title: "Active", rows: active, hideWhenEmpty: true },
  { title: "Inbox", rows: inbox, hideWhenEmpty: true },
  { title: "Archive", rows: archive, collapsed: true, hideWhenEmpty: true },
] }
```

There are at most 12 top-level sections and 12 children per group, with no
further nesting. Groups show the combined row count and fold their children;
children retain independent folds, actions, rowActions, empty text and
`hideWhenEmpty`. A group's `hideWhenEmpty` hides it when all children have no
checked rows on that backend. Group actions target all child rows by default;
New agent actions also work on a group. Fold preferences use the full title path
and backend, so children with the same title in different groups are independent.
As with flat sections, the selected conversation stays visible when folded.

## Phone swipe actions

The [row action contract](../../src/shared/sidebar_script/arrangement.ts) adds a
swipe direction to actions for the rows a section lists. Each side shows its
first applicable actions in script order, up to three that fit beside the row.
Custom actions show their names in the tray. `swipeOnly: true` hides a tag
action from desktop buttons and the quick phone hold strip. Rows with no swipe
actions do not slide. A subagent shown under another row inherits its section's
built-in `do` commands, not its tag actions. These commands act on the subagent
itself. To give a subagent different swipes, list it explicitly in a section.

```js
rowActions: [
  { label: "Archive", icon: "archive", set: "archived", swipe: "left" },
  { label: "Delete", do: "delete", swipe: "left" },
  { label: "More", do: "more", swipe: "left" },
  { label: "Read or unread", do: "toggleUnread", swipe: "right" },
  {
    label: "Pin",
    icon: "pin",
    set: "pinned",
    unless: "pinned",
    swipe: "right",
  },
];
```

Built-in commands do not take tag changes. More opens a list with action
names. You can also hold the row and choose Swipe actions, or focus the row's
Actions button with the keyboard. Read or Unread uses this row's server state,
and Delete asks to confirm deletion of the agent and its subagents. A full swipe uses the first action unless it has `fullSwipe: false`.
For Delete, `fullSwipe: true` explicitly allows the swipe to open confirmation;
it never confirms deletion. In the built-in Inbox, a full left swipe archives
and Archive → Restore reverses it.

## Actions that ask for a tag

Row and section actions may use `{ label: "Tag…", icon: "tag", ask: "tag" }`.
The name box suggests live custom tags across the operator's rows, with fuzzy
filtering and arrow-key selection. Typing normalizes names to at most 24
lowercase letters, digits and hyphens (for example, `Recurse Dev` becomes
`recurse-dev`). Enter sets the typed name or selected suggestion; tapping a
suggestion picks it. Escape or clicking outside cancels. The reserved tags
`archived`, `snoozed` and `pinned` cannot be chosen here.

`{ label: "Remove tag…", ask: "tag", clear: "ask" }` removes a chosen tag
instead; it suggests only custom tags currently on the targeted rows and refuses
other names. Fixed `set` names still apply. For setting a typed tag, fixed `set`
and `clear` names apply in the same change. Changes are operator-authored.
Section tag actions default to their section's rows, or may specify `rows` explicitly;
they confirm the target count before applying.
Returning a child renders it as a normal row, without duplicating it
in its root's visible subtree. Omitted roots go to Unsorted; omitted descendants
retain normal tree navigation.

## Starting agents

New agent opens its draft immediately. Export `export const newAgent = { ask: "tag" };`
to show an optional tag control below its model picker, including on phones and
connected backends. The control opens the same tag box; No tag clears the choice.
Without this export, the draft has no tag control.

Section actions may use `{ label: "New agent", icon: "new", start: true, set: "recurse" }`
to open a top-level draft with those custom tags preselected, still changeable
or clearable in the tag control.
`set` may also be a list. Start actions cannot use row targets, conditions, `clear`,
`ask` or `until`, and cannot appear in `rowActions`. The example's project
sections use this action (hold the header on phones).

Optional per-tag defaults use `newAgent.defaults = { recurse: { effort: 3 } }`
in the exported object. Effort is 1–6 and remains editable in the draft; choosing
a tag applies its default. For preselected tags, the first match in `set` order supplies it. Working directory is not a New agent
input, so scripts cannot default it.

As before, the server creates the agent on its first message, not when its draft
opens. Tags are operator-authored and saved in that initial transaction, so the
agent appears directly in its tag section. Connected backends use the same
creation request; older backends must be updated to support initial tags.

## Rules for changes

Keep browser and server dry-run rows identical. Keep scripts stateless and
preserve the built-in root-only arrangement. Keep imports from `web/conversation/`,
`web/artifacts/`, `web/panes.ts`, `web/dock/` and `web/comments.ts` in the root
`web/sidebar.ts`, not in this folder. The module entry uses only named exports;
in this folder, import directly from the file that owns the code.
