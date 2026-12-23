import { mapValues } from "../../src/core/template.ts";
import type { Tool } from "../../src/core/types.ts";

export type Kind = "input" | "secret" | "site";
export interface Socket {
  id: string;
  label: string;
  /** Jack this socket is wired to, and where that value comes from in words. */
  from: string;
  kind: Kind;
  says: string;
}

/** Every value a step is given on each run, and where it comes from. */
export function sockets(tool: Tool, step: number): Socket[] {
  const found = new Map<string, Socket>();
  mapValues(tool.steps[step], (value, key) => {
    for (const [, name] of String(value).matchAll(/\{\{([^{}]+)\}\}/g)) {
      const [source, ...rest] = name.split(".");
      const at = tool.steps.findIndex((s) => s.id === source);
      const kind: Kind = source === "input" || source === "secret" ? source : "site";
      const says = kind === "input" ? "you give it" : kind === "secret" ? "kept outside the file" : source === "cookie" ? "from a cookie" : `from step ${at + 1}`;
      if (key !== "referer" && !found.has(name)) found.set(name, { id: `${step}:${name}`, label: key || rest.join("."), from: name, kind, says });
    }
    return value;
  });
  return [...found.values()];
}
