// A local, stateful stand-in for Modal's control plane, spoken over gRPC on the simulator's port.
// Modal's gRPC API is private and changes between releases, so instead of copying it, the
// simulator loads the message definitions from the installed `modal` package: requests decode with
// the same code the client encodes them with, whatever version that is. Each call is turned into
// proto-JSON and run through the normal simulator pipeline, so it is logged, faultable and
// replayable like any HTTP vendor.
//
// Covered: auth tokens, apps, images, deployed Functions (remote, spawn, retries of internal
// failures, timeouts, remote errors, calls that finish only when the simulated clock passes their
// duration), Queues (blocking get, partitions, size limit), Secrets, and Sandboxes with exec through
// the task command router. Commands in a sandbox never run on this machine: they are answered by a
// few built-ins (echo, cat, ls, pwd, env, true, false, exit, sleep, with > and >> redirects) or by
// scripted responses seeded in the `commands` table.
import { createHash } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders, ServerHttp2Stream } from "node:http2";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import type { Json, Req, Res, Sim, Vendor } from "../core/sim.ts";

type Obj = Record<string, Json>;
type Codec = { decode(b: Uint8Array): Json; encode(m: Json): { finish(): Uint8Array }; toJSON(m: Json): Json; fromJSON(o: Json): Json };
type Method = { name: string; requestStream: boolean; responseStream: boolean; requestType: Codec; responseType: Codec };

const ROUTER = "modal.task_command_router.TaskCommandRouter";
const QUEUE_PARTITION_MAX = 5000;

// ---------- definitions from the installed modal package ----------

let defs: Promise<Map<string, Method>> | undefined;

/** gRPC methods by path ("/modal.client.ModalClient/FunctionGet"), using the modal package's own codecs. */
export function definitions(): Promise<Map<string, Method>> {
  defs ??= (async () => {
    let entry: string;
    try {
      entry = fileURLToPath(import.meta.resolve("modal"));
    } catch {
      throw new Error("The Modal simulator needs the `modal` npm package (npm i -D modal) to read Modal's message definitions.");
    }
    const src = await readFile(entry, "utf8");
    if (!src.includes("var ModalClientDefinition =") || !src.includes("var TaskCommandRouterDefinition =")) throw new Error("This version of the modal package doesn't bundle the definitions the simulator reads.");
    const version = JSON.parse(await readFile(join(dirname(entry), "..", "package.json"), "utf8")).version;
    // The copy sits next to the original so the bundle's own imports resolve exactly as they do there.
    const copy = join(dirname(entry), `.understudy-defs-${version}.mjs`);
    try {
      await access(copy);
    } catch {
      await writeFile(copy, `${src}\nexport { ModalClientDefinition as __understudyClient, TaskCommandRouterDefinition as __understudyRouter };\n`);
    }
    const mod = await import(pathToFileURL(copy).href);
    const byPath = new Map<string, Method>();
    for (const def of [mod.__understudyClient, mod.__understudyRouter]) for (const m of Object.values(def.methods) as Method[]) byPath.set(`/${def.fullName}/${m.name}`, m);
    return byPath;
  })();
  return defs;
}

let cborLib: Promise<{ encode(v: Json): Uint8Array; decode(b: Uint8Array): Json }> | undefined;
const cbor = () => (cborLib ??= import("cbor-x") as never);

// ---------- gRPC transport ----------

const GRPC: Record<number, number> = { 400: 3, 401: 16, 403: 7, 404: 5, 409: 6, 412: 9, 429: 8, 501: 12, 503: 14, 504: 4 };

function trailersOnly(stream: ServerHttp2Stream, code: number, message: string) {
  if (stream.destroyed || stream.headersSent) return;
  stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": String(code), "grpc-message": encodeURIComponent(message) }, { endStream: true });
}

function frame(bytes: Uint8Array) {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([head, Buffer.from(bytes)]);
}

async function serve(sim: Sim, stream: ServerHttp2Stream, headers: IncomingHttpHeaders) {
  const path = String(headers[":path"] ?? "");
  const chunks: Buffer[] = [];
  stream.on("data", (c: Buffer) => chunks.push(c));
  await new Promise((ok) => stream.on("end", ok));
  let methods: Map<string, Method>;
  try {
    methods = await definitions();
  } catch (e) {
    return trailersOnly(stream, 13, (e as Error).message);
  }
  const m = methods.get(path);
  if (!m) return trailersOnly(stream, 12, `${path} is not a Modal method.`);
  if (m.requestStream) return trailersOnly(stream, 12, `understudy doesn't simulate client-streaming ${m.name}.`);
  const buf = Buffer.concat(chunks);
  let msg: Uint8Array = buf.length >= 5 ? buf.subarray(5, 5 + buf.readUInt32BE(1)) : new Uint8Array();
  if (buf[0] === 1) msg = gunzipSync(msg);
  const body = m.requestType.toJSON(m.requestType.decode(msg));
  const flat: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined) flat[k] = String(v);
  const res = await sim.request({ method: "POST", path, query: new URLSearchParams(), headers: flat, body });
  if (res.status !== 200) return trailersOnly(stream, GRPC[res.status] ?? 13, String((res.body as Obj)?.error?.message ?? `status ${res.status}`));
  if (stream.destroyed) return;
  const items: Json[] = m.responseStream ? ((res.body as Obj)?.stream ?? []) : [res.body];
  stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
  stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
  for (const it of items) stream.write(frame(m.responseType.encode(m.responseType.fromJSON(it)).finish()));
  stream.end();
}

// ---------- helpers ----------

const ok = (body: Json): Res => ({ status: 200, body });
const err = (status: number, message: string): Res => ({ status, body: { error: { message } } });
const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64");
const unb64 = (s: Json) => Buffer.from(String(s ?? ""), "base64");
const hashId = (sim: Sim, prefix: string) => `${prefix}-${createHash("sha1").update(`${sim.seed}:${prefix}:${sim.next(`modal:${prefix}`)}`).digest("base64url").replace(/[-_]/g, "").slice(0, 22)}`;
const jwt = (claims: Obj) => `${[{ alg: "HS256", typ: "JWT" }, claims].map((p) => Buffer.from(JSON.stringify(p)).toString("base64url")).join(".")}.understudy`;
const createIfMissing = (t: Json) => t === "OBJECT_CREATION_TYPE_CREATE_IF_MISSING" || t === 1;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rows = (sim: Sim, t: string) => Object.values(sim.table(t));
const byName = (sim: Sim, t: string, name: string) => rows(sim, t).find((r) => r.name === name);

// ---------- functions ----------

type Outcome = { status: string; value?: Json; exception?: string };

/** What a seeded function returns. `kind` picks a behavior; the workspace scenario has one of each. */
function runFunction(f: Obj, args: Json[], kwargs: Obj, attempt: number): Outcome {
  switch (f.kind) {
    case "echo":
      return { status: "GENERIC_STATUS_SUCCESS", value: { args, kwargs } };
    case "embed": {
      const digest = createHash("sha256").update(String(args[0] ?? kwargs.text ?? "")).digest();
      return { status: "GENERIC_STATUS_SUCCESS", value: Array.from({ length: f.dims ?? 8 }, (_, i) => Math.round(((digest[i % 32] / 255) * 2 - 1) * 1e4) / 1e4) };
    }
    case "classify": {
      const text = String(args[0] ?? kwargs.text ?? "").toLowerCase();
      const label = Object.entries(f.labels ?? {}).find(([, words]) => (words as string[]).some((w) => text.includes(w)))?.[0] ?? "other";
      return { status: "GENERIC_STATUS_SUCCESS", value: { label } };
    }
    case "flaky":
      // The first attempt hits an internal failure, which the SDK retries on its own.
      return attempt === 0 ? { status: "GENERIC_STATUS_INTERNAL_FAILURE", exception: "worker preempted" } : { status: "GENERIC_STATUS_SUCCESS", value: f.value ?? { args, kwargs } };
    case "crash":
      return { status: "GENERIC_STATUS_FAILURE", exception: f.exception ?? "ValueError: invalid input" };
    case "timeout":
      return { status: "GENERIC_STATUS_TIMEOUT", exception: `Function exceeded its timeout of ${f.timeout_secs ?? 300}s` };
    default:
      return { status: "GENERIC_STATUS_SUCCESS", value: f.value ?? null };
  }
}

async function callOutput(sim: Sim, call: Obj, timeoutSecs: number) {
  // A call with a duration finishes when the simulated clock passes it; until then, poll briefly.
  if (sim.clock < call.ready_at) {
    await wait(Math.min(timeoutSecs * 1000, 200));
    if (sim.clock < call.ready_at) return { outputs: [] };
  }
  if (call.canceled) return { outputs: [{ result: { status: "GENERIC_STATUS_TERMINATED", exception: "Function call was cancelled" }, dataFormat: "DATA_FORMAT_CBOR" }] };
  const o = call.outcome as Outcome;
  const { encode } = await cbor();
  const result = o.status === "GENERIC_STATUS_SUCCESS" ? { status: o.status, data: b64(encode(o.value)) } : { status: o.status, exception: o.exception, traceback: o.status === "GENERIC_STATUS_FAILURE" ? `Traceback (most recent call last):\n  File "app.py", line 12, in ${call.function_name}\n${o.exception}` : "" };
  return { outputs: [{ result, dataFormat: "DATA_FORMAT_CBOR", idx: 0, inputId: call.input_id }] };
}

// ---------- sandbox commands ----------

type Run = { stdout: string; stderr: string; code: number };

/** Answers a command without running anything on the host. */
function runCommand(sim: Sim, sb: Obj, argv: string[]): Run {
  const line = argv.length >= 3 && /^(ba|z)?sh$/.test(argv[0].split("/").pop()!) && argv[1] === "-c" ? argv[2] : argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ");
  const scripted = rows(sim, "commands").find((c) => new RegExp(c.match).test(line));
  if (scripted) return { stdout: scripted.stdout ?? "", stderr: scripted.stderr ?? "", code: scripted.exit_code ?? 0 };
  const out: Run = { stdout: "", stderr: "", code: 0 };
  // shortcut: a tiny shell (&&, ;, > and >>, quotes); pipes, globs and variables are not interpreted.
  const parts = line.split(/\s*(&&|;)\s*/);
  for (let i = 0; i < parts.length; i += 2) {
    if (i > 0 && parts[i - 1] === "&&" && out.code !== 0) break;
    const redirect = /^(.*?)\s*(>>?)\s*(\S+)$/.exec(parts[i]);
    const words = ((redirect ? redirect[1] : parts[i]).match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ""));
    const r = builtin(sb, words);
    if (redirect) {
      const path = abs(sb, redirect[3]);
      sb.files[path] = (redirect[2] === ">>" ? (sb.files[path] ?? "") : "") + r.stdout;
      r.stdout = "";
    }
    out.stdout += r.stdout;
    out.stderr += r.stderr;
    out.code = r.code;
    if (words[0] === "exit") break;
  }
  return out;
}

const abs = (sb: Obj, p: string) => (p.startsWith("/") ? p : `${sb.workdir === "/" ? "" : sb.workdir}/${p}`);

function builtin(sb: Obj, w: string[]): Run {
  const [cmd, ...args] = w;
  const done = (stdout = "", code = 0, stderr = ""): Run => ({ stdout, stderr, code });
  switch (cmd) {
    case undefined:
    case "true":
    case "sleep":
      return done();
    case "echo":
      return args[0] === "-n" ? done(args.slice(1).join(" ")) : done(`${args.join(" ")}\n`);
    case "false":
      return done("", 1);
    case "exit":
      return done("", Number(args[0] ?? 0));
    case "pwd":
      return done(`${sb.workdir}\n`);
    case "env":
      return done(Object.entries(sb.env as Obj).map(([k, v]) => `${k}=${v}\n`).join(""));
    case "cat": {
      const missing = args.find((a) => sb.files[abs(sb, a)] === undefined);
      if (missing) return done("", 1, `cat: ${missing}: No such file or directory\n`);
      return done(args.map((a) => sb.files[abs(sb, a)]).join(""));
    }
    case "ls": {
      const dir = abs(sb, args[0] ?? ".").replace(/\/\.?$/, "");
      const names = Object.keys(sb.files).filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1).split("/")[0]);
      return done([...new Set(names)].sort().map((n) => `${n}\n`).join(""));
    }
    default:
      return done("", 127, `sh: 1: ${cmd}: not found\n`);
  }
}

function sandboxResult(sb: Obj) {
  if (sb.status === "running") return undefined;
  if (sb.status === "timeout") return { status: "GENERIC_STATUS_TIMEOUT", exitcode: 124 };
  if (sb.status === "terminated") return { status: "GENERIC_STATUS_TERMINATED", exitcode: 137 };
  return { status: sb.exitcode === 0 ? "GENERIC_STATUS_SUCCESS" : "GENERIC_STATUS_FAILURE", exitcode: sb.exitcode };
}

// ---------- handlers (proto-JSON in, proto-JSON out) ----------

type H = (sim: Sim, b: Obj, req: Req) => Res | Promise<Res>;
const queueOf = (sim: Sim, id: string) => sim.get("queues", id);
const execOf = (sim: Sim, id: string) => sim.get("execs", id);

const handlers: Record<string, H> = {
  AuthTokenGet: () => ok({ token: jwt({ sub: "understudy", exp: Math.floor(Date.now() / 1000) + 3600 }) }),
  EnvironmentGetOrCreate: () => ok({ environmentId: "en-understudy", metadata: { name: "main" } }),

  AppGetOrCreate: (sim, b) => {
    const found = byName(sim, "apps", b.appName);
    if (found) return ok({ appId: found.id });
    if (!createIfMissing(b.objectCreationType)) return err(404, `App '${b.appName}' not found in environment 'main'`);
    return ok({ appId: sim.put("apps", { id: hashId(sim, "ap"), name: b.appName, created: sim.clock }).id });
  },

  ImageGetOrCreate: (sim, b) => {
    const commands: string[] = b.image?.dockerfileCommands ?? [];
    const from = commands.find((c) => c.startsWith("FROM "))?.slice(5).trim() ?? "";
    const id = `im-${createHash("sha1").update(commands.join("\n")).digest("hex").slice(0, 22)}`;
    // shortcut: no registry is consulted; a tag of `nonexistent` fails the way a missing image would.
    const failed = /:nonexistent$/.test(from);
    if (!sim.get("images", id)) sim.put("images", { id, from, commands, failed });
    return ok({ imageId: id, result: failed ? { status: "GENERIC_STATUS_FAILURE", exception: `pull access denied for ${from}, repository does not exist` } : { status: "GENERIC_STATUS_SUCCESS" } });
  },

  FunctionGet: (sim, b) => {
    const f = sim.get("functions", `${b.appName}/${b.objectTag}`);
    if (!f) return err(404, `Function '${b.objectTag}' not found in app '${b.appName}'. Deploy it, or seed it into the functions table.`);
    return ok({ functionId: f.function_id, handleMetadata: { functionName: f.name, supportedInputFormats: ["DATA_FORMAT_CBOR"], supportedOutputFormats: ["DATA_FORMAT_CBOR"], appId: f.app_id } });
  },

  FunctionMap: async (sim, b) => {
    const f = rows(sim, "functions").find((x) => x.function_id === b.functionId);
    if (!f) return err(404, `Function ${b.functionId} not found`);
    const item = b.pipelinedInputs?.[0];
    if (!item?.input) return err(400, "pipelined_inputs must hold one input");
    if (item.input.dataFormat !== "DATA_FORMAT_CBOR") return err(400, "Only CBOR inputs are supported");
    const { decode } = await cbor();
    const [args, kwargs] = decode(unb64(item.input.args)) as [Json[], Obj];
    const id = hashId(sim, "fc");
    const outcome = runFunction(f, args, kwargs, 0);
    sim.put("calls", { id, function: f.id, function_name: f.name, args, kwargs, attempt: 0, outcome, input_id: hashId(sim, "in"), ready_at: sim.clock + (f.duration_ms ?? 0), invocation: b.functionCallInvocationType, created: sim.clock });
    sim.emit("function.call", { function: f.id, call: id, args, kwargs, status: outcome.status }, []);
    return ok({ functionCallId: id, functionCallJwt: `fcj.${id}`, pipelinedInputs: [{ idx: 0, inputJwt: `inj.${id}.0` }] });
  },

  FunctionGetOutputs: async (sim, b) => {
    const call = sim.get("calls", b.functionCallId);
    return call ? ok(await callOutput(sim, call, Number(b.timeout ?? 0))) : err(404, `Function call ${b.functionCallId} not found`);
  },

  FunctionRetryInputs: (sim, b) => {
    const call = sim.get("calls", String(b.functionCallJwt ?? "").replace(/^fcj\./, ""));
    if (!call) return err(404, "Function call not found");
    call.attempt += 1;
    call.outcome = runFunction(sim.get("functions", call.function), call.args, call.kwargs, call.attempt);
    sim.emit("function.retry", { call: call.id, attempt: call.attempt, status: call.outcome.status }, []);
    return ok({ inputJwts: [`inj.${call.id}.${call.attempt}`] });
  },

  FunctionCallCancel: (sim, b) => {
    const call = sim.get("calls", b.functionCallId);
    if (!call) return err(404, `Function call ${b.functionCallId} not found`);
    Object.assign(call, { canceled: true, ready_at: sim.clock });
    return ok({});
  },

  QueueGetOrCreate: (sim, b) => {
    const name = b.deploymentName;
    const found = name ? byName(sim, "queues", name) : undefined;
    if (found) return ok({ queueId: found.id });
    if (name && !createIfMissing(b.objectCreationType)) return err(404, `Queue '${name}' not found in environment 'main'`);
    return ok({ queueId: sim.put("queues", { id: hashId(sim, "qu"), name: name ?? null, partitions: {} }).id });
  },

  QueuePut: (sim, b) => {
    const q = queueOf(sim, b.queueId);
    if (!q) return err(404, `Queue ${b.queueId} not found`);
    const list: string[] = (q.partitions[String(b.partitionKey ?? "")] ??= []);
    const values: string[] = b.values ?? [];
    if (list.length + values.length > QUEUE_PARTITION_MAX) return err(429, `Queue partition is full: it holds at most ${QUEUE_PARTITION_MAX} items.`);
    list.push(...values);
    sim.emit("queue.put", { queue: q.name ?? q.id, count: values.length }, []);
    return ok({});
  },

  QueueGet: async (sim, b) => {
    const q = queueOf(sim, b.queueId);
    if (!q) return err(404, `Queue ${b.queueId} not found`);
    const key = String(b.partitionKey ?? "");
    // Blocks in wall time, as Modal's does, until an item arrives or the timeout passes.
    const deadline = Date.now() + Math.min(Number(b.timeout ?? 0), 60) * 1000;
    while (!(q.partitions[key] ?? []).length && Date.now() < deadline) await wait(25);
    return ok({ values: (q.partitions[key] ?? []).splice(0, Math.max(1, Number(b.nValues ?? 1))) });
  },

  QueueLen: (sim, b) => {
    const q = queueOf(sim, b.queueId);
    if (!q) return err(404, `Queue ${b.queueId} not found`);
    const parts = q.partitions as Record<string, string[]>;
    return ok({ len: b.total ? Object.values(parts).reduce((s, l) => s + l.length, 0) : (parts[String(b.partitionKey ?? "")] ?? []).length });
  },

  QueueClear: (sim, b) => {
    const q = queueOf(sim, b.queueId);
    if (!q) return err(404, `Queue ${b.queueId} not found`);
    if (b.allPartitions) q.partitions = {};
    else delete q.partitions[String(b.partitionKey ?? "")];
    return ok({});
  },

  QueueDelete: (sim, b) => {
    if (!queueOf(sim, b.queueId)) return err(404, `Queue ${b.queueId} not found`);
    delete sim.table("queues")[b.queueId];
    return ok({});
  },

  SecretGetOrCreate: (sim, b) => {
    if (!b.deploymentName) return ok({ secretId: sim.put("secrets", { id: hashId(sim, "st"), name: null, env: b.envDict ?? {} }).id });
    const s = byName(sim, "secrets", b.deploymentName);
    if (!s) return err(404, `Secret '${b.deploymentName}' not found in environment 'main'`);
    const missing = (b.requiredKeys ?? []).filter((k: string) => !(k in s.env));
    if (missing.length) return err(412, `Secret '${b.deploymentName}' is missing required keys: ${missing.join(", ")}`);
    return ok({ secretId: s.id });
  },

  SandboxCreateV2: (sim, b) => {
    const app = sim.get("apps", b.appId);
    if (!app) return err(404, `App ${b.appId} not found`);
    const d = b.definition ?? {};
    const image = sim.get("images", d.imageId);
    if (!image || image.failed) return err(404, `Image ${d.imageId} not found or failed to build`);
    const env: Obj = {};
    for (const id of d.secretIds ?? []) Object.assign(env, sim.get("secrets", id)?.env ?? {});
    const sb = sim.put("sandboxes", { id: hashId(sim, "sb"), task: hashId(sim, "ta"), app: app.id, image: image.id, timeout_secs: d.timeoutSecs || 300, workdir: d.workdir || "/", env, files: {}, tags: Object.fromEntries((b.tags ?? []).map((t: Obj) => [t.tagName, t.tagValue])), status: "running", exitcode: null, created: sim.clock });
    // A sandbox started with a command runs it to completion at once.
    if ((d.entrypointArgs ?? []).length) {
      const r = runCommand(sim, sb, d.entrypointArgs);
      Object.assign(sb, { status: "finished", exitcode: r.code });
    }
    sim.emit("sandbox.created", { sandbox: sb.id, image: image.from }, []);
    return ok({ sandboxId: sb.id });
  },

  SandboxGetTaskIdV2: (sim, b) => {
    const sb = sim.get("sandboxes", b.sandboxId);
    if (!sb) return err(404, `Sandbox ${b.sandboxId} not found`);
    return ok({ taskId: sb.task, ...(sb.status === "running" ? {} : { taskResult: sandboxResult(sb) }) });
  },

  SandboxGetCommandRouterAccess: (sim, b, req) => {
    if (!sim.get("sandboxes", b.sandboxId)) return err(404, `Sandbox ${b.sandboxId} not found`);
    // The SDK insists on https but connects without TLS to a localhost router, which this is.
    return ok({ url: `https://${String(req.headers[":authority"] ?? `127.0.0.1:${sim.port}`)}`, jwt: jwt({ sandbox: b.sandboxId, exp: Math.floor(Date.now() / 1000) + 3600 }) });
  },

  SandboxWaitV2: async (sim, b) => {
    const sb = sim.get("sandboxes", b.sandboxId);
    if (!sb) return err(404, `Sandbox ${b.sandboxId} not found`);
    if (sb.status === "running" && Number(b.timeout) > 0) await wait(Math.min(Number(b.timeout) * 1000, 200));
    const result = sandboxResult(sb);
    return ok(result ? { result } : {});
  },

  SandboxTerminateV2: (sim, b) => {
    const sb = sim.get("sandboxes", b.sandboxId);
    if (!sb) return err(404, `Sandbox ${b.sandboxId} not found`);
    if (sb.status === "running") {
      sb.status = "terminated";
      sim.emit("sandbox.terminated", { sandbox: sb.id }, []);
    }
    return ok({});
  },

  SandboxListV2: (sim, b) => {
    const wanted = Object.fromEntries((b.tags ?? []).map((t: Obj) => [t.tagName, t.tagValue]));
    const list = rows(sim, "sandboxes")
      .filter((s) => (!b.appId || s.app === b.appId) && (b.includeFinished || s.status === "running") && Object.entries(wanted).every(([k, v]) => s.tags[k] === v) && (!b.beforeTimestamp || s.created / 1000 < Number(b.beforeTimestamp)))
      .sort((x, y) => y.created - x.created || (x.id < y.id ? 1 : -1));
    return ok({ sandboxes: list.map((s) => ({ id: s.id, appId: s.app, createdAt: s.created / 1000, taskInfo: { id: s.task, result: sandboxResult(s) }, tags: Object.entries(s.tags).map(([tagName, tagValue]) => ({ tagName, tagValue })) })) });
  },

  // --- task command router ---

  TaskExecStart: (sim, b) => {
    const sb = rows(sim, "sandboxes").find((s) => s.task === b.taskId);
    if (!sb) return err(404, `Task ${b.taskId} not found`);
    if (sb.status !== "running") return err(412, `Sandbox ${sb.id} is no longer running (${sb.status}).`);
    const argv: string[] = b.commandArgs ?? [];
    if (!argv.length) return err(400, "command_args must not be empty");
    // Same files object, so redirects persist; workdir and env apply to this command only.
    const r = runCommand(sim, { ...sb, workdir: b.workdir || sb.workdir, env: { ...sb.env, ...(b.env ?? {}) } }, argv);
    sim.put("execs", { id: b.execId, sandbox: sb.id, argv, stdout: r.stdout, stderr: r.stderr, code: r.code, created: sim.clock });
    sim.emit("sandbox.exec", { sandbox: sb.id, argv, exit_code: r.code }, []);
    return ok({});
  },

  TaskExecStdioRead: (sim, b) => {
    const e = execOf(sim, b.execId);
    if (!e) return err(404, `Exec ${b.execId} not found`);
    // TASK_EXEC_STDIO_FILE_DESCRIPTOR_STDOUT is the zero value, so only stderr shows up in the JSON.
    const rest = Buffer.from(/STDERR$/.test(String(b.fileDescriptor ?? "")) ? e.stderr : e.stdout).subarray(Number(b.offset ?? 0));
    return ok({ stream: rest.length ? [{ data: b64(rest) }] : [] });
  },

  TaskExecWait: (sim, b) => {
    const e = execOf(sim, b.execId);
    return e ? ok({ code: e.code }) : err(404, `Exec ${b.execId} not found`);
  },

  TaskExecPoll: (sim, b) => {
    const e = execOf(sim, b.execId);
    return e ? ok({ code: e.code }) : err(404, `Exec ${b.execId} not found`);
  },
};

handlers.TaskGetCommandRouterAccess = (sim, b, req) => {
  const sb = rows(sim, "sandboxes").find((s) => s.task === b.taskId);
  return sb ? handlers.SandboxGetCommandRouterAccess(sim, { sandboxId: sb.id }, req) : err(404, `Task ${b.taskId} not found`);
};

// Older paths in the SDK still call the v1 names; they take the same fields.
for (const name of ["SandboxGetTaskId", "SandboxWait", "SandboxTerminate", "SandboxList"]) handlers[name] ??= handlers[`${name}V2`];

// ---------- vendor ----------

/** Modal's token format: ak- ids and as- secrets. The task router authenticates with its own JWT. */
function authOk(req: Req) {
  if (req.path.startsWith(`/${ROUTER}/`)) return true;
  return /^ak-\w+/.test(String(req.headers["x-modal-token-id"] ?? "")) && /^as-\w+/.test(String(req.headers["x-modal-token-secret"] ?? ""));
}

function seed(sim: Sim) {
  const app = sim.put("apps", { id: hashId(sim, "ap"), name: "harbor-ml", created: sim.clock });
  const fn = (name: string, extra: Obj) => sim.put("functions", { id: `harbor-ml/${name}`, function_id: hashId(sim, "fu"), app_id: app.id, name, ...extra });
  fn("embed", { kind: "embed", dims: 8 });
  fn("classify_ticket", { kind: "classify", labels: { refund: ["refund", "charge", "money back"], bug: ["error", "crash", "broken"], account: ["password", "login"] } });
  fn("summarize", { kind: "value", value: "Customer wants a refund for a double charge.", duration_ms: 30_000 });
  fn("flaky_ocr", { kind: "flaky", value: { text: "INVOICE 1042 TOTAL $36.00" } });
  fn("validate_csv", { kind: "crash", exception: "ValueError: row 3 has 4 columns, expected 5" });
  fn("train", { kind: "timeout", timeout_secs: 3600 });
  sim.put("secrets", { id: hashId(sim, "st"), name: "openai-key", env: { OPENAI_API_KEY: "sk-test-understudy-not-a-real-key" } });
  sim.put("queues", { id: hashId(sim, "qu"), name: "jobs", partitions: {} });
  sim.put("commands", { id: "python-version", match: "^python3? --version$", stdout: "Python 3.13.1\n", exit_code: 0 });
  sim.put("commands", { id: "pip-install", match: "^pip install ", stdout: "Successfully installed requests-2.32.3\n", exit_code: 0 });
  sim.put("commands", { id: "pytest", match: "^(python -m )?pytest", stdout: "collected 3 items\n\ntests/test_refund.py ..F\n\nFAILED tests/test_refund.py::test_partial_refund - assert 1800 == 1700\n1 failed, 2 passed in 0.12s\n", exit_code: 1 });
}

export const modal: Vendor = {
  name: "modal",
  title: "Modal",
  defaultPort: 4032,
  connect: (url) => `MODAL_SERVER_URL=${url} MODAL_TOKEN_ID=ak-anything MODAL_TOKEN_SECRET=as-anything, then new ModalClient()`,
  parseBody(raw) {
    return raw ? JSON.parse(raw) : {};
  },
  async handle(req, sim) {
    if (!authOk(req)) return err(401, "Invalid token: Modal token ids start with ak- and secrets with as-.");
    const name = req.path.split("/").pop() ?? "";
    const h = handlers[name];
    return h ? h(sim, (req.body ?? {}) as Obj, req) : err(501, `understudy doesn't simulate Modal's ${name} yet.`);
  },
  h2(sim, stream, headers) {
    serve(sim, stream, headers).catch((e) => trailersOnly(stream, 13, `understudy internal error: ${(e as Error).message}`));
  },
  onAdvance(sim) {
    for (const sb of rows(sim, "sandboxes")) {
      if (sb.status === "running" && sim.clock >= sb.created + sb.timeout_secs * 1000) {
        sb.status = "timeout";
        sim.emit("sandbox.timeout", { sandbox: sb.id }, []);
      }
    }
  },
  pageParam: { name: "limit", default: 100 },
  rateLimit: { requests: 200, perMs: 1000, status: 429, note: "a nominal 200 calls a second; Modal doesn't publish its control-plane limits" },
  rejected(status) {
    return err(status, status === 401 ? "Token has been revoked." : status === 429 ? "Too many requests." : status === 503 ? "Modal is temporarily unavailable." : `Modal error (HTTP ${status}).`);
  },
  scenarios: {
    empty: { description: "No apps, functions, queues or secrets.", load() {} },
    workspace: {
      description: "A harbor-ml app with six deployed Functions (embed, classify_ticket, a 30-second summarize, a flaky_ocr that fails once, validate_csv that raises, train that times out), a jobs Queue, an openai-key Secret, and scripted sandbox commands (python --version, pip install, a failing pytest run).",
      load: seed,
    },
  },
};
