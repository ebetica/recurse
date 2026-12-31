// The chip shows the agent's saved placement, even when the machine is unavailable.
import { html, nothing, type TemplateResult } from "lit";
import { shortEnvironmentLabel } from "../src/shared/environment_label/index.js";

export function environmentChip(
  environment: string | undefined,
): string | null {
  return environment && environment !== "local" ? environment : null;
}

export function environmentRowChip(
  environment: string | undefined,
): TemplateResult | typeof nothing {
  const label = environmentChip(environment);
  return label
    ? html`<span class="badge environment-chip" title=${`Environment: ${label}`}
        >${shortEnvironmentLabel(label)}</span
      >`
    : nothing;
}
