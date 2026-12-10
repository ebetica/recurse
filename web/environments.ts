// The environments agents run on, read once per page and replaced whenever
// Settings adds or removes one; listeners repaint the environment chips and the
// new-agent picker on change.
import { html, nothing, type TemplateResult } from "lit";
import { call } from "./api.js";
import type { ConfiguredEnvironment } from "../src/shared/api/index.js";
import { shortEnvironmentLabel } from "../src/shared/environment_label/index.js";
import { parseConversationId } from "./backends/conversation-id/index.js";

export type Environment = Omit<ConfiguredEnvironment, "status"> & {
  status: ConfiguredEnvironment["status"] | "unknown";
};

const CHANGED = "recurse:machines";
let current: Environment[] | null = null;
let loading: Promise<Environment[] | null> | null = null;

/** Read the list once; later calls share the read or its result. */
export function environments(): Promise<Environment[] | null> {
  if (current) return Promise.resolve(current);
  loading ??= call("GET /api/v1/environments")
    .then(async (response) =>
      response.ok ? (await response.json()).environments : null,
    )
    .catch(() => null)
    .then((list) => {
      loading = null;
      // Invariant: a failed read (signed out, offline) is not retried on
      // every paint; chips and the picker stay hidden until Settings reads.
      if (list) rememberEnvironments(list);
      else current = [];
      return list;
    });
  return loading;
}

export function rememberEnvironments(list: Environment[]): void {
  current = list;
  window.dispatchEvent(new Event(CHANGED));
}

export function onEnvironmentsChange(listener: () => void): void {
  window.addEventListener(CHANGED, listener);
}

/**
 * The chip label for an agent placed on another environment: shown only while
 * this Recurse has environments besides the local one.
 */
export function environmentChip(
  environment: string | undefined,
): string | null {
  if (!environment || environment === "local") return null;
  if (current === null) {
    void environments();
    return null;
  }
  return current.length ? environment : null;
}

/** A sidebar row's environment chip; remote Recurses' agents never show one. */
export function environmentRowChip(
  id: string,
  environment: string | undefined,
): TemplateResult | typeof nothing {
  const label = parseConversationId(id).label
    ? null
    : environmentChip(environment);
  return label
    ? html`<span class="badge environment-chip" title=${`Environment: ${label}`}
        >${shortEnvironmentLabel(label)}</span
      >`
    : nothing;
}
