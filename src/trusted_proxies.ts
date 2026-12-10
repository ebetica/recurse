// RECURSE_TRUSTED_PROXIES: comma list of IPv4/IPv6 CIDRs or addresses whose
// connections may set forwarding headers; unset means 127.0.0.1 only. Mapped
// IPv6 (::ffff:a.b.c.d) matches as IPv4. A /0 entry, which trusts every
// address, and invalid entries are refused when config loads.
import { isIP } from "node:net";
import { valueError } from "./config_files";

interface Address {
  readonly v6: boolean;
  readonly value: bigint;
  readonly bits: number;
}

interface Range {
  readonly v6: boolean;
  /** Hex network prefix: a string, so the parsed config stays JSON data. */
  readonly base: string;
  readonly bits: number;
}

export type TrustedProxies = readonly Range[];

function v4(text: string): bigint {
  return text.split(".").reduce((sum, part) => (sum << 8n) | BigInt(part), 0n);
}

function v6(text: string): bigint {
  let groups = text;
  const lastColon = groups.lastIndexOf(":");
  if (groups.includes(".")) {
    const low = v4(groups.slice(lastColon + 1));
    groups = `${groups.slice(0, lastColon + 1)}${(low >> 16n).toString(16)}:${(low & 0xffffn).toString(16)}`;
  }
  const [head, tail] = groups.split("::") as [string, string | undefined];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(8 - left.length - right.length);
  return [...left, ...fill.fill("0"), ...right].reduce(
    (sum, part) => (sum << 16n) | BigInt(`0x${part}`),
    0n,
  );
}

/** An address as a range of full width; mapped IPv6 becomes IPv4. */
function address(full: string): Address | null {
  const text = full.split("%")[0]!;
  const kind = isIP(text);
  if (kind === 4) return { v6: false, value: v4(text), bits: 32 };
  if (kind !== 6) return null;
  const value = v6(text);
  if (value >> 32n === 0xffffn)
    return { v6: false, value: value & 0xffffffffn, bits: 32 };
  return { v6: true, value, bits: 128 };
}

function masked(host: Address, bits: number): Range {
  const shift = BigInt(host.bits - bits);
  return { v6: host.v6, base: (host.value >> shift).toString(16), bits };
}

function parseOne(item: string): Range {
  const [text, prefix, extra] = item.split("/");
  if (item.includes("%"))
    throw valueError(`RECURSE_TRUSTED_PROXIES: invalid CIDR '${item}'`);
  const host = address(text ?? "");
  const declared = prefix === undefined ? null : Number(prefix);
  const mapped = host && !host.v6 && isIP(text ?? "") === 6;
  const width = host?.v6 || mapped ? 128 : 32;
  if (
    !host ||
    extra !== undefined ||
    (declared !== null &&
      (!/^\d{1,3}$/.test(prefix!) ||
        declared > width ||
        (mapped && declared < 96)))
  )
    throw valueError(`RECURSE_TRUSTED_PROXIES: invalid CIDR '${item}'`);
  const bits =
    declared === null ? host.bits : mapped ? declared - 96 : declared;
  if (bits === 0)
    throw valueError(`RECURSE_TRUSTED_PROXIES: ${item} trusts every address`);
  return masked(host, bits);
}

/** The default when the setting is unset or blank: 127.0.0.1 only. */
export const DEFAULT_TRUSTED_PROXIES: TrustedProxies = [parseOne("127.0.0.1")];

/** Parse the setting; unset or blank keeps the default. */
export function parseTrustedProxies(value: string | undefined): TrustedProxies {
  if (!value?.trim()) return DEFAULT_TRUSTED_PROXIES;
  return value.split(",").map((item) => parseOne(item.trim()));
}

/** Whether a peer host (IPv4, IPv6 or mapped) is inside a trusted range. */
export function isTrustedProxy(
  trusted: TrustedProxies,
  host: string | null | undefined,
): boolean {
  const peer = host ? address(host) : null;
  if (!peer) return false;
  return trusted.some(
    (range) =>
      range.v6 === peer.v6 && masked(peer, range.bits).base === range.base,
  );
}
