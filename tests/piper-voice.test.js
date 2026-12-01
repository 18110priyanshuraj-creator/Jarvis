import test from "node:test";
import assert from "node:assert/strict";
import { getJohnVoiceStatus, normalizeJohnSpeechText } from "../services/piper-voice.js";

test("John voice is identified as an English male Piper voice", () => {
  assert.deepEqual(getJohnVoiceStatus(), {
    id: "piper-en-us-john-medium",
    name: "John",
    language: "en-US",
    gender: "male",
    engine: "Piper neural TTS",
    loaded: false
  });
});

test("John speech text is normalized and bounded", () => {
  assert.equal(normalizeJohnSpeechText("  Hello\n  JARVIS!  "), "Hello JARVIS!");
  assert.equal(normalizeJohnSpeechText(""), "");
  assert.equal(normalizeJohnSpeechText(null), "");
  assert.equal(normalizeJohnSpeechText("a".repeat(1300)).length, 1200);
});
