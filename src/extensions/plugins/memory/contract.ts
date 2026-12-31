// The index includes note metadata, never the body of a note.
import { Type } from "typebox";
import { contract, method } from "recurse/plugin";
const text = Type.String();
const index = Type.Object({
  entries: Type.Array(Type.Object({ path: text, title: text, date: text })),
  truncated: Type.Boolean(),
});
export const memory = contract("memory", {
  read: method(
    Type.Object({
      agent: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" }),
    }),
    Type.Union([
      Type.Null(),
      Type.Object({
        paths: Type.Object({ local: text, tree: text, global: text }),
        local: index,
        tree: index,
        global: index,
      }),
    ]),
  ),
});
