export { installPaneChrome } from "./chrome.js";
export { recordPaneOpen } from "./frecency.js";
export { paneItem, scrollPane } from "./navigation.js";
export {
  createPanePowerbar,
  paneFullscreenControl,
  updateFullscreenControl,
} from "./powerbar.js";
export { ARTIFACTS_PANE_ID, createPublishedPaneAttention } from "./autoopen.js";
export {
  originalStore,
  storedKeys,
  pluginPaneId,
  paneTabSource,
  pluginPane,
  paneList,
  canStopPanes,
  guardStop,
} from "./registry.js";
export { createPaneBodies } from "./bodies.js";
export { validPaneViewStateDef } from "./view-state.js";
export { validPaneCacheDef } from "./cache.js";
export {
  decodeFileTabKey,
  FileTabs,
  registerFileTabSource,
  tabOwners,
} from "./file-tabs.js";
export { focusWhenReady } from "./loading.js";
export { CHAT_PANE, createPaneRail } from "./rail.js";
