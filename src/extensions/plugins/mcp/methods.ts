// The Settings editor reads masked text. A server check can run a configured command.
import { contract, method } from "recurse/plugin";
import { Type, type Static } from "typebox";

const name = Type.String();
const text = Type.Object({ text: Type.String() });
const named = Type.Object({ name });
const owner = { ownerOnly: true };
const status = Type.Object({
  name,
  state: Type.Union([
    Type.Literal("connected"),
    Type.Literal("failed"),
    Type.Literal("needs-sign-in"),
    Type.Literal("disabled"),
    Type.Literal("not-used"),
  ]),
  checkedAt: Type.Union([Type.Number(), Type.Null()]),
  signedIn: Type.Optional(Type.Boolean()),
  signedInAgent: Type.Optional(Type.String()),
  signInHost: Type.Optional(Type.String()),
  signInDetail: Type.Optional(Type.String()),
  signInState: Type.Optional(
    Type.Union([
      Type.Literal("waiting"),
      Type.Literal("expired"),
      Type.Literal("cancelled"),
      Type.Literal("failed"),
    ]),
  ),
  toolCount: Type.Optional(Type.Number()),
  reason: Type.Optional(Type.String()),
  checking: Type.Optional(Type.Boolean()),
});
export type McpServerStatus = Static<typeof status>;
export default contract("mcp", {
  list: method(Type.Object({}), Type.Object({ servers: Type.Array(status) })),
  read: method(Type.Object({}), text, owner),
  change: method(text, text, owner),
  check: method(named, Type.Object({ checking: Type.Literal(true) }), owner),
  signIn: method(
    Type.Object({
      name,
      host: Type.Optional(Type.String()),
      agent: Type.Optional(Type.String()),
      origin: Type.Optional(Type.String()),
      requestHost: Type.Optional(Type.String()),
    }),
    Type.Object({
      signedIn: Type.Optional(Type.Boolean()),
      url: Type.Optional(Type.String()),
      redirectUrl: Type.Optional(Type.String()),
    }),
    owner,
  ),
  signOut: method(named, Type.Object({ signedIn: Type.Literal(false) }), owner),
  finishSignIn: method(
    Type.Object({ url: Type.String() }),
    Type.Object({ signedIn: Type.Literal(true) }),
    owner,
  ),
  callback: method(
    Type.Object({ query: Type.String(), host: Type.String() }),
    Type.Object({ agent: Type.Optional(Type.String()) }),
    owner,
  ),
});
