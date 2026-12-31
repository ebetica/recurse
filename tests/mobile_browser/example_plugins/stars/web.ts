import { html } from "lit";
import { classMap } from "lit/directives/class-map.js";
import type { PluginWeb } from "recurse/plugin";

export default async (recurse: PluginWeb) => {
  let stars: string[] = await (await recurse.fetch("/stars")).json();
  const toggle = async (id: string) => {
    const body = JSON.stringify({ id });
    const reply = await recurse.fetch("/stars", { method: "POST", body });
    stars = await reply.json();
    recurse.repaint();
  };
  recurse.wrap("message.footer", (next) => (message, agent) => {
    const { id } = message;
    if (!id) return next(message, agent);
    const on = stars.includes(id);
    return html`<div style="display:flex;align-items:center;align-self:stretch">
      <button
        type="button"
        class=${classMap({ "btn quiet sm star": true, starred: on })}
        aria-pressed=${String(on)}
        @click=${() => toggle(id)}
      >
        ${on ? "★ Starred" : "☆ Star"}
      </button>
      <div style="flex:1">${next(message, agent)}</div>
    </div>`;
  });
};
