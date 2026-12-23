// The outline of an answer: which fields it has and what type each is, never the values. A run compares
// what came back with it, so a site that changed is reported instead of returning wrong data.
import type { Json, Shape, TableShape } from "./types.ts";

const isFields = (s: Shape): s is { fields: Record<string, Shape>; optional?: string[] } => typeof s === "object" && "fields" in s;
const isList = (s: Shape): s is { list: Shape } => typeof s === "object" && "list" in s;

export function shapeOf(value: Json): Shape {
  if (value === null) return "any";
  if (Array.isArray(value)) return { list: value.length ? value.map(shapeOf).reduce(merge) : "any" };
  if (typeof value === "object") return { fields: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shapeOf(v)])) };
  return typeof value as "string" | "number" | "boolean";
}

/** One outline for both. A field that only one of them has becomes optional. */
function merge(a: Shape, b: Shape): Shape {
  if (isList(a) && isList(b)) return { list: a.list === "any" ? b.list : b.list === "any" ? a.list : merge(a.list, b.list) };
  if (isFields(a) && isFields(b)) {
    const names = [...new Set([...Object.keys(a.fields), ...Object.keys(b.fields)])];
    const optional = names.filter((n) => !(n in a.fields) || !(n in b.fields) || a.optional?.includes(n) || b.optional?.includes(n));
    const fields = Object.fromEntries(names.map((n) => [n, n in a.fields && n in b.fields ? merge(a.fields[n], b.fields[n]) : (a.fields[n] ?? b.fields[n])]));
    return optional.length ? { fields, optional } : { fields };
  }
  return a === b ? a : "any";
}

const nameOf = (value: Json) => (Array.isArray(value) ? "a list" : value && typeof value === "object" ? "an object" : `a ${typeof value}`);
const say = (s: Shape) => (isList(s) ? "a list" : isFields(s) ? "an object" : `a ${s}`);

/** What is missing or has another type. New fields and empty values are not changes. */
export function compare(shape: Shape, value: Json, at = "the answer"): string[] {
  if (shape === "any" || value === null) return [];
  const wrong = isList(shape) ? !Array.isArray(value) : isFields(shape) ? typeof value !== "object" || Array.isArray(value) : typeof value !== shape;
  if (wrong) return [`${at} was ${say(shape)} and is now ${nameOf(value)}`];
  if (isList(shape)) return [...new Set((value as Json[]).flatMap((v) => compare(shape.list, v, at === "the answer" ? "each item" : `${at}[]`)))];
  if (!isFields(shape)) return [];
  return Object.entries(shape.fields).flatMap(([name, field]) => {
    const path = at === "the answer" ? name : `${at}.${name}`;
    const next = (value as Record<string, Json>)[name];
    if (next === undefined) return shape.optional?.includes(name) ? [] : [`${path} is missing`];
    return compare(field, next, path);
  });
}

/** The same table later on. A heading can name the record it shows ("Order 88145"), so columns count too. */
export function findTable<T extends TableShape>(old: TableShape, now: T[]): T | undefined {
  const shared = (t: T) => t.labels.filter((l) => old.labels.includes(l)).length;
  return now.find((t) => t.name === old.name) ?? now.filter((t) => shared(t) * 2 >= old.labels.length).sort((a, b) => shared(b) - shared(a))[0];
}

export function compareTables(before: TableShape[], now: TableShape[]): string[] {
  return before.flatMap((old) => {
    const same = findTable(old, now);
    if (!same) return [`the table "${old.name}" is missing (some sites leave it out when nothing matches)`];
    const added = same.labels.filter((l) => !old.labels.includes(l));
    return old.labels.filter((l) => !same.labels.includes(l)).map((l) => `"${l}" is missing from the table "${old.name}"${added.length ? `, which now has ${added.map((a) => `"${a}"`).join(", ")}` : ""}`);
  });
}

export function compareColumns(before: string[], now: string[]): string[] {
  const added = now.filter((l) => !before.includes(l));
  return before.filter((l) => !now.includes(l)).map((l) => `"${l}" is missing from the file${added.length ? `, which now has ${added.map((a) => `"${a}"`).join(", ")}` : ""}`);
}

export function toJsonSchema(shape: Shape): Json {
  if (shape === "any") return {};
  if (isList(shape)) return { type: "array", items: toJsonSchema(shape.list) };
  if (isFields(shape)) return { type: "object", properties: Object.fromEntries(Object.entries(shape.fields).map(([k, v]) => [k, toJsonSchema(v)])) };
  return { type: shape };
}
