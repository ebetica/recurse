import { html, nothing } from "lit";
import type { PluginWeb } from "recurse/plugin";

export default (recurse: PluginWeb) =>
  recurse.wrap(
    "sidebar.row",
    () => (agent) =>
      html`<span class="title">${agent.title}</span> ${agent.status ===
        "running"
          ? html`<span class="badge accent">Working</span>`
          : nothing}`,
  );
