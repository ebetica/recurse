// The same owner-only operations serve Settings and the v1 command.
// All three signatures already belong to the core API v1 contract.
export type ApiRoutes = Record<never, never>;

const owner = "only the instance owner can change environments";
export const addresses = {
  "GET /api/v1/environments": { owner },
  "POST /api/v1/environments": { owner, longRunning: true },
  "DELETE /api/v1/environments/{label}": { owner, longRunning: true },
};
