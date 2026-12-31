// Who a person says they are: the name kept in this browser's cookie, or passed
// on by the connected home they are using.
import { cleanPersonName } from "../../shared/person_name";
import type { Exchange } from "../router";

export const PERSON_COOKIE = "recurse_name";
/** A connected home sends its user's name, percent-encoded. */
export const PERSON_HEADER = "x-recurse-person-name";

export function decodePersonName(
  value: string | null | undefined,
): string | null {
  if (!value) return null;
  try {
    return cleanPersonName(decodeURIComponent(value));
  } catch {
    return null;
  }
}

/** The name of the person making this request; null for agents and keys. */
export function personOf(ex: Exchange): string | null {
  return typeof ex.state.person === "string" ? ex.state.person : null;
}
