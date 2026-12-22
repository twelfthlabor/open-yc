// The speech model on the server. It downloads once (about 90 MB) from Hugging Face and is then cached.
import { join } from "node:path";
import { renderLine, type LineRenderer, type SpeechModel } from "../core/render.ts";

export const KOKORO_MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";

export function kokoroRenderer(dataDir: string): LineRenderer {
  let model: Promise<SpeechModel> | null = null;
  const load = () => {
    model ??= (async () => {
      const { env } = await import("@huggingface/transformers");
      // Always use the published model, never a stray local folder of the same name.
      env.allowLocalModels = false;
      env.cacheDir = join(dataDir, "models");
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
  };
  return {
    async render(text, voice, speed) {
      return renderLine(await load(), text, voice, speed);
    },
  };
}
