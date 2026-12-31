// One visible-tab SSE connection carries home and remote tag invalidations
// and the home theme version, applied at once instead of on the next probe.
// The usual loaders still own snapshots, errors, and stale-read fencing; polls
// remain the fallback for disconnected streams and older servers.
import {
  openSharedStream,
  type SseConnection,
} from "../../connection/index.js";
import { apiPath } from "../../../src/shared/api/index.js";
import { refreshTheme } from "../../live-theme/index.js";
import { PLUGINS_CHANGED } from "../../ui-events.js";
import { embedded } from "../../state.js";
import { backends, findBackend, treeOf, type ApplyTree } from "../index.js";
import { refreshChangedRemoteTrees } from "./discovery.js";

export function startTreeEvents(apply: (label: string) => ApplyTree): void {
  let stream: SseConnection | null = null;
  let current = "";
  let catchUp = false;
  const sync = () => {
    const labels = backends().map((backend) => backend.label);
    const next = !embedded && !document.hidden ? JSON.stringify(labels) : "";
    if (next === current) return;
    const wasOpen = stream !== null;
    stream?.close();
    stream = null;
    current = next;
    if (!next) {
      catchUp ||= wasOpen;
      return;
    }
    let initial = !catchUp;
    catchUp = false;
    stream = openSharedStream(
      apiPath("GET /api/tree/events", {
        query: {
          backend: labels.filter(Boolean),
          version: document.body.dataset.version,
        },
      }),
      {},
      {
        onEvent: (kind, _id, data) => {
          if (kind === "theme") {
            void refreshTheme(JSON.parse(data)).catch(() => {});
            return;
          }
          if (kind === "page-plugins") {
            window.dispatchEvent(
              new CustomEvent(PLUGINS_CHANGED, { detail: JSON.parse(data) }),
            );
            return;
          }
          if (kind !== "changed") return;
          if (initial) {
            initial = false;
            return;
          }
          const labels: unknown = JSON.parse(data);
          if (!Array.isArray(labels)) return;
          const remote: string[] = [];
          for (const label of labels) {
            if (typeof label !== "string") continue;
            const backend = findBackend(label);
            if (!backend) continue;
            if (label) remote.push(label);
            else void treeOf(backend).refreshChanged(apply(label));
          }
          if (remote.length)
            refreshChangedRemoteTrees(remote, (label, read) =>
              apply(label)(read),
            );
        },
        onFailure: () => {},
      },
    );
  };
  window.addEventListener("recurse:backends-change", sync);
  document.addEventListener("visibilitychange", sync);
  sync();
}
