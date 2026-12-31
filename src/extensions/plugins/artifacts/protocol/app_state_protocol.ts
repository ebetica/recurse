// The Artifact viewer, injected app API and server share these UTF-8 byte caps.
export const APP_STATE_MAX_BYTES = 256 * 1024;
export const APP_STATE_FRAGMENT = "#recurse-app-state=";
export const APP_STATE_TOO_LARGE = "Saved App state exceeds 256 KiB";
export const APP_STATE_INVALID = "Saved App state must be JSON";
export const APP_STATE_RECONNECT =
  "Refresh the App to reconnect saved App state";
export const APP_MESSAGE_BUSY = "Wait for the previous message to be sent";
export const APP_MESSAGE_UNAVAILABLE =
  "Open this App in the Artifacts pane beside its agent to send messages";
