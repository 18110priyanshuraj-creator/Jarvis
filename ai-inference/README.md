# JARVIS QLoRA Inference API

This service loads the Qwen2.5-1.5B-Instruct base model plus the JARVIS PEFT/LoRA adapter in 4-bit mode and exposes an authenticated OpenAI-compatible chat-completions endpoint.

## Important hosting limitation

The free Colab T4 path is a temporary development/demo runtime. Colab can disconnect, GPU quotas are not guaranteed, and the public Cloudflare quick-tunnel URL changes when recreated. This is not an always-on production service. Render's free Node web service remains the website/backend only; do not load the transformer model inside that Node process.

## Required adapter

Default path:
`/content/drive/MyDrive/JARVIS_AI/adapters/jarvis-editing-qlora-20261130-045346`

It must contain:
- `adapter_config.json`
- `adapter_model.safetensors`

The adapter configuration must point to the compatible base model. The default base model is Qwen/Qwen2.5-1.5B-Instruct.

## Colab setup

1. Open a fresh Colab notebook and select a T4 GPU (if offered).
2. Mount Google Drive.
3. Install Python dependencies from `requirements.txt`. Do not reinstall PyTorch blindly; use the CUDA-enabled PyTorch already supplied by Colab.
4. Set environment variables from `.env.example`, using a newly generated random API key. Never put the key in a public GitHub file.
5. Start Uvicorn with `uvicorn app:app --host 0.0.0.0 --port 8000` from this directory.
6. Start a Cloudflare quick tunnel to local port 8000. Treat the tunnel URL as public and temporary.
7. Test `GET /health`, then test `POST /v1/chat/completions` with the bearer key.
8. Keep the Colab tab/session active while using the endpoint.

A fresh runtime is recommended before starting the server so the model is loaded only once and old notebook variables do not keep duplicate GPU allocations.

## API

- `GET /health` — health metadata; no secret is returned.
- `GET /v1/models` — authenticated model list.
- `POST /v1/chat/completions` — authenticated OpenAI-compatible non-streaming chat response.

The server validates message roles and lengths, bounds input/output tokens, requires HTTPS at the public tunnel boundary, and compares bearer credentials in constant time. Do not expose the inference API key in browser JavaScript. Only the authenticated Node backend should call this API.

## Render integration

The existing JARVIS Node provider constructs its endpoint as `JARVIS_AI_BASE_URL + /chat/completions`. For this service, the base URL must therefore be the tunnel URL followed by `/v1`, e.g. `https://<temporary-tunnel-host>/v1`.

The current JARVIS provider reads one selected provider configuration. Switching the global provider variables from Gemini to this service may remove Gemini as the active provider. Do not change the live Render environment until a separate provider-selection/fallback implementation is reviewed and tested. Keep Gemini working during the initial inference demo.

## Limitations

- The fine-tuned adapter is not a complete model by itself.
- This initial endpoint is text-only and does not implement tool calling or streaming.
- The model's response quality is not guaranteed by successful loading; verify factual claims against authoritative documentation.
- Colab free sessions are temporary and may not be available on demand.
