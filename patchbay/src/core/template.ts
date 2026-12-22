// Slots in recorded requests, and filling them in.
import { PatchbayError, type Body, type Json, type Scalar, type Step } from "./types.ts";

const SLOT = /\{\{((?:input|secret|cookie|s\d+)\.[^{}]+)\}\}/g;

export type Values = Map<string, Scalar>;

export function fill(template: string, values: Values, encode: (s: string) => string = (s) => s): string {
  return template.replace(SLOT, (_, name: string) => encode(String(values.get(name) ?? "")));
}

/** A value that is one whole slot keeps its type, so a number stays a number in JSON. */
function fillJson(value: Json, values: Values): Json {
  if (typeof value === "string") {
    const whole = /^\{\{([^{}]+)\}\}$/.exec(value)?.[1];
    return whole && values.has(whole) ? values.get(whole)! : fill(value, values);
  }
  if (Array.isArray(value)) return value.map((v) => fillJson(v, values));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillJson(v, values)]));
  return value;
}

export function fillStep(step: Step, values: Values): { url: string; headers: Record<string, string>; body?: string } {
  const query = new URLSearchParams(step.query.map(([k, v]) => [k, fill(v, values)]));
  const path = fill(step.path, values, encodeURIComponent);
  // Encoding leaves dots alone, and a URL reads ".." as "go up a level".
  if (path.split("/").some((part) => part === "." || part === "..")) throw new PatchbayError('"." and ".." cannot be used in an address.');
  const url = `${step.origin}${path}${step.query.length ? `?${query}` : ""}`;
  // A line break in a header would let a value add headers of its own.
  const headers = Object.fromEntries(Object.entries(step.headers).map(([k, v]) => [k, fill(v, values).replace(/[\r\n]+/g, " ")]));
  const body = step.body && fillBody(step.body, values);
  if (body) headers["content-type"] = body.type;
  return { url, headers, body: body?.text };
}

function fillBody(body: Body, values: Values): { type: string; text: string } {
  if ("json" in body) return { type: "application/json", text: JSON.stringify(fillJson(body.json, values)) };
  if ("form" in body) return { type: "application/x-www-form-urlencoded", text: new URLSearchParams(body.form.map(([k, v]) => [k, fill(v, values)])).toString() };
  return { type: body.type, text: fill(body.text, values) };
}

export type Place = "path" | "query" | "header" | "form" | "json" | "text";
export type Visit = (value: Scalar, key: string, place: Place) => Scalar;

/** Rebuilds a step with every value it sends passed through `visit`. */
export function mapValues(step: Step, visit: Visit): Step {
  const text = (value: string, key: string, place: Place) => String(visit(value, key, place));
  const json = (value: Json, key: string): Json => {
    if (Array.isArray(value)) return value.map((v) => json(v, key));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, json(v, k)]));
    return value === null ? null : visit(value, key, "json");
  };
  const segments = step.path.split("/");
  const body = step.body;
  return {
    ...step,
    path: segments.map((s, i) => {
      const plain = safeDecode(s);
      const next = text(plain, segments[i - 1] ?? "", "path");
      return next === plain ? s : next;
    }).join("/"),
    query: step.query.map(([k, v]) => [k, text(v, k, "query")]),
    headers: Object.fromEntries(Object.entries(step.headers).map(([k, v]) => [k, text(v, k, "header")])),
    ...(body && { body: "json" in body ? { json: json(body.json, "") } : "form" in body ? { form: body.form.map(([k, v]) => [k, text(v, k, "form")] as [string, string]) } : { ...body, text: text(body.text, "", "text") } }),
  };
}

export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
