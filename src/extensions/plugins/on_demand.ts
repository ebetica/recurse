// Tools an agent loads when it needs them, the user's plugins' too. The prompt
// names each one and what it is for; Pi's tool_search then adds its definition
// after the messages so far. The section must not change on a load, which would
// resend it.
import { defineExtension, section } from "@earendil-works/pi-durable";
import { createToolSearchTool } from "@earendil-works/pi-durable/tool-search";

export function onDemandTools() {
  return defineExtension({
    name: "tool-search",
    tools: [
      {
        ...createToolSearchTool(),
        description:
          "Load a tool named in tools_on_demand, by its exact name. You can call it from your next step.",
      },
    ],
    sections: [
      section("tools_on_demand", ({ agent }) => {
        const visible = new Set([...agent.tools, ...agent.deferred]);
        const lines = agent.extensions
          .flatMap(({ tools = [] }) => tools)
          .flatMap((tool) => {
            if (!tool.deferred || !visible.has(tool)) return [];
            const hint =
              "hint" in tool && typeof tool.hint === "string"
                ? tool.hint
                : tool.description.trim().split("\n")[0]!.slice(0, 200);
            return hint ? `- ${tool.name}: ${hint}` : [];
          });
        return lines.length
          ? `If you don't have one of these tools yet, load it with tool_search (scripts can call it without loading):\n${lines.join("\n")}`
          : undefined;
      }),
    ],
  });
}
