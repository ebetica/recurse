// Session identity without the login page: Bun workers can lose their first message if a static import awaits the theme files.
import { createHash } from "node:crypto";
import { pyError } from "./provider_store";

/** str.encode() in Python: refuses lone surrogates. */
export function utf8(text: string): Uint8Array {
  if (!text.isWellFormed())
    throw pyError("UnicodeEncodeError", "surrogates not allowed");
  return new Uint8Array(Buffer.from(text, "utf8"));
}

/** A fixed-size, content-free identity for a session cookie. */
export function sessionFingerprint(
  token: string | null | undefined,
): string | null {
  if (!token) return null;
  return createHash("sha256").update(utf8(token)).digest("hex");
}
