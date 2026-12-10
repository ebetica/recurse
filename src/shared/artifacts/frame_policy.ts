// Artifact frame policies: HTML files stay offline; trusted apps keep only an opaque origin.
const resourcePolicy =
  "script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; " +
  "connect-src 'none'; font-src data:; media-src data:; frame-src 'none'; " +
  "child-src 'none'; object-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";

export const ARTIFACT_APP_FRAME_CSP = `default-src 'none'; ${resourcePolicy}`;
export const ARTIFACT_ACTIVE_CSP = `default-src 'none'; sandbox allow-scripts; ${resourcePolicy}`;

/** App sandbox: no allow-same-origin or top navigation, so no session, /api or parent DOM. */
export const ARTIFACT_APP_SANDBOX =
  "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads " +
  "allow-forms allow-modals allow-pointer-lock";
/** Permission policy for the app frame. */
export const ARTIFACT_APP_ALLOW =
  "fullscreen; clipboard-read; clipboard-write; camera; microphone; autoplay; display-capture";
export const ARTIFACT_APP_PAGE_CSP = `sandbox ${ARTIFACT_APP_SANDBOX}`;
