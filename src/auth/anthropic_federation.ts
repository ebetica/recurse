// Pi resolves these settings; the Anthropic SDK reads the projected identity.
const required = [
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
];

export const federationVariables = [
  ...required,
  "ANTHROPIC_WORKSPACE_ID",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
];

export function hasAnthropicFederation(
  env: Readonly<Record<string, string | undefined>> | undefined,
): boolean {
  return required.every((name) => env?.[name]);
}
