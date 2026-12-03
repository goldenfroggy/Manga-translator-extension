"""Provider LLM qua HTTP OpenAI-compatible (doc 04 §2).

1 class dùng cho mọi nhà cung cấp: Gemini (endpoint `/v1beta/openai/` của
Google), DeepSeek, OpenRouter, OpenAI, hoặc endpoint local — tất cả đều dùng
`POST {base_url}/chat/completions`. Đổi provider = đổi .env, không đổi code.

Không dùng thư viện `openai` — chỉ httpx (nhẹ, ít token, đã có trong deps).
Key chỉ đọc từ Settings (nạp từ .env) — không log, không trả về trên API.
"""
from __future__ import annotations

import httpx

from app.config import Settings, get_settings


class LLMError(Exception):
    """Lỗi gọi LLM (mạng / 4xx 5xx / phản hồi dị dạng) — tầng trên quyết định fallback."""


class OpenAICompatProvider:
    """Chat completions OpenAI-compatible; trả `content` (str) hoặc raise LLMError."""

    def __init__(self, settings: Settings | None = None):
        self.settings = settings or get_settings()

    @property
    def configured(self) -> bool:
        s = self.settings
        return bool(s.llm_base_url and s.llm_model and s.llm_api_key)

    def list_models(self) -> list[str]:
        """Lấy danh sách model từ `GET {base_url}/models` (OpenAI-compatible).

        Dùng cho nút "Lấy model" ở Options. Không lưu gì; key chỉ nằm trong header.
        """
        s = self.settings
        if not s.llm_base_url:
            raise LLMError("Thiếu base_url")
        if not s.llm_api_key:
            raise LLMError("Thiếu API key — nhập trong Cài đặt hoặc backend/.env")

        url = s.llm_base_url.rstrip("/") + "/models"
        headers = {"Authorization": f"Bearer {s.llm_api_key}"}
        try:
            r = httpx.get(url, headers=headers, timeout=min(float(s.llm_timeout_s), 30.0))
        except httpx.HTTPError as exc:
            raise LLMError(f"{type(exc).__name__}: {exc}") from exc
        if r.status_code != 200:
            raise LLMError(f"HTTP {r.status_code}: {r.text[:300]}")

        try:
            data = r.json()
        except ValueError as exc:
            raise LLMError(f"Phản hồi không phải JSON: {r.text[:300]}") from exc

        # OpenAI/OpenRouter/DeepSeek/local: {"data": [{"id": ...}]}; một số nơi
        # trả {"models": [...]} hoặc list trực tiếp.
        raw = data.get("data") if isinstance(data, dict) else data
        if raw is None and isinstance(data, dict):
            raw = data.get("models")
        if not isinstance(raw, list):
            raise LLMError(f"Định dạng danh sách model lạ: {r.text[:300]}")

        out: list[str] = []
        seen: set[str] = set()
        for item in raw:
            if isinstance(item, str):
                mid = item
            elif isinstance(item, dict):
                mid = item.get("id") or item.get("name") or ""
            else:
                mid = ""
            mid = str(mid).strip()
            if mid and mid not in seen:
                seen.add(mid)
                out.append(mid)
        if not out:
            raise LLMError("Provider trả danh sách model rỗng")
        return out

    def chat(self, messages: list[dict], temperature: float | None = None) -> str:
        s = self.settings
        if not self.configured:
            raise LLMError("LLM chưa cấu hình (thiếu MANGA_LLM_BASE_URL/MODEL/API_KEY)")

        url = s.llm_base_url.rstrip("/") + "/chat/completions"
        headers = {"Authorization": f"Bearer {s.llm_api_key}"}
        body = {
            "model": s.llm_model,
            "messages": messages,
            "stream": False,  # một số endpoint mặc định SSE — ép JSON một khối
            "response_format": {"type": "json_object"},  # yêu cầu đầu ra JSON
            "temperature": s.llm_temperature if temperature is None else temperature,
        }
        try:
            r = httpx.post(url, headers=headers, json=body, timeout=s.llm_timeout_s)
        except httpx.HTTPError as exc:
            raise LLMError(f"{type(exc).__name__}: {exc}") from exc

        if r.status_code != 200:
            # 429/5xx → tầng trên retry; còn lại là lỗi cấu hình/quyền
            raise LLMError(f"HTTP {r.status_code}: {r.text[:300]}")

        try:
            msg = r.json()["choices"][0]["message"]
        except (ValueError, KeyError, IndexError) as exc:
            raise LLMError(f"Phản hồi dị dạng: {r.text[:300]}") from exc

        content = msg.get("content") or ""
        if not content.strip():
            raise LLMError("content rỗng (model không trả lời)")
        return content
