// Instance-local notices. No history or subscriber work on the publisher's stack.
import { watch, type FSWatcher } from "node:fs";
import type { RecurseEvent } from "./shared/api_v1_schema/events";

type Listener = (event: RecurseEvent, previousParent?: string) => void;

export class RecurseEvents {
  private readonly listeners = new Set<Listener>();
  private settings?: FSWatcher;
  constructor(
    private readonly configDir: string,
    private readonly failed: () => void,
  ) {}

  subscribe(
    listener: (event: RecurseEvent) => void,
    visible?: (event: RecurseEvent, previousParent?: string) => boolean,
  ) {
    const receive: Listener = (event, previousParent) => {
      // Check the tree before a deleted subtree loses its parent links.
      if (visible && !visible(event, previousParent)) return;
      setImmediate(() => {
        if (this.listeners.has(receive))
          void Promise.resolve()
            .then(() => listener(event))
            .catch(this.failed);
      });
    };
    this.listeners.add(receive);
    if (!this.settings) {
      try {
        const watcher = watch(this.configDir, (_, file) => {
          if (file?.endsWith(".json") || file === "sidebar.js")
            this.publish({ type: "setting.changed" });
        });
        this.settings = watcher;
        watcher.on("error", () => {
          if (this.settings === watcher) this.settings = undefined;
          watcher.close();
          this.failed();
        });
      } catch {
        this.failed();
      }
    }
    return () => {
      this.listeners.delete(receive);
      if (!this.listeners.size) {
        this.settings?.close();
        this.settings = undefined;
      }
    };
  }

  publish(event: RecurseEvent, previousParent?: string) {
    Object.freeze(event);
    for (const receive of this.listeners) {
      try {
        receive(event, previousParent);
      } catch {
        this.failed();
      }
    }
  }
}
