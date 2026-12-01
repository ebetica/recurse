// Holds safety-checked env.sh text and hook `export` lines until the
// approved call's shell runs them.
/** The path-like key for the hook `export` lines review checked for a call. */
export const HOOK_ENVIRONMENT_KEY = "recurse.hook-environment";
const CHECKED_LIMIT = 1024;
const CHECKED_CHARS = 4 * 1024 * 1024;
let checkedChars = 0;
const checked = new Map<string, string>();
const checkedKey = (path: string, callId: string) => `${path}\0${callId}`;

/**
 * Keep the checked text for `callId` so its shell can't source a later rewrite.
 * Return false when full so the caller sends the call for review instead.
 */
export function keepCheckedEnvironment(
  path: string,
  callId: string,
  text: string,
): boolean {
  // Invariant: Never evict: a dropped entry would make its shell source the
  // file again. Only allowed calls that never launch stay here.
  const key = checkedKey(path, callId);
  const previous = checked.get(key)?.length;
  const chars = checkedChars - (previous ?? 0) + text.length;
  if (
    (previous === undefined && checked.size >= CHECKED_LIMIT) ||
    chars > CHECKED_CHARS
  )
    return false;
  // A repeated check of the same call replaces its text with the newer one.
  checked.set(key, text);
  checkedChars = chars;
  return true;
}

/** The env.sh text checked for `callId`, once; undefined when none was. */
export function takeCheckedEnvironment(
  path: string,
  callId: string | undefined,
): string | undefined {
  if (callId === undefined) return undefined;
  const key = checkedKey(path, callId);
  const text = checked.get(key);
  if (text !== undefined) checkedChars -= text.length;
  checked.delete(key);
  return text;
}
