import { test } from "node:test";
import assert from "node:assert/strict";
import { createChatCompletion, getAIProviderStatus } from "../services/ai-provider.js";

const KEYS = [
  "NODE_ENV", "JARVIS_AI_PRIMARY_PROVIDER", "JARVIS_AI_ENABLED",
  "JARVIS_AI_CHAT_ENABLED", "JARVIS_AI_PLANNER_ENABLED",
  "JARVIS_AI_REQUEST_TIMEOUT_MS", "JARVIS_AI_RETRY_ATTEMPTS",
  "JARVIS_AI_BASE_URL", "JARVIS_AI_MODEL", "JARVIS_AI_API_KEY",
  "JARVIS_QWEN_BASE_URL", "JARVIS_QWEN_MODEL", "JARVIS_QWEN_API_KEY",
  "JARVIS_GEMINI_BASE_URL", "JARVIS_GEMINI_MODEL",
  "JARVIS_GEMINI_API_KEY", "GEMINI_API_KEY"
];
for (let i = 1; i <= 7; i++) KEYS.push(`JARVIS_GEMINI_API_KEY_${i}`, `GEMINI_API_KEY_${i}`);

async function withEnv(values, callback) {
  const previous = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
  try {
    for (const key of KEYS) delete process.env[key];
    Object.assign(process.env, values);
    return await callback();
  } finally {
    for (const key of KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

const base = {
  NODE_ENV: "production",
  JARVIS_AI_PRIMARY_PROVIDER: "qwen",
  JARVIS_AI_ENABLED: "true",
  JARVIS_AI_CHAT_ENABLED: "true",
  JARVIS_AI_PLANNER_ENABLED: "true",
  JARVIS_AI_RETRY_ATTEMPTS: "1",
  JARVIS_AI_REQUEST_TIMEOUT_MS: "5000",
  JARVIS_QWEN_BASE_URL: "https://qwen.example/v1",
  JARVIS_QWEN_MODEL: "jarvis-qwen-1.5b-lora",
  JARVIS_QWEN_API_KEY: "qwen-secret",
  JARVIS_GEMINI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
  JARVIS_GEMINI_MODEL: "gemini-3.8-flash",
  JARVIS_GEMINI_API_KEY_1: "gemini-secret"
};

function ok(content, model = "test-model") {
  return {
    ok: true,
    status: 200,
    json: async () => ({ model, choices: [{ message: { content } }] })
  };
}

test("Qwen is reported as primary and Gemini as configured fallback without exposing secrets", async () => {
  await withEnv(base, async () => {
    const status = getAIProviderStatus();
    assert.equal(status.provider, "jarvis-qwen");
    assert.equal(status.primaryProvider, "qwen");
    assert.equal(status.fallbackProvider, "google-gemini");
    assert.equal(status.fallbackConfigured, true);
    assert.equal(status.conversationEnabled, true);
    assert.equal(JSON.stringify(status).includes("qwen-secret"), false);
    assert.equal(JSON.stringify(status).includes("gemini-secret"), false);
  });
});

test("Qwen requests are clamped to the inference server output-token limit", async () => {
  await withEnv(base, async () => {
    let body;
    await createChatCompletion([{ role: "user", content: "Write a detailed answer." }], { maxTokens: 1200 }, async (_url, options) => {
      body = JSON.parse(options.body);
      return ok("Bounded output.");
    });
    assert.equal(body.max_tokens, 384);
  });
});

test("Qwen success is used without calling Gemini", async () => {
  await withEnv(base, async () => {
    const calls = [];
    const result = await createChatCompletion([{ role: "user", content: "Hello" }], {}, async (url, options) => {
      calls.push({ url, authorization: options.headers.Authorization });
      return ok("Qwen primary response.");
    });
    assert.equal(result.content, "Qwen primary response.");
    assert.equal(result.provider, "jarvis-self-hosted");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://qwen.example/v1/chat/completions");
    assert.equal(calls[0].authorization, "Bearer qwen-secret");
  });
});

test("tool-calling requests route through Gemini while the Colab Qwen endpoint is text-only", async () => {
  await withEnv(base, async () => {
    const calls = [];
    const tools = [{
      type: "function",
      function: {
        name: "search_knowledge",
        description: "Search saved knowledge.",
        parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }
      }
    }];
    const result = await createChatCompletion([{ role: "user", content: "Search my knowledge library." }], { tools }, async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: {
          content: "",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "search_knowledge", arguments: JSON.stringify({ query: "editing" }) } }]
        } }] })
      };
    });
    assert.equal(result.provider, "google-gemini");
    assert.equal(result.routedForCompatibility, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    assert.equal(calls[0].body.tools[0].function.name, "search_knowledge");
  });
});

test("structured JSON and image requests use Gemini until the Qwen endpoint supports those formats", async () => {
  await withEnv(base, async () => {
    const seen = [];
    await createChatCompletion([{ role: "user", content: "Return structured output." }], { responseFormat: { type: "json_object" } }, async (url, options) => {
      seen.push(url);
      return ok('{"ok":true}');
    });
    const image = "data:image/jpeg;base64," + "A".repeat(64);
    await createChatCompletion([{ role: "user", content: [
      { type: "text", text: "Describe this frame." },
      { type: "image_url", image_url: { url: image, detail: "low" } }
    ] }], {}, async (url) => {
      seen.push(url);
      return ok("A scene.");
    });
    assert.equal(seen.length, 2);
    assert.ok(seen.every(url => url.startsWith("https://generativelanguage.googleapis.com/")));
  });
});

test("Gemini automatically takes over when Qwen returns a temporary server error", async () => {
  await withEnv(base, async () => {
    const calls = [];
    const result = await createChatCompletion([{ role: "user", content: "Hello" }], {}, async (url, options) => {
      calls.push({ url, authorization: options.headers.Authorization });
      if (url.startsWith("https://qwen.example/")) return { ok: false, status: 503 };
      return ok("Gemini fallback response.");
    });
    assert.equal(result.content, "Gemini fallback response.");
    assert.equal(result.provider, "google-gemini");
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.primaryProvider, "jarvis-qwen");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    assert.equal(calls[1].authorization, "Bearer gemini-secret");
  });
});

test("Gemini automatically takes over when Qwen authentication is rejected", async () => {
  await withEnv(base, async () => {
    let calls = 0;
    const result = await createChatCompletion([{ role: "user", content: "Hello" }], {}, async (url) => {
      calls++;
      return url.startsWith("https://qwen.example/") ? { ok: false, status: 401 } : ok("Fallback after auth failure.");
    });
    assert.equal(result.content, "Fallback after auth failure.");
    assert.equal(result.fallbackUsed, true);
    assert.equal(calls, 2);
  });
});

test("invalid caller input is not hidden by provider failover", async () => {
  await withEnv(base, async () => {
    let calls = 0;
    await assert.rejects(
      createChatCompletion([{ role: "user", content: [{ type: "image_url", image_url: { url: "https://invalid.example/image.png" } }] }], {}, async () => {
        calls++;
        return ok("Should not be called.");
      }),
      /base64 JPEG/i
    );
    assert.equal(calls, 0);
  });
});

test("Gemini remains usable if Qwen endpoint has not yet been configured", async () => {
  const { JARVIS_QWEN_BASE_URL, JARVIS_QWEN_API_KEY, ...withoutQwen } = base;
  await withEnv({ ...withoutQwen, JARVIS_QWEN_BASE_URL: "", JARVIS_QWEN_API_KEY: "" }, async () => {
    const result = await createChatCompletion([{ role: "user", content: "Hello" }], {}, async (url) => {
      assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
      return ok("Gemini remains available.");
    });
    assert.equal(result.content, "Gemini remains available.");
    assert.equal(result.provider, "google-gemini");
  });
});
