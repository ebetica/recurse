// Plugin work visible in agent status and the work that must read a session before clear.
import type { WorkScope } from "../../../plugin";
import type { DurableHost } from "./host";
import type { RunEnd } from "../follow";

export type RunningHook = { label: string; at: number };
export class PluginWork {
  private readonly live = new Map<string, Set<RunningHook>>();
  private readonly preparing = new Map<string, Set<Promise<unknown>>>();
  constructor(private readonly host: DurableHost) {}
  readonly activity = (cid: string, label: string) => {
    const { host } = this;
    const live = this.live.get(cid) ?? new Set<RunningHook>();
    const row = { label, at: Date.now() };
    this.live.set(cid, live.add(row));
    host.viewChanged(cid);
    return () => {
      live.delete(row);
      if (!live.size) this.live.delete(cid);
      host.viewChanged(cid);
    };
  };
  running(cid: string) {
    return [...(this.live.get(cid) ?? [])];
  }
  settled(cid: string, scope: WorkScope, end: RunEnd) {
    return this.host.ownPlugins?.calls.notify(
      { type: "agent.finished", agent: cid, ...end },
      {
        root: cid,
        scope,
        waitUntil: (work) => {
          const pending =
            this.preparing.get(cid) ?? new Set<Promise<unknown>>();
          this.preparing.set(cid, pending.add(work));
          const done = () => {
            pending.delete(work);
            if (!pending.size) this.preparing.delete(cid);
          };
          void work.then(done, done);
        },
      },
    );
  }
  async prepared(cid: string) {
    await Promise.allSettled(this.preparing.get(cid) ?? []);
  }
}
