// Environment labels name the computers agents run commands on. They allow 63
// characters, the length of a DNS label, so automated names such as Kubernetes
// pod names (DNS labels themselves) fit unchanged. Chips show at most 6.

export const LOCAL_ENVIRONMENT = "local";

/** A label: 1-63 lowercase letters, digits or dashes, starting alphanumeric. */
export const ENVIRONMENT_LABEL_PATTERN = "^[a-z0-9][a-z0-9-]{0,62}$";

export function validEnvironmentLabel(value: unknown): value is string {
  return (
    typeof value === "string" &&
    new RegExp(ENVIRONMENT_LABEL_PATTERN, "u").test(value)
  );
}

/** The label as a chip shows it: up to 6 characters, else the first 5 and "…". */
export function shortEnvironmentLabel(label: string): string {
  return label.length <= 6 ? label : `${label.slice(0, 5)}…`;
}
