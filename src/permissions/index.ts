// Permission sets: definitions, the meet, stored copies and their trace steps.
export {
  allowAlso,
  allowsEnvironment,
  allowsTool,
  changedRecord,
  currentPermissions,
  CUSTOM,
  droppedParts,
  expandTools,
  isNarrowed,
  listsPlugin,
  meet,
  notAllowed,
  opens,
  PERMISSIVE,
  placementRefusal,
  refusal,
  sameSet,
  settingsActions,
  storedPermissions,
  realFolders,
  rowPermissions,
  takeBack,
  validSet,
  type PermissionRecord,
  type PermissionSet,
} from "./sets";
export { piToolPath, expandToolCallPaths } from "./path-expansion";
export { actions, actionNames } from "./settings_actions";
export { PermissionSets, type PermissionRequest } from "./definitions";
export {
  agentFolders,
  inFolders,
  realTarget,
  within,
  WRITE_TARGETS,
} from "./folders";
export { withinReach } from "./reach";
export { limitCommand } from "./command";
export {
  sandboxOn,
  sandboxCommand,
  checkLimits,
  writableFolders,
} from "./sandbox";
export { withCurrentToolNames } from "./renamed_tools";
export {
  createPermissions,
  PermissionRefused,
  type Created,
  type Requested,
} from "./create";
export {
  PERMISSIONS_TRACE,
  loggedSet,
  traceCreate,
  type CreateStep,
} from "./trace";
