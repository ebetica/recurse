// The owner's hook files and the metadata an agent can list.
import { contract, method } from "recurse/plugin";
import { Type, type Static } from "typebox";

const name = Type.String();
const file = Type.Object({
  name,
  path: Type.String(),
  scope: Type.Union([Type.Literal("agent"), Type.Literal("global")]),
  events: Type.Optional(Type.Array(Type.String())),
  unsupported: Type.Optional(Type.Array(Type.String())),
  failure: Type.Optional(
    Type.Object({ at: Type.Number(), error: Type.String() }),
  ),
});
const source = Type.String();
const globalFile = Type.Intersect([file, Type.Object({ source })]);
export type HookFile = Static<typeof globalFile>;
const owner = { ownerOnly: true };
export const hooks = contract("hooks", {
  list: method(
    Type.Object({}),
    Type.Object({ files: Type.Array(globalFile) }),
    owner,
  ),
  listFor: method(
    Type.Object({ agent: Type.String() }),
    Type.Object({ files: Type.Array(file) }),
    owner,
  ),
  read: method(Type.Object({ name }), globalFile, owner),
  write: method(Type.Object({ name, source }), Type.Object({}), owner),
  delete: method(Type.Object({ name }), Type.Object({}), owner),
});
