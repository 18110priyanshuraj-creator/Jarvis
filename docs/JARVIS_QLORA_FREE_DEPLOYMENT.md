# JARVIS QLoRA deployment runbook

## Current verified state

- Render service: `jarvis-personal-assistant`
- Render service ID: `srv-dbhiqqmc6qcc73fhht6g`
- Render plan: free Node.js web service
- Render branch: `main`, automatic deploy on commit
- Website URL: `https://jarvis-personal-assistant-3j3d.onrender.com`
- Existing AI integration: `services/ai-provider.js` already calls an OpenAI-compatible `/chat/completions` endpoint.
- Trained base model: `Qwen/Qwen2.5-1.5B-Instruct`
- Adapter: `jarvis-editing-qlora-20261130-045346`
- Adapter weights were verified in the user's Colab Drive; inference test generated a response on a Tesla T4.

## Architecture

Render Node.js service remains the authenticated website/backend. The model runs separately in a temporary Colab T4 session. The Colab service exposes an authenticated OpenAI-compatible endpoint through a temporary HTTPS Cloudflare tunnel. The Node backend, not the browser, calls the inference API.

## Phase A — Prepare a fresh Colab runtime

1. Open a new Colab notebook.
2. Select Runtime > Change runtime type > T4 GPU, if available.
3. Restart the runtime to release the earlier in-memory model.
4. Mount Google Drive.
5. Copy `ai-inference/app.py` and `ai-inference/requirements.txt` from this repository branch into the Colab working directory, or clone this branch.
6. Install only the listed application dependencies. Preserve the CUDA-enabled PyTorch installed by Colab.
7. Set `JARVIS_ADAPTER_PATH` to the verified Drive adapter directory.
8. Set `JARVIS_INFERENCE_API_KEY` to a newly generated random secret of at least 32 characters. Keep it in Colab runtime secrets/environment, never in GitHub or browser code.
9. Set `JARVIS_BASE_MODEL=Qwen/Qwen2.5-1.5B-Instruct`.
10. Start `uvicorn app:app --host 0.0.0.0 --port 8000`. Wait for the model loading logs and verify `/health`.

## Phase B — Expose temporary HTTPS endpoint

1. Start a Cloudflare quick tunnel to `http://127.0.0.1:8000`.
2. Copy the generated HTTPS URL.
3. Test the endpoint with `GET <URL>/health`.
4. Test `POST <URL>/v1/chat/completions` using Authorization: Bearer <secret>.
5. Never paste the secret into a browser URL, client-side JavaScript, GitHub, or screenshots.

## Phase C — Connect Render safely

The existing `services/ai-provider.js` builds its URL as `JARVIS_AI_BASE_URL + /chat/completions`. For the inference server, the base URL would be `<HTTPS_TUNNEL_URL>/v1`. The model ID is `jarvis-qwen-1.5b-lora`, runtime is `self-hosted`, and the bearer secret is supplied through the server-side `JARVIS_AI_API_KEY`.

Do not switch the live Render provider yet. The current provider configuration selects a single endpoint; changing it from Gemini to Qwen without implementing and testing explicit fallback can disable the existing Gemini path. First test the temporary inference endpoint independently. A separate change must add provider selection/failover and regression tests before any live environment switch.

## Phase D — Acceptance tests

- Health endpoint reports loaded=true and a GPU name.
- Missing/incorrect bearer token returns 401.
- Valid bearer token returns a model list.
- Valid chat request returns OpenAI-compatible `choices[0].message.content`.
- Empty message, oversized message, unsupported role, and streaming request are rejected.
- Existing Render `/api/health`, login, and Gemini chat continue to work unchanged.

## What free means here

The Colab path is temporary and subject to session timeouts, idle disconnects, usage limits, and GPU availability. Cloudflare quick tunnel URLs are temporary. This path is suitable for testing and occasional personal use, not guaranteed always-on deployment. Persistent production inference requires a host with an always-available GPU, which generally costs money.
