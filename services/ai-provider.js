const DEFAULT_TIMEOUT_MS = 25000;
const DEFAULT_RETRY_ATTEMPTS = 2;
const MODEL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/;
const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 12000;

function boundedInteger(value, fallback, min, max) {
  const raw = String(value ?? "").trim();
  if (!/^\d+$/.test(raw)) return fallback;
  return Math.min(max, Math.max(min, Number(raw)));
}

function isGeminiEndpoint(rawBaseUrl) {
  try {
    return new URL(rawBaseUrl).hostname.toLowerCase() === "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

function readGeminiApiKeys() {
  const numbered = [];
  for (let index = 1; index <= 7; index++) {
    const value = String(
      process.env[`JARVIS_GEMINI_API_KEY_${index}`] ||
      process.env[`GEMINI_API_KEY_${index}`] ||
      ""
    ).trim();
    if (value && !numbered.includes(value)) numbered.push(value);
  }
  if (numbered.length) return numbered;
  return [
    process.env.JARVIS_GEMINI_API_KEY,
    process.env.GEMINI_API_KEY,
    process.env.JARVIS_AI_API_KEY
  ].map(value => String(value || "").trim()).filter((value, index, all) =>
    value && all.indexOf(value) === index
  );
}

function readConfiguration(provider = "default") {
  const legacyBaseUrl = String(process.env.JARVIS_AI_BASE_URL || "").trim();
  const legacyIsGemini = isGeminiEndpoint(legacyBaseUrl);
  const selectedProvider = provider === "qwen" || provider === "gemini" ? provider : "default";
  const rawBaseUrl = selectedProvider === "qwen"
    ? String(process.env.JARVIS_QWEN_BASE_URL || "").trim()
    : selectedProvider === "gemini"
      ? String(process.env.JARVIS_GEMINI_BASE_URL || (legacyIsGemini ? legacyBaseUrl : "https://generativelanguage.googleapis.com/v1beta/openai")).trim()
      : legacyBaseUrl;
  const model = selectedProvider === "qwen"
    ? String(process.env.JARVIS_QWEN_MODEL || "jarvis-qwen-1.5b-lora").trim()
    : selectedProvider === "gemini"
      ? String(process.env.JARVIS_GEMINI_MODEL || (legacyIsGemini ? process.env.JARVIS_AI_MODEL : "") || "gemini-3.8-flash").trim()
      : String(process.env.JARVIS_AI_MODEL || "").trim();
  const runtime = selectedProvider === "qwen" || String(process.env.JARVIS_AI_RUNTIME || "external").trim().toLowerCase() === "self-hosted"
    ? "self-hosted" : "external";
  const nodeEnv = String(process.env.NODE_ENV || "development").trim();
  const geminiProvider = selectedProvider === "gemini" || (selectedProvider === "default" && isGeminiEndpoint(rawBaseUrl));
  let baseUrl = null;
  let baseUrlValid = false;
  let loopback = false;
  if (rawBaseUrl) {
    try {
      const parsed = new URL(rawBaseUrl);
      loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname.toLowerCase());
      const secureProtocol = parsed.protocol === "https:";
      const localDevelopmentHttp = parsed.protocol === "http:" && loopback && nodeEnv !== "production";
      const cleanUrl = !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
      if ((secureProtocol || localDevelopmentHttp) && cleanUrl) {
        parsed.pathname = parsed.pathname.replace(/\/+$/, "");
        baseUrl = parsed.toString().replace(/\/+$/, "");
        baseUrlValid = true;
      }
    } catch {
      // Invalid URLs are reported through safe readiness metadata only.
    }
  }
  const modelValid = MODEL_PATTERN.test(model);
  const apiKeys = selectedProvider === "qwen"
    ? [String(process.env.JARVIS_QWEN_API_KEY || "").trim()].filter(Boolean)
    : geminiProvider
      ? readGeminiApiKeys()
      : [String(process.env.JARVIS_AI_API_KEY || "").trim()].filter(Boolean);
  const keyRequirementMet = loopback && nodeEnv !== "production" ? true : apiKeys.length > 0;
  const configured = baseUrlValid && modelValid && keyRequirementMet;
  const enabled = process.env.JARVIS_AI_ENABLED === "true";
  const requestTimeoutMs = boundedInteger(process.env.JARVIS_AI_REQUEST_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 5000, 60000);
  const retryAttempts = boundedInteger(process.env.JARVIS_AI_RETRY_ATTEMPTS, DEFAULT_RETRY_ATTEMPTS, 1, 3);
  return {
    baseUrl, apiKeys, model, runtime, geminiProvider, modelValid, baseUrlValid, configured, enabled,
    requestTimeoutMs, retryAttempts,
    maxOutputTokens: selectedProvider === "qwen"
      ? boundedInteger(process.env.JARVIS_QWEN_MAX_OUTPUT_TOKENS, 384, 64, 2048)
      : null,
    conversationEnabled: configured && enabled && process.env.JARVIS_AI_CHAT_ENABLED === "true",
    plannerEnabled: configured && enabled && process.env.JARVIS_AI_PLANNER_ENABLED === "true"
  };
}

function selectedPrimaryProvider() {
  const value = String(process.env.JARVIS_AI_PRIMARY_PROVIDER || "legacy").trim().toLowerCase();
  return value === "qwen" ? "qwen" : value === "gemini" ? "gemini" : "default";
}

export function getAIProviderStatus() {
  const primaryName = selectedPrimaryProvider();
  const config = readConfiguration(primaryName);
  const fallback = primaryName === "qwen" ? readConfiguration("gemini") : null;
  const enabled = process.env.JARVIS_AI_ENABLED === "true";
  const chatEnabled = process.env.JARVIS_AI_CHAT_ENABLED === "true";
  const plannerEnabled = process.env.JARVIS_AI_PLANNER_ENABLED === "true";
  const primaryReady = config.configured && enabled;
  const fallbackReady = Boolean(fallback?.configured && enabled);
  return {
    provider: primaryName === "qwen" ? "jarvis-qwen" : config.geminiProvider ? "google-gemini" : (config.runtime === "self-hosted" ? "jarvis-self-hosted" : "openai-compatible"),
    primaryProvider: primaryName === "qwen" ? "qwen" : primaryName === "gemini" ? "gemini" : "configured",
    runtime: config.runtime,
    configured: primaryReady || fallbackReady,
    baseUrlConfigured: config.baseUrlValid,
    modelValid: config.modelValid,
    model: config.configured ? config.model : "not-configured",
    enabled,
    conversationEnabled: (primaryReady || fallbackReady) && chatEnabled,
    plannerEnabled: (primaryReady || fallbackReady) && plannerEnabled,
    fallbackProvider: fallbackReady ? "google-gemini" : "not-configured",
    fallbackConfigured: fallbackReady,
    keyCount: config.apiKeys.length,
    failoverEnabled: primaryName === "qwen" ? fallbackReady : config.apiKeys.length > 1,
    requestTimeoutMs: config.requestTimeoutMs,
    retryAttempts: config.retryAttempts
  };
}

const MAX_IMAGE_PARTS_PER_MESSAGE = 4;
const MAX_IMAGE_DATA_URL_LENGTH = 180_000;
const MAX_MULTIMODAL_MESSAGE_CHARS = 650_000;

function normalizeMessageContent(content) {
  if (typeof content === "string") return content.trim().slice(0, MAX_MESSAGE_CHARS);
  if (!Array.isArray(content) || content.length < 1 || content.length > MAX_IMAGE_PARTS_PER_MESSAGE + 1) return "";
  let totalChars = 0;
  let imageCount = 0;
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      const text = part.text.trim().slice(0, MAX_MESSAGE_CHARS);
      if (text) {
        totalChars += text.length;
        parts.push({ type: "text", text });
      }
      continue;
    }
    if (part.type === "image_url" && typeof part.image_url?.url === "string") {
      const url = part.image_url.url;
      const match = url.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/i);
      if (!match || url.length > MAX_IMAGE_DATA_URL_LENGTH) {
        throw new TypeError("AI image inputs must be small base64 JPEG, PNG or WebP data URLs.");
      }
      imageCount++;
      if (imageCount > MAX_IMAGE_PARTS_PER_MESSAGE) {
        throw new TypeError("An AI message may contain at most four image frames.");
      }
      totalChars += url.length;
      const detail = ["low", "auto"].includes(part.image_url.detail) ? part.image_url.detail : "low";
      parts.push({ type: "image_url", image_url: { url, detail } });
      continue;
    }
    throw new TypeError("AI message content contains an unsupported multimodal part.");
  }
  if (totalChars > MAX_MULTIMODAL_MESSAGE_CHARS) {
    throw new TypeError("AI multimodal message exceeds the safe image preview size.");
  }
  return parts.some(part => part.type === "image_url")
    ? parts
    : parts.filter(part => part.type === "text").map(part => part.text).join("\n").trim().slice(0, MAX_MESSAGE_CHARS);
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > MAX_MESSAGES) {
    throw new TypeError("AI messages must contain between one and twenty entries.");
  }
  const normalized = [];
  for (const item of messages) {
    if (!item || !["system", "user", "assistant", "tool"].includes(item.role)) continue;
    if (item.role === "tool") {
      const toolCallId = String(item.tool_call_id || "");
      const content = typeof item.content === "string" ? item.content.trim().slice(0, 8000) : "";
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(toolCallId) || !content) continue;
      normalized.push({ role: "tool", tool_call_id: toolCallId, content });
      continue;
    }
    const toolCalls = item.role === "assistant" ? normalizeMessageToolCalls(item.tool_calls) : [];
    const content = item.content === null && toolCalls.length ? null : normalizeMessageContent(item.content);
    if ((typeof content === "string" && content) || (Array.isArray(content) && content.length) || toolCalls.length) {
      normalized.push({ role: item.role, content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
    }
  }
  if (!normalized.length) throw new TypeError("AI messages cannot be empty.");
  return normalized;
}

function normalizeMessageToolCalls(value) {
  if (!Array.isArray(value)) return [];
  if (value.length > 8) throw new TypeError("An assistant message may contain at most eight tool calls.");
  return value.map((call) => {
    const id = String(call?.id || "");
    const name = String(call?.function?.name || "");
    const rawArguments = call?.function?.arguments;
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name)) {
      throw new TypeError("AI tool calls must include a valid call ID and function name.");
    }
    let parsed;
    try { parsed = typeof rawArguments === "string" ? JSON.parse(rawArguments) : rawArguments; }
    catch { throw new TypeError("AI tool call arguments must be valid JSON."); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || JSON.stringify(parsed).length > 4000) {
      throw new TypeError("AI tool call arguments must be a bounded JSON object.");
    }
    return { id, type: "function", function: { name, arguments: JSON.stringify(parsed) } };
  });
}

function normalizeTools(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 12) throw new TypeError("AI tools must be an array of at most twelve definitions.");
  return value.map((tool) => {
    const definition = tool?.function;
    const name = String(definition?.name || "");
    if (tool?.type !== "function" || !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name) ||
      typeof definition.description !== "string" || !definition.description.trim() ||
      !definition.parameters || typeof definition.parameters !== "object" || Array.isArray(definition.parameters) ||
      JSON.stringify(definition.parameters).length > 8000) {
      throw new TypeError("AI tool definitions must use bounded function schemas.");
    }
    return {
      type: "function",
      function: {
        name,
        description: definition.description.trim().slice(0, 500),
        parameters: definition.parameters
      }
    };
  });
}

function normalizeResponseToolCalls(value) {
  if (!Array.isArray(value) || !value.length) return [];
  return normalizeMessageToolCalls(value).map((call) => ({
    id: call.id,
    name: call.function.name,
    arguments: JSON.parse(call.function.arguments)
  }));
}

function extractMessageText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.filter(part => part && (part.type === "text" || typeof part.text === "string"))
    .map(part => String(part.text || "").trim()).filter(Boolean).join("\n").trim();
}

function providerError(message, code, status) {
  const error = new Error(message);
  error.code = code;
  if (Number.isInteger(status)) error.status = status;
  return error;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Calls a server-configured OpenAI-compatible chat-completions endpoint.
 * Gemini deployments may provide up to seven independent API keys. Credentials,
 * provider URL, model, headers and tool definitions are never caller-controlled.
 */
async function createChatCompletionWithConfig(messages, options = {}, fetchImpl = globalThis.fetch, config = readConfiguration()) {
  if (!config.configured || !config.enabled) {
    throw providerError("The independent AI provider is not configured or enabled on the server.", "AI_NOT_CONFIGURED");
  }
  if (typeof fetchImpl !== "function") {
    throw providerError("This server runtime does not provide HTTP fetch support.", "AI_FETCH_UNAVAILABLE");
  }
  const safeMessages = normalizeMessages(messages);
  const safeTools = normalizeTools(options.tools);
  const endpoint = config.baseUrl + "/chat/completions";
  const requestBody = {
    model: config.model,
    messages: safeMessages,
    temperature: Number.isFinite(options.temperature) ? Math.min(1, Math.max(0, options.temperature)) : 0.2,
    max_tokens: Number.isInteger(options.maxTokens)
      ? Math.min(config.maxOutputTokens || 4000, Math.max(64, options.maxTokens))
      : Math.min(config.maxOutputTokens || 1200, 1200),
    stream: false
  };
  if (options.responseFormat?.type === "json_object") requestBody.response_format = { type: "json_object" };
  if (safeTools.length) {
    requestBody.tools = safeTools;
    requestBody.tool_choice = "auto";
  }

  const keys = config.apiKeys.length ? config.apiKeys : [""];
  const rotateKeys = config.geminiProvider && keys.length > 1;
  const maxAttempts = rotateKeys ? keys.length : config.retryAttempts;
  let lastError;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const apiKey = rotateKeys ? keys[attempt] : (keys[0] || "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.requestTimeoutMs);
    let response;
    let networkFailure = false;
    try {
      const headers = { "Content-Type": "application/json", "Accept": "application/json" };
      if (apiKey) headers.Authorization = "Bearer " + apiKey;
      if (config.geminiProvider) headers["x-goog-api-client"] = "jarvis-personal-assistant/1.0.0";
      response = await fetchImpl(endpoint, {
        method: "POST", headers, body: JSON.stringify(requestBody),
        cache: "no-store", redirect: "error", signal: controller.signal
      });
    } catch (error) {
      networkFailure = true;
      lastError = error?.name === "AbortError"
        ? providerError("The AI provider request timed out.", "AI_PROVIDER_TIMEOUT")
        : providerError("The AI provider could not be reached.", "AI_PROVIDER_NETWORK_ERROR");
    } finally {
      clearTimeout(timer);
    }

    if (response) {
      if (!response.ok) {
        const statusAllowsRotation = rotateKeys && [401, 403].includes(response.status);
        const retryable = statusAllowsRotation || [408, 429, 500, 502, 503, 504].includes(response.status);
        lastError = providerError(
          retryable
            ? "The AI provider key is unavailable or the service is temporarily busy."
            : "The AI provider rejected the request. Check its server configuration.",
          retryable ? "AI_PROVIDER_TEMPORARY_ERROR" : "AI_PROVIDER_REQUEST_ERROR",
          response.status
        );
        if (!retryable) throw lastError;
      } else {
        let payload;
        try { payload = await response.json(); }
        catch { throw providerError("The AI provider returned an unreadable response.", "AI_PROVIDER_INVALID_RESPONSE"); }
        const providerMessage = payload?.choices?.[0]?.message;
        const content = extractMessageText(providerMessage?.content);
        let toolCalls;
        try { toolCalls = normalizeResponseToolCalls(providerMessage?.tool_calls); }
        catch { throw providerError("The AI provider returned invalid tool calls.", "AI_PROVIDER_INVALID_TOOL_CALL"); }
        if (!content && !toolCalls.length) throw providerError("The AI provider returned an empty or unsupported response.", "AI_PROVIDER_EMPTY_RESPONSE");
        return {
          content: content.slice(0, 12000),
          toolCalls,
          provider: config.geminiProvider
            ? "google-gemini"
            : (config.runtime === "self-hosted" ? "jarvis-self-hosted" : "openai-compatible"),
          model: config.model
        };
      }
    }

    if (attempt + 1 < maxAttempts && !rotateKeys) await sleep(200 * (attempt + 1));
    if (networkFailure && rotateKeys && attempt + 1 >= maxAttempts) break;
  }
  throw lastError || providerError("The AI provider request failed.", "AI_PROVIDER_ERROR");
}


function canFailOverToGemini(error) {
  if (["AI_PROVIDER_TIMEOUT", "AI_PROVIDER_NETWORK_ERROR", "AI_PROVIDER_TEMPORARY_ERROR",
    "AI_PROVIDER_ERROR", "AI_PROVIDER_EMPTY_RESPONSE", "AI_PROVIDER_INVALID_RESPONSE",
    "AI_PROVIDER_INVALID_TOOL_CALL"].includes(error?.code)) return true;
  return error?.code === "AI_PROVIDER_REQUEST_ERROR" && [401, 403, 408, 429, 500, 502, 503, 504].includes(error?.status);
}

/**
 * Qwen is the preferred JARVIS brain when JARVIS_AI_PRIMARY_PROVIDER=qwen.
 * Gemini is attempted only after an operational Qwen failure; malformed user
 * requests and invalid provider configuration are not silently masked.
 */
export async function createChatCompletion(messages, options = {}, fetchImpl = globalThis.fetch) {
  const primaryName = selectedPrimaryProvider();
  if (primaryName !== "qwen") {
    return createChatCompletionWithConfig(messages, options, fetchImpl, readConfiguration(primaryName));
  }

  const primary = readConfiguration("qwen");
  const fallback = readConfiguration("gemini");
  const requiresGeminiCompatibility = (Array.isArray(options.tools) && options.tools.length > 0) ||
    options.responseFormat?.type === "json_object" ||
    (Array.isArray(messages) && messages.some(message =>
      message?.role === "tool" ||
      (message?.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) ||
      Array.isArray(message?.content)
    ));
  if (requiresGeminiCompatibility) {
    if (!fallback.configured || !fallback.enabled) {
      throw providerError("Gemini is required for tool-calling, structured JSON, and image requests until the current Qwen inference API supports those formats.", "AI_COMPATIBLE_PROVIDER_UNAVAILABLE");
    }
    const compatibleResult = await createChatCompletionWithConfig(messages, options, fetchImpl, fallback);
    return { ...compatibleResult, routedForCompatibility: true, primaryProvider: "jarvis-qwen" };
  }
  if (!primary.configured) {
    if (fallback.configured && fallback.enabled) {
      return createChatCompletionWithConfig(messages, options, fetchImpl, fallback);
    }
    throw providerError("Neither the Qwen primary endpoint nor Gemini fallback is configured.", "AI_NOT_CONFIGURED");
  }

  try {
    return await createChatCompletionWithConfig(messages, options, fetchImpl, primary);
  } catch (error) {
    if (!canFailOverToGemini(error) || !fallback.configured || !fallback.enabled) throw error;
    const result = await createChatCompletionWithConfig(messages, options, fetchImpl, fallback);
    return { ...result, fallbackUsed: true, primaryProvider: "jarvis-qwen" };
  }
}
