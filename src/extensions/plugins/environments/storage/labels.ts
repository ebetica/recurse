// Machine names are DNS labels, without dots.
export function validEnvironmentLabel(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/u.test(value);
}
