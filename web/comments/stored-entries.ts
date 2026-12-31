// JSON entries in this browser's localStorage, found by the prefix of their names.

export function entryNames(prefix: string): string[] {
  try {
    return Object.keys(localStorage).filter((name) => name.startsWith(prefix));
  } catch {
    return [];
  }
}

/** The entry's value; null when it is missing or unreadable. */
export function readEntry(name: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(name) ?? "null");
  } catch {
    return null;
  }
}
