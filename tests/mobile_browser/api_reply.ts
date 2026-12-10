import type { Route } from "playwright";
import type { ApiKey, ApiReply } from "../../src/shared/api/index";

export function fulfillApi<K extends ApiKey>(
  route: Route,
  _key: K,
  reply: ApiReply<K>,
  status = 200,
): Promise<void> {
  return route.fulfill({ status, json: reply });
}
