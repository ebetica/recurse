// One navigation path: a pure plan in location.ts, run by store.ts.
export type { Transition } from "./location.js";
export {
  installNavigationSteps,
  navigate,
  previousAgent,
  verifyNavigationSteps,
} from "./store.js";
