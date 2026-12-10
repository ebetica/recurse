// Who a sign-in proxy says the user is: a plain header (transport trust
// decided from the raw socket peer, never the forwarded client) or a verified
// JWT. Joined (comma) or empty values and a wrong shared secret are refused.
import { createHash, timingSafeEqual } from "node:crypto";
import type { ProxyJwtVerifier } from "../auth";
import { normalLogin } from "../proxy_sign_in";
import { INFO, logEvent, type RuntimeLogger } from "../observability";

export interface IdentitySource {
  /** Lowercased header naming the signed-in user. */
  readonly header: string;
  /** Normalized operator identities. */
  readonly operators: ReadonlySet<string>;
  /** The Recurse-Proxy-Secret value the proxy must send, if any. */
  readonly secret: string | null;
}

type Identity =
  | { readonly kind: "absent" }
  | { readonly kind: "unavailable"; readonly detail: string }
  | { readonly kind: "rejected"; readonly reason: string }
  | {
      readonly kind: "signed-in";
      readonly login: string;
      readonly operator: boolean;
    };

function sameSecret(supplied: string | null, want: string): boolean {
  const digest = (text: string) =>
    new Uint8Array(createHash("sha256").update(text).digest());
  return supplied !== null && timingSafeEqual(digest(supplied), digest(want));
}

/** The identity a request carries, given whether its transport is trusted. */
export function proxyIdentity(
  source: IdentitySource,
  headers: { get(name: string): string | null },
  trustedTransport: boolean,
): Identity {
  const raw = headers.get(source.header);
  if (raw === null) return { kind: "absent" };
  if (!trustedTransport) return { kind: "rejected", reason: "untrusted_peer" };
  if (
    source.secret !== null &&
    !sameSecret(headers.get("recurse-proxy-secret"), source.secret)
  )
    return { kind: "rejected", reason: "bad_secret" };
  if (raw.includes(",")) return { kind: "rejected", reason: "joined_values" };
  const login = normalLogin(raw);
  if (!login) return { kind: "rejected", reason: "empty" };
  return { kind: "signed-in", login, operator: source.operators.has(login) };
}

/** The identity in a verified-token header (see auth/proxy_jwt.ts). */
export async function jwtIdentity(
  verifier: ProxyJwtVerifier,
  header: string,
  operators: ReadonlySet<string>,
  headers: { get(name: string): string | null },
): Promise<Identity> {
  const token = headers.get(header);
  if (token === null) return { kind: "absent" };
  const result = await verifier.verify(token.trim());
  if (result.kind !== "verified") return result;
  const login = normalLogin(result.identity);
  return { kind: "signed-in", login, operator: operators.has(login) };
}

/** Logs `proxy_identity_rejected` at most once a minute per reason. */
export function rejectionLog(
  logger: RuntimeLogger,
  now: () => number = Date.now,
): (reason: string, peer: string | null) => void {
  const last = new Map<string, number>();
  return (reason, peer) => {
    const at = now();
    if (at - (last.get(reason) ?? -Infinity) < 60_000) return;
    last.set(reason, at);
    logEvent(logger, INFO, "proxy_identity_rejected", {
      fields: { reason, peer: peer ?? "unknown" },
    });
  };
}
