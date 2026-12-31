// Only the information a plugin call needs to form a request and read its reply.
import { apiSchema } from "./api_v1_schema";

export const pluginRoutes = Object.fromEntries(
  Object.entries(apiSchema.routes).map(
    ([key, route]) =>
      [
        key,
        {
          query:
            "query" in route ? Object.keys(route.query.properties) : undefined,
          body:
            "bytes" in route
              ? "bytes"
              : "request" in route
                ? "json"
                : undefined,
          raw: "raw" in route || undefined,
        },
      ] as const,
  ),
);
