#!/usr/bin/env bun
// Each spec action needs a modelStep("<Model>", "<Action>" call unless listed
// under `Environment actions:`; steps name known actions; cited paths exist.
// specs/tla/cases.txt rows must match their specs and README control tables.
// bun tests/checks/model_steps.ts
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

/** Actions of a spec's Next, and those it lists as environment actions. */
export function modelActions(source: string): {
  all: string[];
  environment: string[];
  logged: string[];
} {
  const lines = source.split("\n");
  const bodies = new Map<string, string>();
  let current: string | undefined;
  for (const line of lines) {
    const name = /^(\w+)\s*(\(.*?\))?\s*==/.exec(line)?.[1];
    if (name) bodies.set((current = name), "");
    else if (/^\S/.test(line)) current = undefined;
    if (current) bodies.set(current, `${bodies.get(current)}${line}\n`);
  }
  const primed = (name: string, seen = new Set<string>()): boolean => {
    const body = bodies.get(name) ?? "";
    if (/\w'/.test(body)) return true;
    seen.add(name);
    return [...body.matchAll(/\b(\w+)\b/g)].some(
      ([word]) => !seen.has(word) && bodies.has(word) && primed(word, seen),
    );
  };
  const next = (bodies.get("Next") ?? "").replace(/^Next\s*==/, "");
  const all = [
    ...new Set(
      [...next.matchAll(/\b(\w+)\b/g)]
        .map((match) => match[1]!)
        .filter((name) => primed(name)),
    ),
  ];
  const environment =
    /^\\\* Environment actions:(.*)$/m.exec(source)?.[1]?.trim().split(/\s+/) ??
    [];
  return {
    all,
    environment,
    logged: all.filter((action) => !environment.includes(action)),
  };
}

function files(dir: string, suffix: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      return entry.name === "node_modules" || entry.name === "dist"
        ? []
        : files(path, suffix);
    return suffix.test(entry.name) ? [path] : [];
  });
}

/** Rows of specs/tla/cases.txt checked against their specs and READMEs. */
function caseErrors(root: string, specs: string): string[] {
  const errors: string[] = [];
  const paths = new Map<string, string>();
  for (const path of files(specs, /\.tla$/)) {
    const spec = basename(path, ".tla");
    const first = paths.get(spec);
    if (first)
      errors.push(
        `${relative(root, path)}: spec ${spec} duplicates ${relative(root, first)}`,
      );
    else paths.set(spec, path);
  }
  const rows = readFileSync(join(specs, "cases.txt"), "utf8")
    .split("\n")
    .filter((line) => line.trim() && !line.startsWith("#"))
    .map((line) => {
      const [name = "", spec = "", expected = "", ...overrides] =
        line.split(/\s+/);
      return { name, spec, expected, overrides };
    });
  const names = new Set<string>();
  for (const { name } of rows)
    if (names.has(name)) errors.push(`cases.txt: duplicate case ${name}`);
    else names.add(name);
  for (const [spec, path] of paths) {
    const own = rows.filter((row) => row.spec === spec);
    for (const kind of ["exhaust", "trace"])
      if (!own.some((row) => row.expected === kind))
        errors.push(`cases.txt: ${spec} has no ${kind} row`);
    const source = readFileSync(path, "utf8");
    const cfg = readFileSync(path.replace(/\.tla$/, ".cfg"), "utf8");
    const defined = (name: string) =>
      new RegExp(`^${name}\\s*==`, "m").test(source);
    for (const row of own)
      for (const key of row.overrides.map((o) => o.split("=")[0]!))
        if (!new RegExp(`^ *${key}\\b`, "m").test(cfg))
          errors.push(
            `cases.txt: ${row.name} overrides ${key}, not in the cfg`,
          );
    const controls = own.filter(
      (row) => !["exhaust", "trace"].includes(row.expected),
    );
    for (const row of controls) {
      const listed = row.overrides
        .find((o) => o.startsWith("INVARIANTS="))
        ?.slice("INVARIANTS=".length)
        .split(",");
      const checked =
        listed ?? /^INVARIANTS (.*)$/m.exec(cfg)?.[1]?.split(" ") ?? [];
      for (const name of new Set([...checked, row.expected]))
        if (!defined(name))
          errors.push(
            `cases.txt: ${row.name} names ${name}, not an invariant of ${spec}`,
          );
      if (!checked.includes(row.expected))
        errors.push(`cases.txt: ${row.name} does not check ${row.expected}`);
    }
    const folder = basename(dirname(path));
    const readme = join(dirname(path), "README.md");
    const table = [
      ...readFileSync(readme, "utf8").matchAll(
        /^\| `([\w-]+)` +\| `(\w+)` +\|/gm,
      ),
    ].map(([, name, invariant]) => {
      const full = own.some((row) => row.name === `${folder}-${name}`)
        ? `${folder}-${name}`
        : name;
      return `${full} ${invariant}`;
    });
    const expected = controls.map((row) => `${row.name} ${row.expected}`);
    for (const entry of table)
      if (!expected.includes(entry))
        errors.push(
          `${relative(root, readme)}: control ${entry} is not a cases.txt row`,
        );
    for (const entry of expected)
      if (!table.includes(entry))
        errors.push(`${relative(root, readme)}: control table lacks ${entry}`);
  }
  for (const row of rows)
    if (!paths.has(row.spec))
      errors.push(`cases.txt: ${row.name}: unknown spec ${row.spec}`);
  return errors;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "../..");
  const specs = join(root, "specs/tla");
  const errors: string[] = [];
  const models = new Map<string, ReturnType<typeof modelActions>>();
  for (const path of files(specs, /\.tla$/)) {
    const source = readFileSync(path, "utf8");
    const actions = modelActions(source);
    if (actions.all.length) models.set(basename(path, ".tla"), actions);
    for (const name of actions.environment)
      if (!actions.all.includes(name))
        errors.push(
          `${relative(root, path)}: environment action ${name} is not in Next`,
        );
  }
  for (const path of files(specs, /\.(tla|md)$/))
    for (const [cited] of readFileSync(path, "utf8").matchAll(
      /(?<![\w./-])(?:src|web|tests|specs|docs|tools|patches)\/[\w./-]*\.[a-z]+\b/g,
    ))
      if (
        !existsSync(join(root, cited)) &&
        !existsSync(join(dirname(path), cited))
      )
        errors.push(`${relative(root, path)}: cites missing path ${cited}`);

  const steps = new Map<string, Set<string>>();
  for (const path of [
    ...files(join(root, "src"), /\.ts$/),
    ...files(join(root, "web"), /\.ts$/),
  ])
    for (const [, model, action] of readFileSync(path, "utf8").matchAll(
      /\bmodelStep\(\s*"(\w+)",\s*"(\w+)"/g,
    )) {
      const where = relative(root, path);
      const spec = models.get(model!);
      if (!spec) errors.push(`${where}: unknown model ${model}`);
      else if (!spec.logged.includes(action!))
        errors.push(`${where}: ${model} has no logged action ${action}`);
      steps.set(model!, (steps.get(model!) ?? new Set()).add(action!));
    }
  for (const [model, { logged }] of models)
    for (const action of logged)
      if (!steps.get(model)?.has(action))
        errors.push(
          `${model}: no modelStep("${model}", "${action}" in src/ or web/`,
        );
  errors.push(...caseErrors(root, specs));
  for (const error of errors) console.error(error);
  if (errors.length) process.exit(1);
}
