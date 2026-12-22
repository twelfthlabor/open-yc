// The tool file: plain JSON you can read, edit and commit. It never holds a secret or a page's contents.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Scalar = string | number | boolean;

/** Text with slots such as {{input.query}}, {{secret.password}}, {{s1.csrf}} or {{cookie.XSRF-TOKEN}}. */
export type Template = string;

export interface Input {
  name: string;
  type: "string" | "number" | "boolean";
  /** The value from the recording. `patchbay check` runs the tool with it. */
  example: Scalar;
}

export interface Secret {
  name: string;
  about: string;
  /** The site may work without it; the recording could not tell. */
  optional?: boolean;
}

/** A value the site makes up each time, such as a form token, read from a step's response. */
export interface Take {
  name: string;
  from: { json: (string | number)[] } | { field: string } | { meta: string } | { before: string; after: string };
}

export type Body = { json: Json } | { form: [string, Template][] } | { text: Template; type: string };

export interface Step {
  id: string;
  method: string;
  origin: string;
  path: Template;
  query: [string, Template][];
  headers: Record<string, Template>;
  body?: Body;
  takes: Take[];
  /** Signs in. Its success is judged by whether a later step gets in. */
  login?: boolean;
}

export type Shape = "any" | "string" | "number" | "boolean" | { list: Shape } | { fields: Record<string, Shape>; optional?: string[] };

export interface TableShape {
  name: string;
  /** Column headings, or row labels for a table that lists one thing's details. */
  labels: string[];
}

export type Answer = { type: "json"; shape: Shape } | { type: "tables"; tables: TableShape[] } | { type: "csv"; labels: string[] } | { type: "text" };

export interface Tool {
  patchbay: 1;
  name: string;
  description: string;
  effect: "read" | "write";
  inputs: Input[];
  secrets: Secret[];
  steps: Step[];
  answer: Answer;
}

export interface Table {
  name: string;
  rows?: Record<string, string>[];
  details?: Record<string, string>;
}

export type FailureKind = "input" | "secret" | "signed_out" | "refused" | "changed" | "site" | "network";
export type Result = { ok: true; data: Json } | { ok: false; kind: FailureKind; message: string; changes?: string[] };

/** A mistake the person can fix, shown to them as it is. */
export class PatchbayError extends Error {}
