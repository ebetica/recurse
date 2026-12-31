// Message search: transcript projection, startup catch-up and ripgrep queries.
export { MessageSearch } from "./service";
export {
  SearchBusyError,
  SearchInputError,
  SearchUnavailableError,
} from "./errors";
export type { SearchOptions, SearchTarget, SyncStats } from "./types";
export { backfillMessageSearch, StartupReader } from "./backfill";
export { SEARCH_FILE, searchFile, STATE_FILE } from "./transcript";
export { SearchScopeError, selectSearchTargets } from "./targets";
export type { SearchSelection } from "./targets";
