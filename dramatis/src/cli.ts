#!/usr/bin/env node
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { Library } from "./core/library.ts";
import { Generator } from "./core/generator.ts";
import { anthropicProvider, ollamaProvider, type Provider } from "./core/cast/llm.ts";
import { consoleMailer, createApp, resendMailer } from "./server/app.ts";
import { kokoroRenderer } from "./server/kokoro.ts";
import { SqliteStore } from "./server/store.ts";

const USAGE = `dramatis: every character in your story gets their own voice

  dramatis serve [--port 47400] [--host 127.0.0.1] [--data DIR]

Settings (environment variables):
  ANTHROPIC_API_KEY      Better speaker detection with Claude. Billed to your key.
  DRAMATIS_MODEL         Claude model to use. Default: claude-opus-5-5.
  OLLAMA_MODEL           Better speaker detection with a local Ollama model, such as llama3.2:3b.
  OLLAMA_HOST            Ollama address. Default: http://127.0.0.1:11434.
  PUBLIC_URL             This server's public address, used in sign-in links.
  RESEND_API_KEY         Sends sign-in emails. Without it, links print in this terminal.
  MAIL_FROM              The address sign-in emails come from.
`;

function flag(args: string[], name: string, fallback: string): string {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

function chooseProvider(): Provider | null {
  if (process.env.ANTHROPIC_API_KEY) return anthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY, model: process.env.DRAMATIS_MODEL || undefined });
  if (process.env.OLLAMA_MODEL) return ollamaProvider({ model: process.env.OLLAMA_MODEL, host: process.env.OLLAMA_HOST || undefined });
  return null;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "serve") {
    console.log(USAGE);
    process.exit(command && command !== "--help" && command !== "help" ? 1 : 0);
  }
  const port = Number(flag(args, "port", "47400"));
  const hostname = flag(args, "host", "127.0.0.1");
  const data = resolve(flag(args, "data", join(homedir(), ".dramatis")));
  const publicUrl = process.env.PUBLIC_URL || undefined;
  const store = new SqliteStore(join(data, "library.db"));
  const generator = new Generator(store, kokoroRenderer(data));
  const provider = chooseProvider();
  const library = new Library(store, generator, provider);
  const mailer = process.env.RESEND_API_KEY ? resendMailer(process.env.RESEND_API_KEY, process.env.MAIL_FROM || "dramatis <onboarding@resend.dev>") : consoleMailer;
  const allowedHosts = ["localhost", "127.0.0.1", "[::1]", ...(publicUrl ? [new URL(publicUrl).hostname] : [])];
  const staticDir = resolve(import.meta.dirname, "../dist");
  const app = createApp({ library, store, mailer, publicUrl, allowedHosts, staticDir });
  // The adapter's global Response override breaks the speech model's download: its `instanceof Response` check fails.
  serve({ fetch: app.fetch, port, hostname, overrideGlobalObjects: false }, (info) => {
    console.log(`dramatis is on http://${hostname}:${info.port}`);
    console.log(`library: ${join(data, "library.db")}`);
    console.log(provider ? `speaker detection: rules, then ${provider.label}` : "speaker detection: rules only (set ANTHROPIC_API_KEY or OLLAMA_MODEL to improve it)");
  });
  await generator.resume();
}

void main();
