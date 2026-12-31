// A launcher may include credentials in a failure message.
const WORD = String.raw`\p{L}\p{N}_`;
const LABEL_COMPONENT = String.raw`\p{L}\p{N}`;
const SECRET_LABEL = String.raw`api[_-]?key|access[_-]?token|token|auth(?:orization)?|bearer|password|passwd|secret|private[_-]?key|client[_-]?secret|oauth`;
const SECRET_TOKEN = String.raw`(?<![${WORD}])(?:sk|gh[pousr])[-_][a-z0-9_-]{8,}|(?<![${WORD}])rat_[a-z0-9_-]{8,}|(?<![${WORD}])github_pat_[a-z0-9_]{8,}|(?<![${WORD}])(?:akia|asia)[0-9a-z]{12,}|(?<![${WORD}])eyj[a-z0-9_-]{12,}\.[a-z0-9_-]{8,}`;
const CREDENTIAL_FIELD = String.raw`(?:(?:x[-_])?(?:${SECRET_LABEL}|subscription[-_]key|(?:auth|refresh|id|session)[-_]?token)|proxy-authorization|ocp-apim-subscription-key)`;
const FIELD_START = String.raw`(?<![${WORD}.-])`;
/** Identify a secret component once, then consume the whole joined label. */
const JOINED_SECRET_FIELD = String.raw`(?=(?:[${LABEL_COMPONENT}]+[_-])*?(?:${SECRET_LABEL})(?![${LABEL_COMPONENT}]))[${LABEL_COMPONENT}]+(?:[_-][${LABEL_COMPONENT}]+)+`;
const VALUE = String.raw`[^\s\x85"',;&]+`;
// Prefix groups are matched forward and kept; whitespace lookbehinds are quadratic.
const CREDENTIAL_TOKEN_RE = new RegExp(
  [
    String.raw`((?<![${WORD}])(?:bearer|basic)[ \t]+)[A-Za-z0-9._~+/=-]{8,}`,
    String.raw`(${FIELD_START}(?:${CREDENTIAL_FIELD}|${JOINED_SECRET_FIELD})["']?[ \t]*[:=][ \t]*["']?)(?!(?:bearer|basic)[ \t])${VALUE}`,
    String.raw`([?&](?:key|sig(?:nature)?)=)${VALUE}`,
    String.raw`(//)[^/\\?#\s"<>@]+(?=@)`,
    SECRET_TOKEN,
    String.raw`(?<![${WORD}])(?:AIza[0-9a-z_-]{20,}|(?:gsk|xai)[-_][a-z0-9_-]{8,})`,
  ].join("|"),
  "giu",
);
const MASK_SCAN_MAX = 16_000;
const OPAQUE_RUN_RE = new RegExp(
  String.raw`(?<![${WORD}+/-])[a-z0-9+/_-]{32,}={0,2}`,
  "giu",
);

/** Mask credential fields and prefixed tokens, keeping ordinary hashes in command output. */
function maskNamedCredentials(head: string): string {
  return head.replace(
    CREDENTIAL_TOKEN_RE,
    (...groups: unknown[]) =>
      `${groups.slice(1, 5).find((group) => typeof group === "string") ?? ""}[redacted]`,
  );
}

/** Mask credential-shaped tokens in place; one linear pass, rest kept. */
export function maskCredentialTokens(text: string): string {
  // Regex engines leave their fast path on very long inputs; keep it bounded.
  const head =
    text.length > MASK_SCAN_MAX ? `${text.slice(0, MASK_SCAN_MAX)}…` : text;
  return maskNamedCredentials(head).replace(OPAQUE_RUN_RE, (run) =>
    /[0-9]/.test(run) && (run.length >= 48 || /^[a-f0-9]+$/i.test(run))
      ? "[redacted]"
      : run,
  );
}
