// Only the question asks for permission. The owner's answer grants it.
import { defineTool } from "@earendil-works/pi-durable";
import { Type, type Static } from "typebox";
import {
  isNarrowed,
  notAllowed,
  validSet,
  permissionLines,
} from "recurse/permissions";
import { onDemand, type PluginServer, type Agent } from "recurse/plugin";
import { ASKED, questions, type answered } from "./contract";
import { requestFolders, type FolderRequest } from "recurse/sandbox";

const MAX_ITEMS = 10;
const ONCE = "Allow once";
const ALWAYS = "Always allow";
const TREE = "Always allow for this tree";

export function requestPermissions({
  wrap,
  provide,
  use,
  tasks,
}: PluginServer): NonNullable<typeof answered.type> {
  const folders = provide(requestFolders, () => undefined);
  wrap("agent.tools", (next) => (agent) => {
    const tools = next(agent);
    const host = agent.permissions?.();
    if (!host) return tools;
    const outside = folders(agent);
    if (!outside && !isNarrowed(host.allowed())) return tools;
    return [...tools, extend(agent, use, outside)];
  });
  return async ({ handler, agent, id, answer }) => {
    if (handler.name !== "permissions") return "";
    const added = handler.data as ReturnType<typeof notAllowed>;
    switch (answer) {
      case ONCE:
        await tasks(agent).allow(id, added, "once");
        return "You may do this until this run ends.";
      case TREE:
        await tasks(agent).allow(id, added, "tree");
        return "You and every agent in your tree may do this from now on.";
      case ALWAYS:
        await tasks(agent).allow(id, added, "always");
        return "You may do this from now on.";
      default:
        return "Nothing changed: do without it.";
    }
  };
}

const parameters = Type.Object({
  folders: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), {
      description: "Folders to write in.",
    }),
  ),
  websites: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Websites your commands need, like github.com, or *.github.com for everything below it.",
    }),
  ),
  tools: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Tool names, the groups files, shell, settings, artifact and publish, mcp:<server> or plugin:<name>.",
    }),
  ),
  environments: Type.Optional(
    Type.Array(Type.String(), {
      description: "Environment labels, or new:<launcher>.",
    }),
  ),
  messages: Type.Optional(
    Type.Union([Type.Literal("tree"), Type.Literal("all")], {
      description: "Which agents to message and read.",
    }),
  ),
  reason: Type.String({
    minLength: 1,
    maxLength: 300,
    description: "What you need this for; the user reads it.",
  }),
});
const withoutSandbox = Type.Omit(parameters, ["folders", "websites"]);

function extend(
  agent: Agent,
  use: PluginServer["use"],
  outsideFolders: FolderRequest | undefined,
) {
  return defineTool({
    name: "extend_permissions",
    ...onDemand(
      `ask the user for what the task needs and your permissions refuse: ${outsideFolders ? "folders to write in, websites, " : ""}tools, environments or messaging more agents.`,
    ),
    description: `Ask the user for permissions you don't have: ${outsideFolders ? "folders to write in outside your own, websites, " : ""}tools, environments, or messaging more agents. Think ahead and ask for everything the task needs in one request of at most 10 items. They answer the whole list at once: only for this run, always, always for every agent in your tree, or no. They answer when they want to: go on with everything that doesn't depend on it, and end your turn only when nothing else is left. The answer arrives as a message, while you work or after; then repeat what was refused.`,
    parameters: outsideFolders ? parameters : withoutSandbox,
    async execute(
      { reason, folders = [], ...others }: Static<typeof parameters>,
      api,
      context,
    ) {
      const host = agent.permissions!();
      others.tools &&= others.tools.map(host.entryFor);
      const listed = [
        ...folders,
        ...(others.websites ?? []),
        ...(others.tools ?? []),
        ...(others.environments ?? []),
        ...(others.messages ? [others.messages] : []),
      ].length;
      if (!listed) throw new Error("List what you need.");
      if (listed > MAX_ITEMS)
        throw new Error(
          `The user wasn't asked: you listed ${listed} items, and a request can have at most ${MAX_ITEMS}. Ask for something broader that the user can understand at a glance: ${outsideFolders ? "a parent folder instead of many subfolders, or " : ""}a tool group (files, shell) instead of single tools.`,
        );
      const asked = notAllowed(
        host.allowed(),
        validSet(
          outsideFolders ? others : { ...others, websites: undefined },
          "extend_permissions",
        ),
      );
      const outside = await outsideFolders?.(folders);
      if (outside?.length) asked.folders = outside;
      const lines = permissionLines(asked, host.pluginTitle).map(
        ({ text }) => text,
      );
      if (!lines.length)
        return {
          output: [{ type: "text", text: "You already have all of this." }],
        };
      const ask = use(questions);
      if (!ask) throw new Error("Questions is not running.");
      await ask.ask(
        {
          agent: agent.id,
          question: "Allow this agent to do this?",
          detail: lines.join("\n"),
          reason,
          answers: [ALWAYS, ...(host.inTree() ? [TREE] : []), "Deny", ONCE],
          handler: { name: "permissions", data: { ...asked } },
        },
        { api, context },
      );
      return ASKED;
    },
  });
}
