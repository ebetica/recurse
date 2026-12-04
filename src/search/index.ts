// Message search: transcript projection, startup catch-up and ripgrep queries.
export { MessageSearch } from "./service";
export {
  SearchBusyError,
  SearchInputError,
  SearchUnavailableError,
} from "./errors";
export type { SearchOptions, SearchTarget, SyncStats } from "./types";
export { backfillMessageSearch } from "./backfill";
export { SEARCH_FILE, searchFile } from "./transcript";
export { SearchScopeError, selectSearchTargets } from "./targets";
export type { SearchSelection } from "./targets";
