# -*- coding: utf-8 -*-
"""API `GET/PUT /settings` (doc 02 §3, doc 06 §1).

M3: Options page chọn **provider/model LLM** (base URL OpenAI-compatible + model).
- `GET` trả cấu hình hiện tại — KHÔNG bao giờ trả `llm_api_key`, chỉ boolean.
- `PUT` ghi đè phi-bí-mật vào `backend/data/settings.json` (gitignored) rồi
  nạp lại settings + tạo lại `PageTranslator`; `{"reset": true}` xoá ghi đè để
  quay lại `.env`.
- API key CHỈ ở `backend/.env` (ràng buộc doc 01 §2) — extension không thấy/gửi key.
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app.api.pages import reset_translator
from app.config import (
    Settings,
    clear_runtime_settings,
    get_settings,
    runtime_overrides,
    save_llm_key,
    save_runtime_settings,
)
from app.translate.provider import LLMError, OpenAICompatProvider

router = APIRouter()


class LLMSettingsUpdate(BaseModel):
    """Các trường được phép đổi. Không có `api_key` — cố tình."""

    base_url: str | None = None
    model: str | None = None
    temperature: float | None = None
    timeout_s: float | None = None
    reset: bool = False


class LLMKeyUpdate(BaseModel):
    """Key nhập từ Options. `api_key` rỗng/None = xoá key đã lưu."""

    api_key: str | None = None


class ModelsRequest(BaseModel):
    """Tham số cho nút "Lấy model" — không lưu gì vào backend."""

    base_url: str | None = None
    api_key: str | None = None


def _state(settings: Settings) -> dict:
    return {
        "llm": {
            "base_url": settings.llm_base_url,
            "model": settings.llm_model,
            "temperature": settings.llm_temperature,
            "timeout_s": settings.llm_timeout_s,
            "configured": bool(
                settings.llm_api_key and settings.llm_base_url and settings.llm_model
            ),
            # CHỈ boolean — không trả key, không trả độ dài/tiền tố
            "key_configured": bool(settings.llm_api_key),
            "overrides": runtime_overrides(),
        }
    }


@router.get("/settings")
def read_settings(settings: Settings = Depends(get_settings)):
    return _state(settings)


@router.put("/settings")
def update_settings(req: LLMSettingsUpdate, settings: Settings = Depends(get_settings)):
    if req.reset:
        new = clear_runtime_settings()
    else:
        upd: dict = {}
        if req.base_url is not None:
            url = req.base_url.strip()
            if not (url.startswith("http://") or url.startswith("https://")):
                raise HTTPException(400, "base_url phải bắt đầu bằng http:// hoặc https://")
            upd["llm_base_url"] = url
        if req.model is not None:
            model = req.model.strip()
            if not model:
                raise HTTPException(400, "model không được rỗng")
            upd["llm_model"] = model
        if req.temperature is not None:
            if not (0.0 <= req.temperature <= 2.0):
                raise HTTPException(400, "temperature phải trong [0, 2]")
            upd["llm_temperature"] = req.temperature
        if req.timeout_s is not None:
            if not (1.0 <= req.timeout_s <= 600.0):
                raise HTTPException(400, "timeout_s phải trong [1, 600]")
            upd["llm_timeout_s"] = req.timeout_s
        new = save_runtime_settings(upd) if upd else settings

    reset_translator()  # provider/model đổi → tạo lại PageTranslator (không dùng cấu hình cũ)
    return _state(new)


@router.put("/settings/llm-key")
def update_llm_key(req: LLMKeyUpdate):
    """Lưu/xoá API key do người dùng nhập ở Options.

    Key được ghi vào `backend/data/secrets.json` (gitignored, cố gắng 0600) —
    KHÔNG ghi vào `.env`, KHÔNG trả lại trong response, KHÔNG log. Gửi chuỗi
    rỗng để xoá key đã lưu (quay lại key trong `.env` nếu có).
    """
    key = (req.api_key or "").strip()
    if len(key) > 4096:
        raise HTTPException(400, "API key quá dài (tối đa 4096 ký tự)")
    new = save_llm_key(key or None)
    reset_translator()  # provider giữ key lúc khởi tạo
    return _state(new)


@router.post("/settings/models")
def fetch_models(req: ModelsRequest, settings: Settings = Depends(get_settings)):
    """Lấy danh sách model từ provider (OpenAI-compatible `GET /models`).

    `base_url`/`api_key` là tuỳ chọn: nếu không gửi thì dùng cấu hình đã lưu.
    Key gửi lên chỉ dùng cho request này, KHÔNG được lưu.
    """
    base = (req.base_url or settings.llm_base_url).strip()
    if not (base.startswith("http://") or base.startswith("https://")):
        raise HTTPException(400, "base_url phải bắt đầu bằng http:// hoặc https://")
    key = (req.api_key or "").strip() or settings.llm_api_key
    if not key:
        raise HTTPException(400, "Chưa có API key — nhập API key rồi thử lại")

    tmp = settings.model_copy(update={"llm_base_url": base, "llm_api_key": key})
    try:
        models = OpenAICompatProvider(tmp).list_models()
    except LLMError as exc:
        # Không trả key; chỉ thông điệp lỗi provider (HTTP status/text ngắn)
        raise HTTPException(502, str(exc)) from exc
    return {"models": models, "count": len(models)}
