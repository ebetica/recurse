// Settings and question cards use the existing owner addresses, including on older remotes.
import type { PluginWeb } from "recurse/plugin";
import { control } from "recurse/questions";
import { McpSignIn, mcpBackend } from "./web-card";

export default function (page: PluginWeb) {
  const local = mcpBackend(page, "");
  page.wrap(
    control,
    (next) => (agent, question, paint) =>
      question.signInTo
        ? new McpSignIn(
            agent,
            question.signInTo,
            paint,
            local,
            page.pasteSignInForm,
          )
        : next(agent, question, paint),
  );
  const build = page.settingsBuilder(() => import("./web-settings"));
  page.wrap("settings.sections", (next) => (remote) => [
    ...next(remote),
    {
      title: "MCP servers",
      cat: "plugin:mcp",
      build(body, detail) {
        build(body, remote, detail);
      },
    },
  ]);
}
