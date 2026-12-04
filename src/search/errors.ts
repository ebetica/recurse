// Search failures the HTTP layer maps to statuses, and their Worker encoding.

export class SearchInputError extends Error {}

export class SearchBusyError extends Error {
  constructor() {
    super("Search busy; retry after current searches finish");
  }
}

/** This machine cannot search until the pinned ripgrep is installed. */
export class SearchUnavailableError extends Error {}

interface ErrorReply {
  error: string;
  invalidInput: boolean;
  unavailable: boolean;
}

/** Encode a Worker failure so the main thread can rebuild its class. */
export function toReply(error: unknown): ErrorReply {
  return {
    error: (error as Error).message,
    invalidInput: error instanceof SearchInputError,
    unavailable: error instanceof SearchUnavailableError,
  };
}

export function fromReply(reply: ErrorReply): Error {
  return reply.invalidInput
    ? new SearchInputError(reply.error)
    : reply.unavailable
      ? new SearchUnavailableError(reply.error)
      : new Error(reply.error);
}
