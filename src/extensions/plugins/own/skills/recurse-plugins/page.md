# Plugins: web.ts, Settings and page files

Read [SKILL.md](SKILL.md) first. The parts are in `$RECURSE_SRC/src/shared/extension_points/points.ts`, and what `web.ts` gets is `PluginWeb` in `$RECURSE_SRC/src/shared/plugin.ts`.

Set `"guests": true` in `plugin.json` to run `web.ts` and its `style.css` for people with a share link too. They get no `page/` files or plugin settings, and the link still limits what they can read or change.

## Draw in the page

- Return something to draw: a Lit template, text, a DOM node or a list of these. To add to a part, return it with yours: `` html`<small>Hi</small>${next(message, agent)}` ``.
- `message.link` gets `{ action, href }`. For `show`, change `anchor` in place; for `open`, call `preventDefault()` to handle the click; `history` replays the address without an anchor. Call `next` for other links.
- Add `{ name, description, run(text), alternateSend: { label, empty, disabled? } }` to `composer.commands` for a text-only command in an existing conversation. The first alternate also gets hold Send and Ctrl/Cmd+Enter. `label` names the action, `empty` explains missing text and `disabled` says why the action is unavailable. `run` can return a promise that resolves with an error message or nothing on success.
- `composer.start(agent, canAttach)` draws before the effort level. Set `"composerStart": true` in `plugin.json` to show a + in that space while the page loads. `page.attach(files)` adds a list of browser Files to the current draft and returns false if none could be added. Turning off your plugin doesn't cancel uploads.
- For a dialog, `const dismiss = page.history().dismissOnBack(() => dialog.close())` closes it on navigation. Call `dismiss()` to close it yourself and remove its Back step on phones.
- `page.panes` adds panes with their own controls, navigation, badges and remembered selection; see `Pane` in the parts file. Draw immediately in `render`, then fill in slower content when it arrives.
- `recurse/comments` attaches text and image comments to a document viewer; `threads` registers how to save and send them, including after reload.
- A pane’s menu button with `aria-haspopup="menu"` and `aria-expanded` gets Escape and menu key handling.
- Wrap `file.view` to show another kind of file in the Explorer, Files and links from Artifacts. Check `file.name`, draw in `body` and return `{}`, or return `next(body, file, signal)` for other files. Stop when `signal` aborts. Changing the `file.view` wrappers ends the signal and redraws open files with their current text. Call `file.edit.change` for each edit so the next viewer receives unsaved text. To draw a file yourself, `await page.view(body, { agent, name, url }, signal)` includes plugins too. Add `text` if you have it; to edit, pass both `text` and `edit` (see `ShownFile` in the parts file).
- An optional fourth argument to `page.view` takes `ready(view, signal)` after every draw, including redraws when plugins change, and `draw(body, signal)` for your own default viewer when a plugin doesn’t replace the file.
- `page.openImage(agent, { name, url }, { gallery, opener })` opens the picture viewer. The optional gallery lists images to step through; `opener(image)` returns the element to focus on closing. `page.showChanges(agent, path)` opens Changes at an absolute path, or returns false if it isn’t listed.
- `recurse/document-view` opens file tabs, Markdown, reviews and images with the page’s own viewers.
- `recurse/ui` provides buttons’ icons, focus, pane navigation (including `scrollPane`), clipboard and notices.
- Set `data-local-keys` on a control to keep the page’s shortcuts out of it and its children.
- `recurse/api` builds typed API addresses and reads agent links. Use `agentLinkUrl(location.href, id, false)` to make one.
- `page.sideChats()` lists side chats in the current tree. Match `side_of` to the parent agent’s id. Listen for `recurse:tree-authoritative` on `window` for updates, or call `await page.refreshAgents()` after a change.
- To open an item in its own tab, give the pane a `tab(key)` that returns a pane without `id` or `tab`, or null for an invalid key. Call `page.pane(id).tab(key)` to open or focus it. The layout saves the key, not the contents. Use `guardClose` on the item to keep unsaved edits open through a plugin update or switch-off; call `retry` when safe.
- To protect edits even after the pane is gone, call `page.guardStop(retry => …)`. Return false until it’s safe to stop, then call `retry()`. `page.agent(id)?.removed` is true only when two consecutive complete agent lists omit a previously listed agent.
- `visit(agentId)` on a pane runs on agent selection, even when the pane is closed. Schedule work with `page.pane(id).read(agentId, load)` so it waits for the conversation. `page.pane(id).close()` closes your pane.
- `page.agent(id)?.revision` is your `agent.revisions` marker. Listen for `recurse:revision:<name>` and `recurse:ui-refresh` on `window` and check `event.detail.agentId` to refresh it.
- Use `page.agent()` and `page.access()` to read current state, `pane(id)`, `history()` and `drafts(agent)` for your views, `upload` for files and `send(agent, text)` to send as the person at the page: true means accepted; on failure you get false and keep the text.
- Call `repaint()` after your data changed.
- `fetch(path)` calls this plugin's own routes. `fetch(new URL(path, location.origin))` calls any address of this Recurse.
- `use` calls other plugins' functions, as in `server.ts`. `provide(part, base)` makes a part of the page that others can wrap.
- `remote(label).call` sends a request to a connected Recurse (`""` for this one). Its third argument accepts `idleMs` or `timeoutMs`, and `availability: "core"` for actions that affect connection status. Use `copyText` and `pasteSignInForm` for the page's clipboard and sign-in controls.
- `confirm({ title, keep, confirm })` asks before a change.
- Follow `$RECURSE_SRC/.agents/skills/ui-design/SKILL.md` for how things should look and work.

For a change that no part covers, use the DOM or replace a file. An update of Recurse may break either.

## Settings rows

Export `settings` from `contract.ts`. Settings → Plugins then shows a row for each value under the plugin:

```ts
import { Type } from "typebox";

export const settings = Type.Object({
  keepDays: Type.Integer({ title: "Keep notes for (days)", default: 90 }),
  token: Type.Optional(Type.String({ title: "Token", secret: true })),
});
```

- Read `settings.keepDays` on the object that `server.ts` and `web.ts` get. It changes in place after a save, so don't copy it at the start.
- `description` adds help under the title.
- `secret: true` works only on a top-level field. Only `server.ts` sees the saved value; the page and the API see `true`.
- Scripts read and change the values at `/api/v1/settings/<name>`.
- Recurse keeps them in `settings.json` and `secrets.json` in the plugin's `dataDir`. A saved value that no longer fits is replaced by the default, with a note in Settings.

## A Settings section of your own

Wrap `settings.sections`, as in [the example](SKILL.md#an-example). Use a page name for `cat`, or `plugin:<name>` to put the section under that plugin in Settings → Plugins. Sections with no matching row or page appear in Plugins under their own `title`. `remote` is empty for this Recurse, or names the connected one whose settings are shown. To open the section as a sub-page or sheet, call `settingsDetail(label, value)`, the second argument of `build`, after filling `body`.

`const build = settingsBuilder(() => import("./web-settings"))` loads an editor alongside Settings. `build(body, remote)` calls its default function with `(body, page, remote)` or shows a load error and returns false.

## Replace a file of the page

A `.ts` file in `page/` replaces that file of the page: `page/sidebar/agent-row.ts` replaces `$RECURSE_SRC/web/sidebar/agent-row.ts`.

- Start with `export * from "./agent-row.original.js"`, which is Recurse's own file, and export again only what you change. Use the same imports as there.
- CSS, `index.html` and files that only a worker loads can't be replaced. Two plugins can't replace the same file.
- `apply` checks the types of the whole page. If a file stops fitting after an update, Recurse's own page is used.
