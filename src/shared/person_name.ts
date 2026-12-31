// Invariant: a typed name is an untrusted label; no access or safety decision may read it.
export const PERSON_NAME_MAX = 40;

const LETTER = String.raw`[[\p{L}\p{M}]--\p{Default_Ignorable_Code_Point}]`;
/** Whole emoji, and the joiners and variation selectors that spell some names. */
const SPELLING = [
  String.raw`\p{RGI_Emoji}`,
  String.raw`(?<=${LETTER})[\u200c\u200d](?=${LETTER})`,
  String.raw`(?<=[[\p{Ideographic}\p{Script=Mongolian}\p{S}]--\u2800])\p{Variation_Selector}`,
].join("|");
const INVISIBLE = new RegExp(
  String.raw`(${SPELLING})|[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]`,
  "gv",
);
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

/** One line of 1 to 40 characters that can't form a stamp or tag, or null. */
export function cleanPersonName(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 1024) return null;
  let name = value;
  // Invariant: cleaning a clean name changes nothing, so every reader agrees on it.
  for (let before = ""; name !== before; ) {
    before = name;
    name = name
      .replace(/\s+/gu, " ")
      .replace(INVISIBLE, (_, kept?: string) => kept ?? "")
      .normalize("NFC")
      .trim();
  }
  return VISIBLE.test(name) &&
    [...name].length <= PERSON_NAME_MAX &&
    !/[[\]<>]/.test(name)
    ? name
    : null;
}
