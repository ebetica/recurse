/**
 * Prints test:backend's half-core worker count (min 1).
 * Refresh timings with a full passing `bun run test:backend --update-timings`.
 */
import { usableCpus } from "../../src/extensions/plugins/search/usable_cpus";

console.log(Math.max(1, Math.floor((await usableCpus()) / 2)));
