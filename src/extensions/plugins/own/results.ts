// Bad content saved in a conversation breaks its later model requests.
import { Type as T } from "typebox";

const count = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const charge = T.Number({ minimum: 0 });
const cost = T.Script(
  { charge },
  "{input:charge,output:charge,cacheRead:charge,cacheWrite:charge,total:charge}",
  { additionalProperties: false },
);
const usage = T.Script(
  { count, cost },
  "{input:count,output:count,cacheRead:count,cacheWrite:count,cost:cost}",
  { additionalProperties: false },
);
const attempt = T.Union([
  T.Script('{status:"unreported"}', { additionalProperties: false }),
  T.Script(
    { usage },
    '{status:"reported",provider:string,model:string,usage:usage}',
    { additionalProperties: false },
  ),
]);
const unavailable = T.Script(
  { status: T.Integer(), code: T.String({ pattern: "^[a-z_]{1,48}$" }) },
  "{reason:string,category:string,configurationCode?:code,status?:status,detail?:string}",
);
export const reviewAnswer = T.Union([
  T.Script(
    { attempt, unavailable },
    "{allow:true,unavailable?:unavailable,attempts?:attempt[]}",
    { additionalProperties: false },
  ),
  T.Script(
    { attempt, reason: T.String({ pattern: "\\S" }) },
    "{block:reason,attempts?:attempt[]}",
    { additionalProperties: false },
  ),
]);
const plain = T.Script('{type:"text", text:string}');
const content = T.Script(
  { plain },
  '(plain | {type:"image", data:string, mimeType:string})[]',
);
export const userInput = T.Union([T.String(), content]);
const assistant = T.Script(
  { plain },
  `(plain | {type:"thinking", thinking:string}
  | {type:"toolCall", id:string, name:string, arguments:{}})[]`,
);
export const messages = T.Script(
  { plain, content, userInput, assistant },
  `(
  | {role:"user", content:userInput}
  | {role:"system", content:string | plain[]}
  | {role:"assistant", content:assistant}
  | {role:"toolResult", toolCallId:string, toolName:string, content:content}
)[]`,
);
const diagnostics = T.Script(
  '{severity:"info"|"warn"|"error", message:string, code?:string}[]',
);
export const result = T.Script(
  { content, diagnostics },
  `{kind?:undefined, output?:content, isError?:boolean, diagnostics?:diagnostics,
    details?:unknown, structuredOutput?:unknown, usage?:unknown, control?:unknown}`,
);
const until = T.Number({ minimum: 0 });
const signals = T.Array(T.Script("{signal:string, key:string}"), {
  minItems: 1,
});
const on = T.Array(T.String(), { minItems: 1 });
export const park = T.Script(
  { until, signals, on },
  `
  {kind:"sleep", until:until, signals?:signals} |
  {kind:"sleep", signals:signals, until?:until} |
  {kind:"wait", on:on, policy:"any" | "failFast" | "allSettled"}
`,
);
