// Hands lines to the speech model's thread (kokoro-worker.ts), starting it on first use.
import { Worker } from "node:worker_threads";
import type { LineRenderer } from "../core/render.ts";
import type { RenderedLine } from "../core/types.ts";
import type { Reply, Request } from "./kokoro-worker.ts";

export function kokoroRenderer(dataDir: string): LineRenderer {
  let worker: Worker | null = null;
  let nextId = 1;
  const waiting = new Map<number, { resolve: (line: RenderedLine) => void; reject: (error: Error) => void }>();

  const start = () => {
    const started = new Worker(new URL("./kokoro-worker.ts", import.meta.url), { workerData: { dataDir } });
    started.on("message", (reply: Reply) => {
      const caller = waiting.get(reply.id);
      waiting.delete(reply.id);
      // An idle model must not keep a finished script running.
      if (!waiting.size) started.unref();
      if ("line" in reply) caller?.resolve(reply.line);
      else caller?.reject(new Error(reply.error));
    });
    // If the thread dies, its lines fail and the next one starts a new thread.
    const died = (error: Error) => {
      if (worker === started) worker = null;
      for (const caller of waiting.values()) caller.reject(error);
      waiting.clear();
    };
    started.on("error", died);
    started.on("exit", (code) => died(new Error(`the speech model's thread stopped (code ${code})`)));
    return started;
  };

  return {
    render(text, voice, speed) {
      worker ??= start();
      const request: Request = { id: nextId++, text, voice, speed };
      return new Promise((resolve, reject) => {
        waiting.set(request.id, { resolve, reject });
        worker!.ref();
        worker!.postMessage(request);
      });
    },
  };
}
