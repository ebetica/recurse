// Checked env.sh text and hook `export` lines, handed from the safety check
// to the shell launcher.
export {
  HOOK_ENVIRONMENT_KEY,
  keepCheckedEnvironment,
  takeCheckedEnvironment,
} from "./store.ts";
