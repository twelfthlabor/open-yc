// The speech model, on its own thread: recording a line keeps a thread busy for seconds, and on the
// main one the whole server would stop answering. It downloads once (about 90 MB) and is then cached.
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { renderLine, type SpeechModel } from "../core/render.ts";
import type { RenderedLine } from "../core/types.ts";

const KOKORO_MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";

export type Request = { id: number; text: string; voice: string; speed: number };
export type Reply = { id: number; line: RenderedLine } | { id: number; error: string };

let model: Promise<SpeechModel> | null = null;

function load(): Promise<SpeechModel> {
  model ??= (async () => {
    const { env } = await import("@huggingface/transformers");
    // Always use the published model, never a stray local folder of the same name.
    env.allowLocalModels = false;
    env.cacheDir = join((workerData as { dataDir: string }).dataDir, "models");
    const { KokoroTTS } = await import("kokoro-js");
    const started = Date.now();
    const tts = await KokoroTTS.from_pretrained(KOKORO_MODEL, { dtype: "q8", device: "cpu" });
    console.log(`speech model ready in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return {
      generate: async (text, { voice, speed }) => {
        const out = await tts.generate(text, { voice: voice as never, speed });
        return { audio: out.audio as Float32Array, sampling_rate: out.sampling_rate };
      },
    } satisfies SpeechModel;
  })().catch((error) => {
    model = null;
    throw error;
  });
  return model;
}

parentPort!.on("message", async ({ id, text, voice, speed }: Request) => {
  let reply: Reply;
  try {
    reply = { id, line: await renderLine(await load(), text, voice, speed) };
  } catch (error) {
    reply = { id, error: error instanceof Error ? error.message : String(error) };
  }
  parentPort!.postMessage(reply);
});
