// Load the Hooks editor alongside Settings, not with the conversation.
import type { PluginWeb } from "recurse/plugin";
export default function (page: PluginWeb) {
  const build = page.settingsBuilder(() => import("./web-settings"));
  page.wrap("settings.sections", (next) => (remote) => {
    const sections = next(remote);
    if (remote) return sections;
    return [
      ...sections,
      {
        title: "Hooks",
        cat: "plugin:hooks",
        build(body, detail) {
          build(body, remote, detail);
        },
      },
    ];
  });
}
