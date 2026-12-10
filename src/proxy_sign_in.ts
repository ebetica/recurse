// Proxy sign-in settings: RECURSE_OPERATOR_LOGINS plus one header mode, plain
// (RECURSE_PROXY_USER_HEADER, needs RECURSE_TRUSTED_PROXIES) or verified token
// (RECURSE_PROXY_JWT_*, https JWKS unless loopback). Refuses both modes, no
// operators, unknown algorithms and credential or forwarding header names.
import { valueError } from "./config_files";

const JWT_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "EdDSA",
] as const;
export type JwtAlgorithm = (typeof JWT_ALGORITHMS)[number];

export interface ProxyJwt {
  /** Lowercased header carrying the signed token. */
  readonly header: string;
  readonly jwksUrl: string;
  readonly issuer: string;
  readonly audience: string;
  readonly claim: "email" | "sub" | "preferred_username";
  readonly algorithms: readonly JwtAlgorithm[];
}

export interface ProxySignIn {
  /** Lowercased plain-mode header name, or null. */
  readonly header: string | null;
  /** Verified-token mode, or null. */
  readonly jwt: ProxyJwt | null;
  /** Normalized identities (see `normalLogin`). */
  readonly operators: readonly string[];
  readonly secretFile: string | null;
}

/** Trimmed; an email (anything with `@`) is lowercased. */
export function normalLogin(value: string): string {
  const trimmed = value.trim();
  return trimmed.includes("@") ? trimmed.toLowerCase() : trimmed;
}

function checkHeader(variable: string, name: string): void {
  if (
    ["authorization", "cookie", "host", "x-loopback-token"].includes(name) ||
    name === "recurse-proxy-secret" ||
    name.startsWith("x-forwarded-") ||
    name.startsWith("x-recurse-") ||
    !/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name)
  )
    throw valueError(
      `${variable}: '${name}' is a credential, forwarding or invalid header name`,
    );
}

const JWT_SETTINGS = [
  "RECURSE_PROXY_JWKS_URL",
  "RECURSE_PROXY_JWT_ISSUER",
  "RECURSE_PROXY_JWT_AUDIENCE",
  "RECURSE_PROXY_JWT_CLAIM",
  "RECURSE_PROXY_JWT_ALGORITHMS",
] as const;

function parseJwt(
  env: Readonly<Record<string, string | undefined>>,
  header: string | null,
): ProxyJwt | null {
  const set = (name: string) => env[name]?.trim() || null;
  if (header === null) {
    const stray = JWT_SETTINGS.find(set);
    if (stray) throw valueError(`${stray} needs RECURSE_PROXY_JWT_HEADER`);
    return null;
  }
  checkHeader("RECURSE_PROXY_JWT_HEADER", header);
  const required = (name: string) => {
    const value = set(name);
    if (value === null)
      throw valueError(`RECURSE_PROXY_JWT_HEADER needs ${name}`);
    return value;
  };
  const jwksUrl = required("RECURSE_PROXY_JWKS_URL");
  const url = (() => {
    try {
      return new URL(jwksUrl);
    } catch {
      throw valueError(`RECURSE_PROXY_JWKS_URL: invalid URL '${jwksUrl}'`);
    }
  })();
  const loopback =
    ["localhost", "[::1]"].includes(url.hostname) ||
    /^127(\.\d{1,3}){3}$/.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw valueError("RECURSE_PROXY_JWKS_URL must use https");
  const claim = set("RECURSE_PROXY_JWT_CLAIM") ?? "email";
  if (claim !== "email" && claim !== "sub" && claim !== "preferred_username")
    throw valueError(
      `RECURSE_PROXY_JWT_CLAIM: '${claim}' is not email, sub or preferred_username`,
    );
  const algorithms = (set("RECURSE_PROXY_JWT_ALGORITHMS") ?? "RS256,ES256")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  for (const name of algorithms)
    if (!(JWT_ALGORITHMS as readonly string[]).includes(name))
      throw valueError(
        `RECURSE_PROXY_JWT_ALGORITHMS: unknown algorithm '${name}'`,
      );
  if (algorithms.length === 0)
    throw valueError("RECURSE_PROXY_JWT_ALGORITHMS is empty");
  return {
    header,
    jwksUrl,
    issuer: required("RECURSE_PROXY_JWT_ISSUER"),
    audience: required("RECURSE_PROXY_JWT_AUDIENCE"),
    claim,
    algorithms: algorithms as JwtAlgorithm[],
  };
}

/** Parse and validate the settings; null when none is set. */
export function parseProxySignIn(
  env: Readonly<Record<string, string | undefined>>,
): ProxySignIn | null {
  const header = env.RECURSE_PROXY_USER_HEADER?.trim().toLowerCase() || null;
  const jwtHeader = env.RECURSE_PROXY_JWT_HEADER?.trim().toLowerCase() || null;
  if (header !== null && jwtHeader !== null)
    throw valueError(
      "set RECURSE_PROXY_USER_HEADER or RECURSE_PROXY_JWT_HEADER, not both",
    );
  const secretFile = env.RECURSE_PROXY_SECRET_FILE?.trim() || null;
  const listed = env.RECURSE_OPERATOR_LOGINS;
  const operators = (listed ?? "").split(",").map(normalLogin).filter(Boolean);
  const jwt = parseJwt(env, jwtHeader);
  if (header === null) {
    if (secretFile !== null)
      throw valueError(
        "RECURSE_PROXY_SECRET_FILE needs RECURSE_PROXY_USER_HEADER",
      );
    if (listed === undefined && jwt === null) return null;
  }
  if (operators.length === 0)
    throw valueError("RECURSE_OPERATOR_LOGINS is empty");
  if (header !== null) {
    checkHeader("RECURSE_PROXY_USER_HEADER", header);
    if (!env.RECURSE_TRUSTED_PROXIES?.trim())
      throw valueError(
        "RECURSE_PROXY_USER_HEADER needs RECURSE_TRUSTED_PROXIES: the server must know which addresses may set it",
      );
  }
  return { header, jwt, operators, secretFile };
}
