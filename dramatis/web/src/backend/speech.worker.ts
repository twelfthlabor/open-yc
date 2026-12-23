// Runs the speech model off the main thread, using the graphics card when the browser allows it.
import { env } from "@huggingface/transformers";
import { KokoroTTS } from "kokoro-js";
import { renderLine, type SpeechModel } from "../../../src/core/render.ts";

const MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";
if (env.backends.onnx) env.backends.onnx.logLevel = "error";

let model: Promise<SpeechModel> | null = null;

type Inbound = { id: number; text: string; voice: string; speed: number };
export type Outbound =
  | { type: "progress"; percent: number; megabytes: number }
  | { type: "ready"; device: string }
  | { type: "done"; id: number; mp3: Uint8Array; durationMs: number; words: { text: string; startMs: number; endMs: number }[] }
  | { type: "error"; id: number; message: string };

const post = (message: Outbound, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(message, transfer);

async function hasWebGpu(): Promise<boolean> {
  const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  if (!gpu) return false;
  try {
    return Boolean(await gpu.requestAdapter());
  } catch {
    return false;
  }
}

function load(): Promise<SpeechModel> {
  model ??= (async () => {
    const files = new Map<string, { loaded: number; total: number }>();
    const onProgress = (p: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (p.status !== "progress" || !p.file || !p.total) return;
      files.set(p.file, { loaded: p.loaded ?? 0, total: p.total });
      let loaded = 0;
      let total = 0;
      for (const f of files.values()) {
        loaded += f.loaded;
        total += f.total;
      }
      post({ type: "progress", percent: Math.min(99, Math.round((loaded / total) * 100)), megabytes: Math.round(total / 1e6) });
    };
    const webgpu = await hasWebGpu();
    const device = webgpu ? "webgpu" : "wasm";
    const tts = await KokoroTTS.from_pretrained(MODEL, { dtype: webgpu ? "fp32" : "q8", device, progress_callback: onProgress as never });
    post({ type: "ready", device });
    return {
      generate: async (text: string, { voice, speed }: { voice: string; speed: number }) => {
        const out = await tts.generate(text, { voice: voice as never, speed });
        return { audio: out.audio as Float32Array, sampling_rate: out.sampling_rate };
      },
    };
  })().catch((error) => {
    model = null;
    throw error;
  });
  return model;
}

self.onmessage = async (event: MessageEvent<Inbound>) => {
  const { id, text, voice, speed } = event.data;
  try {
    const out = await renderLine(await load(), text, voice, speed);
    post({ type: "done", id, mp3: out.mp3, durationMs: out.durationMs, words: out.words }, [out.mp3.buffer as ArrayBuffer]);
  } catch (error) {
    post({ type: "error", id, message: error instanceof Error ? error.message : String(error) });
  }
};
