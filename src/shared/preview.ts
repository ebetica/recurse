// An untrusted document can run its inline scripts but cannot fetch other resources.
export const offlineSources =
  "script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; " +
  "connect-src 'none'; font-src data:; media-src data:; frame-src 'none'; " +
  "child-src 'none'; object-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";
