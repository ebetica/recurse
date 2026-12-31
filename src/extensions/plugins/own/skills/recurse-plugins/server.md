# Plugins: server.ts and contract.ts

Read [SKILL.md](SKILL.md) first. The types are in `$RECURSE_SRC/src/plugin.ts`.

## Tools, prompt and skills

Wrap `agent.tools` or `agent.prompt`. Return a list at once, not a promise.

- To add a tool, put it after `...next(agent)`. It can return text, a JSON object or Pi's result.
- To change a tool, return the list with a changed copy in its place: `next(agent).map((tool) => tool.name === "bash" ? { ...tool, description } : tool)`. Of two tools with one name, the later wins.
- A tool with `deferred: true` is in the prompt with only its name and the first line of its description. To supply a shorter hint, use `...onDemand("what it does")` from `recurse/plugin` instead. Agents load the rest when they need it.
- A prompt section has a `key` and a `render` function that returns its text, or nothing to leave it out.
- Side conversations share the agent's tools and prompt. At each call, get the agent with `agent.agentOf(conversationId)` and its environment with `agent.environment(id)`. A tool finds `conversationId` on its second argument, a section on its first.
- An agent whose permission set lists tools gets this plugin's new tools only if the set includes `plugin:<name>`. `agent.permissions?.()` tells what the agent may do, where it may write and where a write really ends up.
- `skills/` is listed in every agent's prompt. With `"skills": "on-demand"` in `plugin.json`, skills are only in the menu of the message box.

## Tool calls

Recurse calls `tool.call` before a tool runs, and again with `call.result` when it has one. Before, return changed `arguments`, a reason to `block` or a `result` to use instead. After, return a changed `result`. This blocks a command for every agent:

```ts
wrap("tool.call", (next) => async (call, agent) => {
  if (!call.result && /\bgit push\b/.test(String(call.arguments.command)))
    return { block: "Ask the user to push." };
  return next(call, agent);
});
```

`command.run` changes only the bash text that runs, including on other environments, after permission checks and safety review. The changed text isn't reviewed again; if a wrapper fails, Recurse uses the result of `next` or calls it with the original text. Use `tool.call` to block a command or have changes reviewed.

`agent.start` can return `env` for the agent's later `bash` commands, and `tool.call` can return `changes` to them with a result. A `hook` named `plugin:<name>` counts while the plugin wraps `agent.start`; list other sources with `environmentSources`. Recurse's, Pi's, Bun's and Node's own variables can't be set.

## Follow agents

- `on(type, listener)` listens to an API event, such as `agent.created`, `agent.finished` or `message.arrived`. All of them are in `$RECURSE_SRC/src/shared/api_v1_schema/events.ts`.
- On `agent.finished` the listener also gets the agent. Pass work that still needs its session to `agent.waitUntil(work)`.
- Wrap `agent.start` to add text to a run, `agent.request` to change what the model gets, `agent.finish` to give the agent more to do, and `agent.compact` to write the summary yourself.
- These parts and `tool.call` get an `agent` too. `await agent.key()` gives the conversation and run. `await agent.scope()` gives the working directory, variables and connection on `agent.environmentName`.
- Wrap `agent.open` to prepare something before an agent's first request. It also runs for agents that are already open. Clean up when the agent's or the plugin's `signal` aborts, and pass that work to `waitUntil`.
- In `agent.open`, register `scripts(agent, {prepare, finish, idle})` to follow scripts even in the background. Refresh `agent.tools` in `prepare(code?)` (no code on recovery). Use `await agent.scope()` after opening for the current directory, variables and connection.
- `on("agents.ready", listener)` runs after Recurse reopens unfinished work and after a plugin is turned on. Check `withQuestions().complete` before marking a notice delivered to all waiting agents.
- `activity(agent, label)` shows work in the agent's status until you call the function it returns.
- Wrap `agent.notes` before a new input: await `next(input)`, then `input.send(text, stableId)` for each note. Recurse reviews and stamps it. Stop on false. `input.accepted(callback)` runs only after admission of the input and notes.
- Wrap `agent.revisions` to add a map of change markers under your plugin's name to the result of `await next(agents)`. You get the live ids once per tree read.
- Server events `server.ready` (listening), `environment.connected` (with `environment`), and `agent.cleanup` (retiring files for `agent`, including orphan files) wait for `event.waitUntil(work)`. Rejection fails that step.

## Sign-in, access and the safety review

A plugin may change these too, when you were asked to.

- Wrap `models.providers` with `next => () => [...next(), {name, models, signIn}]`. Use a custom endpoint with `env_key`, supply `signIn` instead of a key, or omit `models` to sign in to a custom endpoint from Settings. Recurse stores and refreshes the token. Return the list synchronously; fetch models ahead of time, cache them and reapply the plugin to reload.
- In `signIn`, return a link and private state from `start`. `finish` gets the pasted code, or `undefined` if `start` returned a device code. Wait for approval in that case, and stop on abort. See `ModelProvider` in `src/plugin.ts`.

Turning on a plugin activates its changes to guest access, tool review and sign-in. Settings → Plugins shows an icon for each. Sign-in changes work only while Recurse has a password.

- At `/access`, `api` changes the password and two-factor sign-in (both need the current password), makes and removes API keys and share links, and shows their status. At `/providers` it signs in to AI providers.
- `http.request` gets requests after sign-in, but none from people with a share link and none that manage plugins.
- Wrap `request.sign-in({method,url,headers,signal})` (no body or form_post). Return `next(request)`, `"signed-in"` (a session, needs a password set), false or a page Response. Only a page visit can start a session or show your Response. Put pages, assets and callbacks under `/login` so a share cookie doesn’t get in the way. After sign-out wait for a click there rather than signing in again automatically. POST /login and /plugins/off stay built-in; proxy owners go first.
- Wrap `request.guest(link, request)` to allow or refuse more after sign-in. Call `next(link, request)` to keep the rule, return false to refuse, true for unscoped access, or `{scope:"agent", write:"json"}` to check the agent query and require a messaging link and JSON. Errors refuse access; owner-only and plugin management routes stay closed.
- Changing a tool in its place adds no safety review. A new tool is reviewed, and so is a second one with the name of an existing tool.
- `tool.review(call, agent)` sees only calls that would go to review, as `tool.call` changed them. Return `next(call, agent)` for the usual review, `{allow:true}` or `{block:"reason"}`. Errors leave the decision to the usual review.
- `/plugins/off` and the sign-in page never go through a plugin.

Use `api` for conversations, not their files in the data folder.

## Contracts between plugins

`contract.ts` holds names and shapes, so others can import it while the plugin is off:

```ts
import { contract, method, part } from "recurse/plugin";
import { Type } from "typebox";

export const polls = contract("polls", {
  close: method(Type.Object({ id: Type.String() }), Type.Object({})),
});
export const pollTitle = part<(title: string) => string>("polls.title");
```

- The contract has the plugin's own name, and a plugin has one. In `server.ts`, `provide(polls, { close: async ({ id }) => ({}) })` gives each method its function.
- `const title = provide(pollTitle, (text) => text)` makes a part. Call `title`, and other plugins' wrappers run too.
- Others import it from `../polls/contract`, and one of Recurse's own from `recurse/<name>`, such as `recurse/memory`. They call `use(polls)?.close({ id })` and `wrap(pollTitle, …)`. `use` returns undefined while the other plugin is off, except for a plugin with `"switch": "agent"`, such as Artifacts: its functions stay.
- `"needs": ["polls"]` in `plugin.json` is for a plugin you can't work without. Turning that one off stops yours too, unless its functions stay.
- An update that no longer fits a plugin using it is refused, and names that plugin.
- Each method also answers POST at `/api/v1/plugins/<name>/<method>`. An agent whose permission set lists tools or environments can call it only if its tools include `plugin:<name>` and its environments, if listed, include `home`. Pass `{ ownerOnly: true }` as the third argument of `method` to refuse all agents' commands.

## Ask the user

To show a question on a card above the message box, import `questions` from `recurse/questions` and call `use(questions)?.ask({ agent, question, answers, handler: { name, data } })`. In a tool, pass `{ api, context }` from its second and third arguments as the second argument, so that a retry doesn't ask twice. The answer reaches the agent as a message. To act on it, wrap `answered`, check `handler.name`, and return text to add to that message. It can get the same answer again after a crash. In `web.ts`, wrap `control` to put an action of your own on the card.

## Files, processes and other computers

- `files(environment?)` opens files, and `connection(environment?)` starts processes, on any connected environment. Without a label they use `home`, the default one.
- `environmentSupplier(label)` gives the title of the plugin supplying that name, or `undefined` if none does.
- Wrap `environments` to append machines synchronously. Give each pairing a new, persistent, non-secret ID. Call `recovery?.removed()` only if you know that pairing is gone. Call `environmentsChanged()` on changes, passing the label on connect. Wrap `environment.exists` to report names you know without starting or reserving a machine; delegate the rest to `next`. Wrap `environment.place` to reserve a label until `settled`.
- `agents()` includes `_home`. Never delete folders if it returns null. Forward agent requests with `agentRequest(request, label)` using the connection's label, not a request field.
- Shipped plugins only: `commands/<word>.ts` runs as `./recurse <word>` even when off. Export a default function taking `{args, root, release, api, leaveAgentShell, retire, sweepTrash}` (see `src/plugin_command.ts`).
- `instanceEnv` and `trashDir` belong to the server, not the agent's environment.
- `const request = providerFetch(name)` uses a provider sign-in without giving you its token. Before each `request.send(url, init)`, await `request.prepare()`, then check for cancellation. Send only to the intended service.
- `withFileLock(path, work)` from `recurse/files` makes writers to one path wait for each other, also across plugins and during an update.
- For bounded reads and binary command output on another environment, extend `RemoteFiles` from `recurse/files` with `files()` and `connection()`.
- `checkMarkdown(bytes)` checks a large Markdown document without blocking the server. It returns what is wrong, or null.
- A `*.worker.ts` next to `server.ts` is built as `*.worker.js` next to `server.js`. A `child.ts` is bundled there too, to run as a process of its own.
- List other files next to `server.ts` in `plugin.json` to copy them next to `server.js`: `"files": ["helper.sh"]`.
- Packages you install in the plugin's folder are built in. Keep `bun.lock` there: each build installs from it, without running install scripts.

You can also import Node's and Bun's modules, `typebox`, Pi's packages (`@earendil-works/…`), `@ff-labs/pi-fff`, and:

- `recurse/files`: File operations that stay in an opened folder, file locks, process identity checks, atomic JSON, bounded reads on another environment, moving a folder to the trash, `CHECKOUT_ROOT`, `findGit`
- `recurse/json-lines`: `jsonLine`, `jsonLineReader` and `stdinLines`, to talk to a child process
- `recurse/utils`: `abortable`, `withTimeout` and their errors, timings, counts and model traces, and quoting for message and reminder markers
- `recurse/theme`: `currentTheme()`, `defaultThemeCss`, `FONT_SANS` and `FONT_MONO`
- `recurse/permissions`: Permission checks and their wording
- `recurse/markdown`: Recurse's Markdown rendering, and `documentMarkdownComplexity` to check a document's size first
- `recurse/documents`: `isTextEditorTarget` and `isNativeActivationKey`, for keys in the page

## Starting, stopping and order

- `"switch": "agent"` in `plugin.json`: turning it off takes its tools, prompt and skills from agents but keeps serving its data and functions, including for plugins that need it.
- `beforeEnable(async (signal) => …)` runs before the plugin is turned on, not at a restart. Throw to keep it off. Stop when `signal` aborts: the switch was cancelled. A second call replaces the first check.
- When the whole server shuts down, the plugin's `signal` aborts with `signal.reason === "server shutdown"`.
- `waitUntil(work)` lets cleanup finish before Recurse shuts down.
- A timer starts again with the plugin. To know when it last ran, write that to `dataDir`.
- For work that must go on after a restart, register a Pi task with `task((agent) => defineTask(…))`, and start, list and signal it with `tasks(agent)`. When a build stops, `runtime.signal` aborts. The task waits for its definition and resumes at its last checkpoint, so make each phase safe to run twice. `$RECURSE_SRC/src/extensions/plugins/questions/questions.ts` is an example.
- `order` in `plugin.json` is 1000 by default. Plugins with a lower number come first, and later ones wrap around them. Equal numbers go by name. Plugins without a number come after those with 1000, in the order they were installed.
