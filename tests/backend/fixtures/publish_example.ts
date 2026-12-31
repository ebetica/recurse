import type { PluginServer } from "recurse/plugin";
import { Type } from "typebox";

void (({ wrap, api }: PluginServer) => {
  wrap("agent.tools", (next) => (agent) => [
    ...next(agent),
    {
      name: "publish",
      description: "Show files in the user's reply and Files pane.",
      parameters: Type.Object({ paths: Type.Array(Type.String()) }),
      execute: ({ paths }, { callId: call }) =>
        api("POST /agents/{id}/files/show", { id: agent.id, call, paths }),
    },
  ]);
});
