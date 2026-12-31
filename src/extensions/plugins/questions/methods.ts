// Schema for the Questions API. Page calls need only the method names.
import { contract, method } from "recurse/plugin";
import { Type, type Static } from "typebox";
import type { JsonValue } from "@earendil-works/chord/json";

const fields = {
  question: Type.String({ minLength: 1 }),
  answers: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  detail: Type.Optional(Type.String()),
  reason: Type.Optional(Type.String()),
  signInTo: Type.Optional(Type.String()),
  needs: Type.Optional(Type.String()),
};
const open = Type.Object({ id: Type.String(), ...fields });
export type OpenQuestion = Static<typeof open>;
const handler = Type.Object({
  name: Type.String(),
  data: Type.Unsafe<JsonValue>({}),
});
export interface Question extends Omit<OpenQuestion, "id"> {
  handler: Static<typeof handler>;
}
const agent = Type.String({ minLength: 1 });
const ok = Type.Object({ ok: Type.Boolean() });
const owner = { ownerOnly: true };
export default contract("questions", {
  ask: method(
    Type.Object(
      { agent, ...fields, handler: Type.Optional(handler) },
      { additionalProperties: false },
    ),
    ok,
    owner,
  ),
  list: method(
    Type.Object({ agent }),
    Type.Object({ questions: Type.Array(open) }),
    owner,
  ),
  answer: method(
    Type.Object({
      agent,
      question: Type.String(),
      answer: Type.Union([Type.String(), Type.Null()]),
    }),
    ok,
    owner,
  ),
});
