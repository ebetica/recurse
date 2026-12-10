// Verifies a sign-in proxy's JWT with WebCrypto against a JWKS cached from the
// configured URL only (never jku/x5u/jwk/x5c); refuses none, HS* and crit.
// Unknown kids refetch at most once per 30 s; keys absent or over 24 h old fail
// closed (503). Verified tokens are cached by digest until exp.
import { createHash, webcrypto } from "node:crypto";
import { INFO, WARNING, logEvent, type RuntimeLogger } from "../observability";
import type { JwtAlgorithm, ProxyJwt } from "../proxy_sign_in";

const MAX_TOKEN = 16 * 1024;
const MAX_JWKS_BYTES = 256 * 1024;
const MAX_KEYS = 64;
const FETCH_TIMEOUT_MS = 5_000;
const SKEW = 60;
const RETRY_GAP = 30;
const KEYS_TRUSTED_FOR = 24 * 3600;
const MAX_CACHED = 1_024;

type JwtResult =
  | { readonly kind: "verified"; readonly identity: string }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly detail: string };

type Jwk = Readonly<Record<string, unknown>>;
type ImportedJwk = webcrypto.JsonWebKey;

interface Scheme {
  readonly kty: string;
  readonly crv?: string;
  readonly key:
    | webcrypto.RsaHashedImportParams
    | webcrypto.EcKeyImportParams
    | webcrypto.Algorithm;
  readonly verify?: webcrypto.RsaPssParams | webcrypto.EcdsaParams;
  readonly signatureBytes?: number;
}

/** WebCrypto parameters and the JWK shape each algorithm requires. */
function scheme(alg: JwtAlgorithm): Scheme {
  const hash = `SHA-${alg.slice(2)}`;
  if (alg.startsWith("RS"))
    return { kty: "RSA", key: { name: "RSASSA-PKCS1-v1_5", hash } };
  if (alg.startsWith("PS"))
    return {
      kty: "RSA",
      key: { name: "RSA-PSS", hash },
      verify: { name: "RSA-PSS", saltLength: Number(alg.slice(2)) / 8 },
    };
  if (alg === "EdDSA")
    return { kty: "OKP", crv: "Ed25519", key: { name: "Ed25519" } };
  const crv = alg === "ES256" ? "P-256" : "P-384";
  return {
    kty: "EC",
    crv,
    key: { name: "ECDSA", namedCurve: crv },
    verify: { name: "ECDSA", hash },
    signatureBytes: alg === "ES256" ? 64 : 96,
  };
}

/** Strict base64url: canonical, unpadded, non-empty. */
function b64url(part: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) return null;
  const bytes = Buffer.from(part, "base64url");
  return bytes.toString("base64url") === part ? bytes : null;
}

function jsonObject(part: string): Record<string, unknown> | null {
  const bytes = b64url(part);
  if (bytes === null) return null;
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function rsaBits(jwk: Jwk): number {
  const n = typeof jwk.n === "string" ? b64url(jwk.n) : null;
  if (n === null) return 0;
  let start = 0;
  while (start < n.length && n[start] === 0) start += 1;
  return (n.length - start) * 8;
}

/** Only the public members, so a private or decorated JWK imports the same. */
function publicJwk(jwk: Jwk): ImportedJwk {
  const pick = (names: string[]) =>
    Object.fromEntries(names.map((name) => [name, jwk[name]]));
  if (jwk.kty === "RSA") return pick(["kty", "n", "e"]) as ImportedJwk;
  if (jwk.kty === "EC") return pick(["kty", "crv", "x", "y"]) as ImportedJwk;
  return pick(["kty", "crv", "x"]) as ImportedJwk;
}

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_JWKS_BYTES) {
      await reader.cancel();
      throw new Error("JWKS larger than 256 KiB");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function maxAge(header: string | null): number {
  const seconds = Number(/max-age=(\d+)/i.exec(header ?? "")?.[1] ?? 3600);
  return Math.min(86_400, Math.max(300, seconds));
}

export class ProxyJwtVerifier {
  private keys: Jwk[] = [];
  private readonly imported = new WeakMap<
    Jwk,
    Map<string, Promise<webcrypto.CryptoKey>>
  >();
  private loadedAt: number | null = null;
  private nextRefresh = 0;
  private lastAttempt = -Infinity;
  private inflight: Promise<void> | null = null;
  private readonly verified = new Map<
    string,
    { identity: string; exp: number }
  >();

  constructor(
    private readonly settings: ProxyJwt,
    private readonly logger: RuntimeLogger,
    private readonly now: () => number = () => Date.now() / 1000,
  ) {}

  /** Starts the first JWKS fetch without waiting for it. */
  start(): void {
    void this.refresh();
  }

  private refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.lastAttempt = this.now();
    this.inflight = this.fetchKeys().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async fetchKeys(): Promise<void> {
    const started = performance.now();
    const fields = (outcome: string, extra: Record<string, unknown> = {}) => ({
      fields: {
        outcome,
        url: this.settings.jwksUrl,
        duration_ms: Math.round(performance.now() - started),
        ...extra,
      },
    });
    try {
      const response = await fetch(this.settings.jwksUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      const body: unknown = JSON.parse(await readCapped(response));
      const listed = (body as { keys?: unknown } | null)?.keys;
      if (!Array.isArray(listed)) throw new Error("no keys array");
      if (listed.length > MAX_KEYS) throw new Error("more than 64 keys");
      const keys = listed.filter(
        (key): key is Jwk =>
          key !== null &&
          typeof key === "object" &&
          typeof key.kty === "string" &&
          (key.kid === undefined || typeof key.kid === "string") &&
          (key.use === undefined || key.use === "sig"),
      );
      if (keys.length === 0) throw new Error("no usable signing keys");
      this.keys = keys;
      this.verified.clear();
      this.loadedAt = this.now();
      this.nextRefresh =
        this.loadedAt + maxAge(response.headers.get("cache-control"));
      logEvent(
        this.logger,
        INFO,
        "proxy_jwks_fetch",
        fields("ok", { keys: keys.length }),
      );
    } catch (error) {
      logEvent(
        this.logger,
        WARNING,
        "proxy_jwks_fetch",
        fields("failed", { error: (error as Error).message }),
      );
    }
  }

  private find(kid: string | undefined): Jwk | null {
    if (kid === undefined) return this.keys.length === 1 ? this.keys[0]! : null;
    return this.keys.find((key) => key.kid === kid) ?? null;
  }

  private keysUnavailable(): JwtResult | null {
    if (this.loadedAt === null)
      return { kind: "unavailable", detail: "sign-in keys are loading" };
    if (this.now() - this.loadedAt > KEYS_TRUSTED_FOR)
      return { kind: "unavailable", detail: "sign-in keys unavailable" };
    return null;
  }

  private cryptoKey(jwk: Jwk, alg: JwtAlgorithm): Promise<webcrypto.CryptoKey> {
    let byAlg = this.imported.get(jwk);
    if (!byAlg) this.imported.set(jwk, (byAlg = new Map()));
    let key = byAlg.get(alg);
    if (!key) {
      key = webcrypto.subtle.importKey(
        "jwk",
        publicJwk(jwk),
        scheme(alg).key,
        false,
        ["verify"],
      );
      byAlg.set(alg, key);
    }
    return key;
  }

  private claimsError(claims: Record<string, unknown>): string | null {
    const { issuer, audience, claim } = this.settings;
    const now = this.now();
    const time = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value);
    if (claims.iss !== issuer) return "issuer";
    const aud = claims.aud;
    if (!(aud === audience || (Array.isArray(aud) && aud.includes(audience))))
      return "audience";
    if (!time(claims.exp)) return "no_exp";
    if (now >= (claims.exp as number) + SKEW) return "expired";
    for (const name of ["nbf", "iat"])
      if (
        claims[name] !== undefined &&
        (!time(claims[name]) || (claims[name] as number) > now + SKEW)
      )
        return `future_${name}`;
    const identity = claims[claim];
    if (
      typeof identity !== "string" ||
      !identity.trim() ||
      identity.length > 320
    )
      return "identity_claim";
    if (claim === "email" && claims.email_verified === false)
      return "email_unverified";
    return null;
  }

  /** The identity a token names, or why it is refused. */
  async verify(token: string): Promise<JwtResult> {
    const now = this.now();
    if (
      this.loadedAt !== null &&
      now >= this.nextRefresh &&
      now - this.lastAttempt >= RETRY_GAP
    )
      void this.refresh();
    const digest = createHash("sha256").update(token).digest("hex");
    const cached = this.verified.get(digest);
    if (cached && now < cached.exp + SKEW && !this.keysUnavailable())
      return { kind: "verified", identity: cached.identity };
    if (cached) this.verified.delete(digest);
    const reject = (reason: string): JwtResult => ({
      kind: "rejected",
      reason,
    });
    if (token.length > MAX_TOKEN) return reject("too_large");
    const parts = token.split(".");
    if (parts.length !== 3) return reject("format");
    const header = jsonObject(parts[0]!);
    const claims = jsonObject(parts[1]!);
    const signature = b64url(parts[2]!);
    if (!header || !claims || !signature) return reject("format");
    if ("crit" in header) return reject("crit");
    const alg = header.alg;
    if (
      typeof alg !== "string" ||
      !(this.settings.algorithms as readonly string[]).includes(alg)
    )
      return reject("algorithm");
    const kid = header.kid;
    if (kid !== undefined && typeof kid !== "string") return reject("kid");
    const claimsError = this.claimsError(claims);
    if (claimsError) return reject(claimsError);
    let jwk = this.find(kid);
    if (
      (!jwk || this.keysUnavailable()) &&
      (this.inflight || this.now() - this.lastAttempt >= RETRY_GAP)
    ) {
      await this.refresh();
      jwk = this.find(kid);
    }
    const unavailable = this.keysUnavailable();
    if (unavailable) return unavailable;
    if (!jwk) return reject("unknown_kid");
    const algorithm = alg as JwtAlgorithm;
    const want = scheme(algorithm);
    if (
      jwk.kty !== want.kty ||
      (want.crv !== undefined && jwk.crv !== want.crv) ||
      (jwk.alg !== undefined && jwk.alg !== alg) ||
      (want.kty === "RSA" && rsaBits(jwk) < 2048)
    )
      return reject("key_mismatch");
    if (
      want.signatureBytes !== undefined &&
      signature.length !== want.signatureBytes
    )
      return reject("signature");
    let valid: boolean;
    try {
      valid = await webcrypto.subtle.verify(
        want.verify ?? want.key,
        await this.cryptoKey(jwk, algorithm),
        signature,
        new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
      );
    } catch {
      return reject("bad_key");
    }
    if (!valid) return reject("signature");
    const identity = claims[this.settings.claim] as string;
    this.remember(digest, identity, claims.exp as number);
    return { kind: "verified", identity };
  }

  private remember(digest: string, identity: string, exp: number): void {
    if (this.verified.size >= MAX_CACHED) {
      const now = this.now();
      for (const [key, entry] of this.verified)
        if (now >= entry.exp + SKEW) this.verified.delete(key);
      if (this.verified.size >= MAX_CACHED)
        this.verified.delete(this.verified.keys().next().value!);
    }
    this.verified.set(digest, { identity, exp });
  }
}
