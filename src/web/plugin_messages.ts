// What a plugin's server.ts sends to an agent, stamped as the plugin's.
import type { DeliverOptions } from "../agents/supervisor/delivery";
import type { PluginSender } from "../extensions/plugins/own";

export function createPluginSender(delivery: {
  deliver(
    cid: string,
    content: string,
    options: DeliverOptions,
  ): Promise<string | null>;
  requestRun(cid: string): void;
}): PluginSender {
  return async (name, title, agent, text, note) => {
    if (typeof text !== "string" || !text.trim())
      throw new Error("The message must be a string with some text.");
    if (note === "platform") {
      await delivery.deliver(agent, text, {
        requestLegacyRun: false,
        nextTurnOnly: true,
        source: "platform",
        origin: "platform",
      });
      return;
    }
    const id = await delivery.deliver(agent, text.trim(), {
      requestLegacyRun: false,
      nextTurnOnly: !!note,
      origin: "plugin",
      sender: `plugin.${name}`,
      senderTitle: title,
    });
    if (id === null)
      throw new Error("There is no such agent, or it can't take messages.");
    if (!note) delivery.requestRun(agent);
  };
}
