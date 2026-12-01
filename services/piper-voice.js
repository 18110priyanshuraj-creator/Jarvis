import fs from "node:fs/promises";

const JOHN_MODEL_URL = "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/john/medium/en_US-john-medium.onnx";
const MAX_SPEECH_CHARS = 1200;
let enginePromise = null;

export function normalizeJohnSpeechText(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_SPEECH_CHARS);
}

async function loadEngine(modelsDir) {
  await fs.mkdir(modelsDir, { recursive: true });
  const { PiperNativeTTS } = await import("pipertts");
  return PiperNativeTTS.load({ modelUrl: JOHN_MODEL_URL, modelsDir, numThreads: 1, cacheOptimizedModel: false });
}

export async function synthesizeJohnSpeech(value, modelsDir) {
  const text = normalizeJohnSpeechText(value);
  if (!text) {
    const error = new Error("Speech text is empty.");
    error.statusCode = 400;
    throw error;
  }
  if (!enginePromise) {
    enginePromise = loadEngine(modelsDir).catch((error) => {
      enginePromise = null;
      throw error;
    });
  }
  const engine = await enginePromise;
  const result = await engine.synthesize(text, { outputFormat: "wav", lengthScale: 1.12, sentenceSilence: 0.22 });
  if (!result?.audio || !Buffer.isBuffer(result.audio)) throw new Error("Piper did not return a valid WAV audio buffer.");
  return result.audio;
}

export function getJohnVoiceStatus() {
  return { id: "piper-en-us-john-medium", name: "John", language: "en-US", gender: "male", engine: "Piper neural TTS", loaded: Boolean(enginePromise) };
}
