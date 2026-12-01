// Import-free so standalone build CLIs and the web server share it without
// pulling each other's graphs.
/** Split chunks carry a content hash (bun: name-<hash>.js). */
export const HASHED_CHUNK = /-[A-Za-z0-9]{6,}\.js$/;
