# JARVIS Qwen Primary + Gemini Fallback

## Routing behavior

When `JARVIS_AI_PRIMARY_PROVIDER=qwen`:

1. Normal JARVIS AI completions are sent to the Qwen + JARVIS LoRA OpenAI-compatible endpoint.
2. If Qwen cannot be reached, times out, returns a temporary service error, rejects its endpoint credential (401/403), or returns an unusable completion, JARVIS tries Gemini.
3. Existing tool-calling conversations (including the bounded server-owned editing/workspace tools), structured JSON-mode requests, and image/multimodal requests are routed to Gemini because the current Colab Qwen inference API accepts text-only messages and rejects function schemas, JSON response format, and image payloads. This preserves existing tools and multimodal features; Qwen support can be enabled later after the inference server and model pass tests for those exact protocols.
4. Invalid caller input is not retried against another provider.
5. Gemini continues to use the existing `JARVIS_AI_BASE_URL`, `JARVIS_AI_MODEL`, and `JARVIS_GEMINI_API_KEY_1..7` configuration. Existing Gemini deployments remain compatible when the primary-provider setting is absent or set to `legacy`.

The server, not the browser, owns both provider URLs and credentials. Tool definitions and user messages continue through the existing conversation/tool-loop implementation.

## Render environment

Keep these values server-side in the Render service environment. Never add API keys to frontend JavaScript, Git, screenshots, or public issue comments.

| Variable | Value |
|---|---|
| `JARVIS_AI_PRIMARY_PROVIDER` | `qwen` |
| `JARVIS_QWEN_BASE_URL` | Current Colab tunnel URL ending in `/v1` |
| `JARVIS_QWEN_API_KEY` | Private bearer key printed by the Colab notebook |
| `JARVIS_QWEN_MODEL` | `jarvis-qwen-1.5b-lora` |
| `JARVIS_AI_BASE_URL` | Keep the existing Gemini OpenAI-compatible URL |
| `JARVIS_AI_MODEL` | Keep the existing Gemini model configured for this project |
| `JARVIS_GEMINI_API_KEY_1..7` | Keep the existing Gemini key(s) |

Also keep `JARVIS_AI_ENABLED=true`, `JARVIS_AI_CHAT_ENABLED=true`, and the existing planner flag as currently configured. The existing Gemini variables must remain populated so failover is available.

Recommended for the Colab-backed endpoint: `JARVIS_AI_REQUEST_TIMEOUT_MS=30000` and `JARVIS_AI_RETRY_ATTEMPTS=1`. Adjust only after measuring model response latency.

## Colab tunnel limitations

A Cloudflare Quick Tunnel and a free Colab T4 session are temporary. They are suitable for integration testing and personal experiments, not dependable 24/7 production hosting. If Colab disconnects or its URL changes, update `JARVIS_QWEN_BASE_URL` in Render and redeploy/restart the service. Gemini should take over during Qwen outages, provided its existing credentials remain valid.

Do not assume that a successful `/health` response alone proves inference. Verify an authenticated `POST /v1/chat/completions` from the Colab notebook first.

## Rollout checklist

1. Run the Qwen notebook and confirm the model reports `loaded: true`.
2. Confirm authenticated Qwen chat-completions returns HTTP 200.
3. Add the Qwen URL and private API key to Render environment variables.
4. Deploy the feature branch/merged commit.
5. Confirm the server's AI provider status reports Qwen as primary and Gemini as configured fallback. Never expose secrets in status output.
6. Test one ordinary JARVIS chat and one existing tool-using request.
7. Stop the Colab tunnel in a controlled test and verify that a subsequent request receives a Gemini response.
8. Restore the tunnel and verify Qwen becomes primary again on the next request.

Do not mark the deployment complete until the Render smoke tests and fallback test have actually passed.
