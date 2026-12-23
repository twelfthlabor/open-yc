#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { build, fixedValues } from "./core/build.ts";
import { readHar } from "./core/har.ts";
import { envName, parseTool, runTool } from "./core/run.ts";
import { PatchbayError, type Tool } from "./core/types.ts";
import { createApi } from "./server/http.ts";
import { serveMcp, type Runner } from "./server/mcp.ts";

const HELP = `patchbay turns a recording of you using a website into a tool that programs and agents can call.

  patchbay inspect <recording.har>             list the requests in a recording
  patchbay build <recording.har> --name <name> make a tool file
      --input <name>=<what you typed>          a value to ask for each time (repeat for more)
      --about <text>                           what the tool does, for agents
      --request <number>                       the request that answers, if the guess is wrong
      --effect read|write                      whether it changes anything on the site
      --session login|cookie                   sign in each time, or use a cookie from your browser
      --out <file>                             where to save it (default <name>.tool.json)
  patchbay run <file> [name=value ...]         run a tool once (--yes if it changes things)
  patchbay check <file or folder>              run each tool with its example and report what changed
  patchbay mcp <file or folder>                serve the tools to an agent over MCP
  patchbay serve <file or folder>              serve them over HTTP (--port, default 4870)

Passwords and cookies are read from environment variables and never saved.`;

function pairs(list: string[]): Record<string, string> {
  return Object.fromEntries(list.map((item) => {
    const at = item.indexOf("=");
    if (at < 1) throw new PatchbayError(`"${item}" should look like name=value.`);
    return [item.slice(0, at), item.slice(at + 1)];
  }));
}

function read(path: string | undefined, what: string): string {
  if (!path) throw new PatchbayError(`Which ${what}? See patchbay --help.`);
  if (!existsSync(path)) throw new PatchbayError(`There is no file at ${path}.`);
  return readFileSync(path, "utf8");
}

function loadTools(path: string | undefined): Tool[] {
  if (!path || !existsSync(path)) throw new PatchbayError(path ? `There is nothing at ${path}.` : "Which tool file or folder? See patchbay --help.");
  const files = statSync(path).isDirectory() ? readdirSync(path).filter((f) => f.endsWith(".tool.json")).map((f) => join(path, f)) : [path];
  if (!files.length) throw new PatchbayError(`No .tool.json files are in ${path}.`);
  const tools = files.map((f) => parseTool(readFileSync(f, "utf8")));
  const twice = tools.find((t, i) => tools.findIndex((o) => o.name === t.name) !== i);
  if (twice) throw new PatchbayError(`Two tools are called ${twice.name}.`);
  return tools;
}

const run: Runner = (tool, inputs) => runTool(tool, inputs, Object.fromEntries(tool.secrets.map((s) => [s.name, process.env[envName(tool, s.name)]])));

const commands: Record<string, (args: string[], options: Options) => Promise<number>> = {
  async inspect([file]) {
    const rec = readHar(read(file, "recording"));
    for (const ex of rec.exchanges) console.log(`${String(ex.number).padStart(3)}  ${ex.method.padEnd(5)} ${String(ex.response.status).padEnd(4)} ${ex.response.kind.padEnd(5)} ${ex.url.pathname}${ex.url.search.slice(0, 60)}`);
    const others = Object.entries(rec.skipped);
    if (others.length) console.log(`\nLeft out, other sites: ${others.map(([host, n]) => `${host} (${n})`).join(", ")}`);
    return 0;
  },

  async build([file], options) {
    if (options.effect && options.effect !== "read" && options.effect !== "write") throw new PatchbayError("--effect is read or write.");
    if (options.session && options.session !== "login" && options.session !== "cookie") throw new PatchbayError("--session is login or cookie.");
    if (!options.name) throw new PatchbayError("Give the tool a name with --name.");
    const { tool, notes, request } = build(readHar(read(file, "recording")), {
      name: options.name,
      description: options.about,
      inputs: pairs(options.input ?? []),
      request: options.request === undefined ? undefined : Number(options.request),
      effect: options.effect as "read" | "write" | undefined,
      session: options.session as "login" | "cookie" | undefined,
    });
    const out = options.out ?? `${tool.name}.tool.json`;
    writeFileSync(out, `${JSON.stringify(tool, null, 2)}\n`);
    console.log(`Saved ${out}. It answers with ${request.method} ${request.url.pathname} (request ${request.number}), in ${tool.steps.length} ${tool.steps.length === 1 ? "step" : "steps"}.`);
    const fixed = fixedValues(tool);
    if (fixed.length) console.log(`Always sent as recorded: ${fixed.map((f) => `${f.key}=${f.value.slice(0, 40)}`).join(", ")}`);
    for (const note of notes) console.log(`- ${note}`);
    if (tool.secrets.length) console.log(`\nSet before running:\n${tool.secrets.map((s) => `  ${envName(tool, s.name)}  ${s.about}${s.optional ? " (only if needed)" : ""}`).join("\n")}`);
    return 0;
  },

  async run([file, ...inputs], options) {
    const tool = parseTool(read(file, "tool file"));
    if (tool.effect === "write" && !options.yes) throw new PatchbayError(`${tool.name} changes things on ${new URL(tool.steps[0].origin).hostname}. Add --yes to run it.`);
    const result = await run(tool, pairs(inputs));
    if (!result.ok) {
      console.error(result.message);
      return 1;
    }
    console.log(JSON.stringify(result.data, null, 2));
    return 0;
  },

  async check([path], options) {
    let failed = 0;
    for (const tool of loadTools(path)) {
      if (tool.effect === "write" && !options.yes) {
        console.log(`skipped  ${tool.name}: it changes things (--yes runs it with its example)`);
        continue;
      }
      const result = await run(tool, Object.fromEntries(tool.inputs.map((i) => [i.name, i.example])));
      if (!result.ok) failed++;
      console.log(result.ok ? `ok       ${tool.name}` : `${result.kind.padEnd(8)} ${tool.name}: ${result.message}`);
    }
    return failed ? 1 : 0;
  },

  async mcp([path]) {
    await serveMcp(loadTools(path), run);
    return 0;
  },

  async serve([path], options) {
    const tools = loadTools(path);
    const port = Number(options.port ?? 4870);
    const server = createApi(tools, run);
    await new Promise<void>((done, fail) => server.once("error", fail).listen(port, "127.0.0.1", done));
    console.log(`Serving ${tools.map((t) => t.name).join(", ")} on http://127.0.0.1:${port}. The API is described at /openapi.json.`);
    return new Promise(() => {});
  },
};

const OPTIONS = {
  name: { type: "string" },
  input: { type: "string", multiple: true },
  about: { type: "string" },
  request: { type: "string" },
  effect: { type: "string" },
  session: { type: "string" },
  out: { type: "string", short: "o" },
  port: { type: "string" },
  yes: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;
type Options = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

export async function main(argv: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
    const [name, ...args] = positionals;
    if (values.help || !name) {
      console.log(HELP);
      return 0;
    }
    if (!Object.hasOwn(commands, name)) throw new PatchbayError(`There is no command called ${name}. See patchbay --help.`);
    return await commands[name](args, values);
  } catch (error) {
    const known = error instanceof PatchbayError || String((error as { code?: string }).code).startsWith("ERR_PARSE_ARGS") || (error as { code?: string }).code === "EADDRINUSE";
    if (!known) throw error;
    console.error((error as Error).message);
    return 2;
  }
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) process.exitCode = await main(process.argv.slice(2));
