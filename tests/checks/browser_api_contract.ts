#!/usr/bin/env bun
// The browser API list as JSON shapes, and which changes break an older side.
// --update saves an additive change to contract.json and refuses a breaking
// one; --breaking also freezes the next revision in revisions/.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { format } from "prettier";
import { join } from "node:path";
import ts from "typescript";

const ROUTES = "src/shared/api/routes.ts";
export const SNAPSHOT = "src/shared/api/contract.json";
export const REVISIONS = "src/shared/api/revisions";

type Shape =
  | "unknown"
  | "string"
  | "number"
  | "boolean"
  | "null"
  | { const: string | number | boolean }
  | { anyOf: Shape[] }
  | { items: Shape }
  | { values: Shape }
  | { object: Record<string, Shape> };

interface Entry {
  query?: Shape;
  body?: Shape;
  reply: Shape;
}
export type Contract = Record<string, Entry>;

const text = (shape: Shape) => JSON.stringify(shape);
const constOf = (shape: Shape) =>
  typeof shape === "object" && "const" in shape ? shape.const : undefined;

function shapeOf(
  checker: ts.TypeChecker,
  type: ts.Type,
  seen: ts.Type[],
): Shape {
  const flags = type.flags;
  if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return "unknown";
  if (type.isStringLiteral() || type.isNumberLiteral())
    return { const: type.value };
  if (flags & ts.TypeFlags.BooleanLiteral)
    return { const: checker.typeToString(type) === "true" };
  if (flags & ts.TypeFlags.String) return "string";
  if (flags & ts.TypeFlags.Number) return "number";
  if (flags & ts.TypeFlags.Boolean) return "boolean";
  if (flags & ts.TypeFlags.Null) return "null";
  if (type.isUnion()) {
    let members = type.types
      .filter((member) => !(member.flags & ts.TypeFlags.Undefined))
      .map((member) => shapeOf(checker, member, seen));
    if (
      [true, false].every((value) => members.some((m) => constOf(m) === value))
    )
      members = [
        "boolean",
        ...members.filter((m) => typeof constOf(m) !== "boolean"),
      ];
    const unique = [
      ...new Map(members.map((member) => [text(member), member])).values(),
    ].sort((a, b) => text(a).localeCompare(text(b)));
    return unique.length === 1 ? unique[0]! : { anyOf: unique };
  }
  if (seen.includes(type))
    throw new Error(`recursive type ${checker.typeToString(type)}`);
  const inner = [...seen, type];
  if (checker.isArrayType(type)) {
    const [item] = checker.getTypeArguments(type as ts.TypeReference);
    return { items: shapeOf(checker, item!, inner) };
  }
  // A tuple is a JSON array; its contract is an array of any element type.
  if (checker.isTupleType(type)) {
    const members = checker
      .getTypeArguments(type as ts.TypeReference)
      .map((item) => shapeOf(checker, item, inner));
    const unique = [
      ...new Map(members.map((member) => [text(member), member])).values(),
    ].sort((a, b) => text(a).localeCompare(text(b)));
    return { items: unique.length === 1 ? unique[0]! : { anyOf: unique } };
  }
  const index = checker.getIndexInfoOfType(type, ts.IndexKind.String);
  if (index) return { values: shapeOf(checker, index.type, inner) };
  if (flags & ts.TypeFlags.Object || type.isIntersection()) {
    const fields: Record<string, Shape> = {};
    for (const symbol of checker
      .getPropertiesOfType(type)
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const optional = (symbol.flags & ts.SymbolFlags.Optional) !== 0;
      fields[symbol.name + (optional ? "?" : "")] = shapeOf(
        checker,
        checker.getTypeOfSymbol(symbol),
        inner,
      );
    }
    return { object: fields };
  }
  throw new Error(`unsupported type ${checker.typeToString(type)}`);
}

/** The browser contract includes shipped plugins even when switched off. */
export function currentContract(): Contract {
  const files = [
    ROUTES,
    ...new Bun.Glob("src/extensions/plugins/*/addresses.ts").scanSync("."),
  ];
  const program = ts.createProgram(files, {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  });
  const checker = program.getTypeChecker();
  const routes = files.flatMap((file) => {
    const source = program.getSourceFile(file)!;
    const api = checker
      .getExportsOfModule(checker.getSymbolAtLocation(source)!)
      .find((symbol) => symbol.name === "ApiRoutes")!;
    return checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(api));
  });
  const contract: Contract = {};
  for (const route of routes.sort((a, b) => a.name.localeCompare(b.name))) {
    if (Object.hasOwn(contract, route.name))
      throw new Error("Duplicate address: " + route.name);
    const entry = checker.getTypeOfSymbol(route);
    const part = (name: string) => {
      const symbol = entry.getProperty(name);
      return symbol && shapeOf(checker, checker.getTypeOfSymbol(symbol), []);
    };
    const query = part("query");
    const body = part("body");
    contract[route.name] = {
      ...(query && { query }),
      ...(body && { body }),
      reply: part("reply")!,
    };
  }
  return contract;
}

/** Frozen revision numbers, oldest first. */
export function revisions(): number[] {
  return readdirSync(REVISIONS)
    .map((name) => /^(\d+)\.json$/.exec(name)?.[1])
    .filter((name) => name !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}

/** An object shape's fields by name, with whether each is optional. */
function fieldsOf(shape: Shape | undefined) {
  const fields = new Map<string, { shape: Shape; optional: boolean }>();
  if (typeof shape === "object" && "object" in shape)
    for (const [key, value] of Object.entries(shape.object))
      fields.set(key.replace(/\?$/, ""), {
        shape: value,
        optional: key.endsWith("?"),
      });
  return fields;
}

/** Why a value of `from` may not be a value of `to`; empty when it always is.
 * `keep` also refuses dropping an optional field, which a reader may use. */
function narrows(from: Shape, to: Shape, at: string, keep: boolean): string[] {
  if (to === "unknown") return [];
  if (typeof from === "object" && "anyOf" in from)
    return from.anyOf.flatMap((member) => narrows(member, to, at, keep));
  if (typeof to === "object" && "anyOf" in to)
    return to.anyOf.some((member) => !narrows(from, member, at, keep).length)
      ? []
      : [`${at}: ${text(from)} is not one of ${text(to)}`];
  if (typeof from === "object" && typeof to === "object") {
    if ("items" in from && "items" in to)
      return narrows(from.items, to.items, `${at}[]`, keep);
    if ("values" in from && "values" in to)
      return narrows(from.values, to.values, `${at}{}`, keep);
    // A map reader accepts an object whose every field reads as its values.
    if ("object" in from && "values" in to)
      return [...fieldsOf(from)].flatMap(([field, found]) =>
        narrows(found.shape, to.values, `${at}.${field}`, keep),
      );
    if ("object" in from && "object" in to) {
      const have = fieldsOf(from);
      return [...fieldsOf(to)].flatMap(([field, want]) => {
        const found = have.get(field);
        if (!found && keep) return [`${at}.${field}: removed`];
        if (!found)
          return want.optional ? [] : [`${at}.${field}: new and required`];
        return [
          ...(found.optional && !want.optional
            ? [
                `${at}.${field}: ${keep ? "may now be absent" : "became required"}`,
              ]
            : []),
          ...narrows(found.shape, want.shape, `${at}.${field}`, keep),
        ];
      });
    }
  }
  const constant = constOf(from);
  if (constant !== undefined && typeof constant === to) return [];
  return text(from) === text(to)
    ? []
    : [`${at}: ${text(to)} became ${text(from)}`];
}

/** Every way `next` breaks a side built against `previous`: a reply that no
 * longer reads as the old one or drops a field, or a request the old browser
 * sends that is refused, drops a field or misses a newly required one. */
export function breakingChanges(previous: Contract, next: Contract): string[] {
  return Object.entries(previous).flatMap(([key, old]) => {
    const now = next[key];
    if (!now) return [`${key}: route removed`];
    return [
      ...narrows(now.reply, old.reply, `${key} reply`, true),
      ...(["query", "body"] as const).flatMap((part) => {
        const before = old[part] ?? { object: {} };
        const after = now[part] ?? { object: {} };
        const kept = fieldsOf(after);
        return [
          ...narrows(before, after, `${key} ${part}`, false),
          ...[...fieldsOf(before).keys()]
            .filter((field) => !kept.has(field))
            .map((field) => `${key} ${part}.${field}: removed`),
        ];
      }),
    ];
  });
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode !== "--update" && mode !== "--breaking") {
    console.error(
      "usage: bun tests/checks/browser_api_contract.ts --update | --breaking",
    );
    process.exit(2);
  }
  const current = currentContract();
  const json = await format(JSON.stringify(current), { parser: "json" });
  if (mode === "--update") {
    const saved = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as Contract;
    const breaks = breakingChanges(saved, current);
    if (breaks.length) {
      console.error(
        `Breaking changes. Keep the old shape served, or record a revision with --breaking:\n${breaks.join("\n")}`,
      );
      process.exit(1);
    }
  } else {
    const file = join(REVISIONS, `${(revisions().at(-1) ?? 0) + 1}.json`);
    writeFileSync(file, json);
    console.log(`wrote ${file}`);
  }
  writeFileSync(SNAPSHOT, json);
  console.log(`wrote ${SNAPSHOT}`);
}
