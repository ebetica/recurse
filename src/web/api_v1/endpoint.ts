// No-store also applies to replies with cookies or a 202 status.
import type { Handler } from "../router";

export function endpoint(handler: Handler): Handler {
  return async (ex) => {
    const response = await handler(ex);
    response.headers.set("cache-control", "no-store");
    return response;
  };
}
