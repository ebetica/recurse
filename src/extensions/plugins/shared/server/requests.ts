// Temporary bridge for browser addresses until the page uses v1 and plugin methods.
import type { ApiRoutes } from "../../../../shared/api/routes";
import type { ApiKey, ApiFields, ApiReply } from "../../../../shared/api/index";
import type { AddressHandler } from "../../../../shared/browser_request";
export type {
  AddressHandler,
  BrowserRequest,
} from "../../../../shared/browser_request";
export { HttpError, jsonResponse } from "../../../../web/router";
export {
  conditionalBytes,
  weakEtag,
  PRIVATE_REVALIDATE,
} from "../../../../http_caching";
export { contentDisposition } from "../../../../agents/runtime/attachments";
export { timingDetail, timingFailure } from "../../../../observability";

export type Address<
  R = {},
  Keys extends ApiKey<ApiRoutes & R> = ApiKey<ApiRoutes & R>,
> = <K extends Keys>(
  key: K,
  handler: AddressHandler<
    ApiFields<K, ApiRoutes & R>,
    ApiReply<K, ApiRoutes & R>
  >,
) => void;
