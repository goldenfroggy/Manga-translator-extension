"""Provider LLM qua HTTP OpenAI-compatible (doc 04 §2).

1 class dùng cho mọi nhà cung cấp: Gemini (endpoint `/v1beta/openai/` của
Google), DeepSeek, OpenRouter, OpenAI, hoặc endpoint local — tất cả đều dùng
`POST {base_url}/chat/completions`. Đổi provider = đổi .env, không đổi code.

Không dùng thư viện `openai` — chỉ httpx (nhẹ, ít token, đã có trong deps).
Key chỉ đọc từ Settings (nạp từ .env) — không log, không trả về trên API.

`LLMError` phân loại lỗi để tầng trên quyết định TỰ ĐỘNG THỬ LẠI hay DỪNG:
- ``retryable=True``  : lỗi tạm thời (mạng/timeout, 429, 5xx, phản hồi hỏng).
- ``retryable=False`` : lỗi cấu hình — thiếu key, key sai/quyền (401/403),
  model không tồn tại/không hỗ trợ (404 hoặc 400 có chữ "model"). Gặp loại này
  phải dừng ngay, thử lại chỉ tốn thời gian/quota.
"""
from __future__ import annotations

import httpx

from app.config import Settings, get_settings


class LLMError(Exception):
    """Lỗi gọi LLM (mạng / 4xx 5xx / phản hồi dị dạng).

    Thuộc tính:
    - ``code``     : config | auth | model | rate_limit | server | network |
                     timeout | bad_response | empty | http
    - ``retryable``: có nên tự động thử lại không.
    - ``status``   : HTTP status (nếu có).
    """

    def __init__(self, message: str, *, code: str = "http",
                 retryable: bool = False, status: int | None = None):
        super().__init__(message)
        self.code = code
        self.retryable = retryable
        self.status = status


# Từ khoá cho lỗi model nằm trong body 400 của một số provider (Gemini/Some).
_MODEL_KEYWORDS = ("model",)
_MODEL_BAD = ("not found", "not exist", "does not exist", "unsupported",
              "invalid", "unknown", "not available", "does not support")
_AUTH_KEYWORDS = ("api key", "apikey", "api_key", "unauthorized",
                  "permission denied", "invalid key", "key not valid")
_AUTH_BAD = ("invalid", "not valid", "incorrect", "missing", "expired",
             "unauthorized", "denied")


def _classify_http(status: int, body: str) -> tuple[str, bool]:
    """HTTP status + body → (code, retryable).

    CHỈ lỗi cấu hình (key/model) mới dừng; các lỗi còn lại coi là tạm thời để
    extension/backend tự thử lại có giới hạn.
    """
    low = (body or "").lower()
    if status in (401, 403):
        return "auth", False
    if status == 429:
        return "rate_limit", True
    if status >= 500:
        return "server", True
    if status == 408:
        return "timeout", True
    if status == 404:
        return "model", False
    if 400 <= status < 500:
        if any(k in low for k in _MODEL_KEYWORDS) and any(k in low for k in _MODEL_BAD):
            return "model", False
        if any(k in low for k in _AUTH_KEYWORDS) and any(k in low for k in _AUTH_BAD):
            return "auth", False
        # 400 khác (prompt/schema/provider tạm) — vẫn cho thử lại có giới hạn.
        return "http", True
    return "http", False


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
            raise LLMError("Thiếu base_url", code="config")
        if not s.llm_api_key:
            raise LLMError("Thiếu API key — nhập trong Cài đặt hoặc backend/.env",
                           code="config")

        url = s.llm_base_url.rstrip("/") + "/models"
        headers = {"Authorization": f"Bearer {s.llm_api_key}"}
        try:
            r = httpx.get(url, headers=headers, timeout=min(float(s.llm_timeout_s), 30.0))
        except httpx.HTTPError as exc:
            raise LLMError(f"{type(exc).__name__}: {exc}", code="network",
                           retryable=True) from exc
        if r.status_code != 200:
            code, retryable = _classify_http(r.status_code, r.text)
            raise LLMError(f"HTTP {r.status_code}: {r.text[:300]}", code=code,
                           retryable=retryable, status=r.status_code)

        try:
            data = r.json()
        except ValueError as exc:
            raise LLMError(f"Phản hồi không phải JSON: {r.text[:300]}",
                           code="bad_response", retryable=True) from exc

        # OpenAI/OpenRouter/DeepSeek/local: {"data": [{"id": ...}]}; một số nơi
        # trả {"models": [...]} hoặc list trực tiếp.
        raw = data.get("data") if isinstance(data, dict) else data
        if raw is None and isinstance(data, dict):
            raw = data.get("models")
        if not isinstance(raw, list):
            raise LLMError(f"Định dạng danh sách model lạ: {r.text[:300]}",
                           code="bad_response", retryable=True)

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
            raise LLMError("Provider trả danh sách model rỗng", code="bad_response",
                           retryable=True)
        return out

    def chat(self, messages: list[dict], temperature: float | None = None) -> str:
        s = self.settings
        if not self.configured:
            raise LLMError("LLM chưa cấu hình (thiếu MANGA_LLM_BASE_URL/MODEL/API_KEY)",
                           code="config", retryable=False)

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
        except httpx.TimeoutException as exc:
            raise LLMError(f"Timeout: {type(exc).__name__}: {exc}",
                           code="timeout", retryable=True) from exc
        except httpx.HTTPError as exc:
            raise LLMError(f"{type(exc).__name__}: {exc}",
                           code="network", retryable=True) from exc

        if r.status_code != 200:
            # 429/5xx/mạng → tầng trên tự thử lại; 401/403/404/model sai → dừng.
            code, retryable = _classify_http(r.status_code, r.text)
            raise LLMError(f"HTTP {r.status_code}: {r.text[:300]}", code=code,
                           retryable=retryable, status=r.status_code)

        try:
            msg = r.json()["choices"][0]["message"]
        except (ValueError, KeyError, IndexError) as exc:
            raise LLMError(f"Phản hồi dị dạng: {r.text[:300]}",
                           code="bad_response", retryable=True) from exc

        content = msg.get("content") or ""
        if not content.strip():
            raise LLMError("content rỗng (model không trả lời)",
                           code="empty", retryable=True)
        return content
