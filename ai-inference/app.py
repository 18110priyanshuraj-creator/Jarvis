from __future__ import annotations

import os
import secrets
from collections import deque
import time
import uuid
from contextlib import asynccontextmanager
from typing import Literal

import torch
from fastapi import FastAPI, Header, HTTPException, Request, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from peft import PeftModel
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig

MODEL = None
TOKENIZER = None
MODEL_ID = os.getenv("JARVIS_MODEL_ID", "jarvis-qwen-1.5b-lora")
API_KEY = os.getenv("JARVIS_INFERENCE_API_KEY", "")
BASE_MODEL = os.getenv("JARVIS_BASE_MODEL", "Qwen/Qwen2.5-1.5B-Instruct")
ADAPTER_PATH = os.getenv(
    "JARVIS_ADAPTER_PATH",
    "/content/drive/MyDrive/JARVIS_AI/adapters/jarvis-editing-qlora-20261130-045346",
)
MAX_INPUT_TOKENS = int(os.getenv("JARVIS_MAX_INPUT_TOKENS", "3072"))
MAX_OUTPUT_TOKENS = int(os.getenv("JARVIS_MAX_OUTPUT_TOKENS", "384"))


class ChatMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["system", "user", "assistant"]
    content: str = Field(min_length=1, max_length=12000)

    @field_validator("content")
    @classmethod
    def content_must_not_be_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Message content cannot be blank.")
        return value.strip()


class ChatRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model: str = Field(default=MODEL_ID, min_length=1, max_length=120)
    messages: list[ChatMessage] = Field(min_length=1, max_length=20)
    temperature: float = Field(default=0.2, ge=0.0, le=1.0)
    top_p: float = Field(default=0.9, gt=0.0, le=1.0)
    max_tokens: int = Field(default=256, ge=16, le=MAX_OUTPUT_TOKENS)
    stream: bool = False


def load_model() -> None:
    global MODEL, TOKENIZER

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA GPU is required for this Colab inference deployment.")

    if not API_KEY or len(API_KEY) < 32:
        raise RuntimeError("Set JARVIS_INFERENCE_API_KEY to a random secret of at least 32 characters.")

    if not os.path.isfile(os.path.join(ADAPTER_PATH, "adapter_config.json")):
        raise RuntimeError(f"Adapter config not found in {ADAPTER_PATH}")

    if not os.path.isfile(os.path.join(ADAPTER_PATH, "adapter_model.safetensors")):
        raise RuntimeError(f"Adapter weights not found in {ADAPTER_PATH}")

    tokenizer = AutoTokenizer.from_pretrained(BASE_MODEL)
    quantization = BitsAndBytesConfig(
        load_in_4bit=True,
        bnb_4bit_quant_type="nf4",
        bnb_4bit_compute_dtype=torch.float16,
        bnb_4bit_use_double_quant=True,
    )

    base = AutoModelForCausalLM.from_pretrained(
        BASE_MODEL,
        quantization_config=quantization,
        torch_dtype=torch.float16,
        device_map="auto",
    )

    model = PeftModel.from_pretrained(
        base,
        ADAPTER_PATH,
        is_trainable=False,
    )
    model.eval()

    TOKENIZER = tokenizer
    MODEL = model


@asynccontextmanager
async def lifespan(_app: FastAPI):
    load_model()
    yield


app = FastAPI(
    title="JARVIS QLoRA Inference API",
    version="1.0.0",
    docs_url=None,
    redoc_url=None,
    lifespan=lifespan,
)


REQUEST_TIMES = deque()
MAX_REQUESTS_PER_MINUTE = 10


@app.middleware("http")
async def inference_rate_limit(request: Request, call_next):
    if request.url.path == "/v1/chat/completions":
        now = time.monotonic()
        while REQUEST_TIMES and now - REQUEST_TIMES[0] > 60:
            REQUEST_TIMES.popleft()
        if len(REQUEST_TIMES) >= MAX_REQUESTS_PER_MINUTE:
            return JSONResponse(
                status_code=429,
                content={"detail": "Inference rate limit reached. Try again in one minute."},
            )
        REQUEST_TIMES.append(now)
    return await call_next(request)


def verify_bearer_token(authorization: str | None) -> None:
    expected = "Bearer " + API_KEY
    supplied = authorization or ""
    if not API_KEY or not secrets.compare_digest(supplied, expected):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid inference credentials.",
            headers={"WWW-Authenticate": "Bearer"},
        )


@app.get("/health")
async def health():
    return {
        "status": "ok" if MODEL is not None else "loading",
        "model": MODEL_ID,
        "gpu": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
        "loaded": MODEL is not None,
    }


@app.get("/v1/models")
async def list_models(authorization: str | None = Header(default=None)):
    verify_bearer_token(authorization)
    return {
        "object": "list",
        "data": [{"id": MODEL_ID, "object": "model", "owned_by": "jarvis"}],
    }


@app.post("/v1/chat/completions")
async def chat_completions(
    request: ChatRequest,
    authorization: str | None = Header(default=None),
):
    verify_bearer_token(authorization)

    if MODEL is None or TOKENIZER is None:
        raise HTTPException(status_code=503, detail="Model is not loaded.")

    if request.stream:
        raise HTTPException(status_code=400, detail="Streaming is not supported; set stream=false.")

    if request.model not in (MODEL_ID, "jarvis-editing", "jarvis"):
        raise HTTPException(status_code=404, detail="Unknown model identifier.")

    messages = [{"role": item.role, "content": item.content} for item in request.messages]
    prompt = TOKENIZER.apply_chat_template(
        messages,
        tokenize=False,
        add_generation_prompt=True,
    )
    inputs = TOKENIZER(
        prompt,
        return_tensors="pt",
        truncation=True,
        max_length=MAX_INPUT_TOKENS,
    )
    input_device = MODEL.get_input_embeddings().weight.device
    inputs = {key: value.to(input_device) for key, value in inputs.items()}

    generation_options = {
        "max_new_tokens": min(request.max_tokens, MAX_OUTPUT_TOKENS),
        "do_sample": request.temperature > 0,
        "pad_token_id": TOKENIZER.eos_token_id,
        "eos_token_id": TOKENIZER.eos_token_id,
    }
    if request.temperature > 0:
        generation_options["temperature"] = request.temperature
        generation_options["top_p"] = request.top_p

    try:
        with torch.inference_mode():
            output = MODEL.generate(**inputs, **generation_options)
    except torch.cuda.OutOfMemoryError:
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        raise HTTPException(status_code=503, detail="GPU memory is temporarily unavailable.")
    except Exception:
        raise HTTPException(status_code=500, detail="Model inference failed.")

    prompt_tokens = int(inputs["input_ids"].shape[1])
    completion_ids = output[0][prompt_tokens:]
    answer = TOKENIZER.decode(completion_ids, skip_special_tokens=True).strip()
    if not answer:
        raise HTTPException(status_code=502, detail="Model returned an empty response.")

    return {
        "id": "chatcmpl-" + uuid.uuid4().hex,
        "object": "chat.completion",
        "created": int(time.time()),
        "model": MODEL_ID,
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": answer},
            "finish_reason": "stop",
        }],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": int(completion_ids.shape[0]),
            "total_tokens": prompt_tokens + int(completion_ids.shape[0]),
        },
    }
