// Settings groups describe their own fields, including those added by plugins.
import { Type } from "typebox";

const fields = Type.Record(Type.String(), Type.Unknown());
const group = Type.Object({
  name: Type.String(),
  schema: Type.Object({
    type: Type.Literal("object"),
    title: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
    default: fields,
    properties: Type.Record(Type.String(), fields),
  }),
  values: Type.Record(Type.String(), Type.Unknown(), {
    description:
      "A saved secret is shown only as true. Unset secrets are absent.",
  }),
  info: Type.Optional(fields),
});

export const settingsRoutes = {
  "GET /api/v1/settings": {
    response: Type.Object({ settings: Type.Array(group) }),
  },
  "GET /api/v1/settings/{name}": { response: group },
  "PATCH /api/v1/settings/{name}": {
    request: Type.Object(
      {
        values: fields,
        agent: Type.Optional(
          Type.String({ description: "Agent responsible for this change." }),
        ),
      },
      { additionalProperties: false },
    ),
    response: group,
  },
};
