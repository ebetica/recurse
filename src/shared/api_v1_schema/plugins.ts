// Installation addresses can include credentials. List the plugin, not its source URL.
import { Type } from "typebox";
const plugin = Type.Object({
  name: Type.String(),
  title: Type.String(),
  description: Type.String(),
  on: Type.Boolean(),
  error: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  stops: Type.Optional(Type.Array(Type.String())),
});
const list = { plugins: Type.Array(plugin) };
const response = Type.Object(list);
const discard = Type.Optional(Type.Boolean());
const strict = { additionalProperties: false };
export const pluginRoutes = {
  "GET /api/v1/plugins": { response },
  "POST /api/v1/plugins": {
    request: Type.Object({ from: Type.String({ minLength: 1 }) }, strict),
    response,
  },
  "PATCH /api/v1/plugins/{name}": {
    request: Type.Union([
      Type.Object({ on: Type.Boolean() }, strict),
      Type.Object({ update: Type.Literal(true), discard }, strict),
    ]),
    response: Type.Object({
      ...list,
      newer: Type.Optional(Type.Boolean()),
      changed: Type.Optional(Type.String()),
    }),
  },
  "DELETE /api/v1/plugins/{name}": {
    request: Type.Object({ discard }, strict),
    response,
  },
};
