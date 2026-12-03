# Cấu hình backend. API key nằm ở .env hoặc data/secrets.json (do Options ghi);
# KHÔNG bao giờ trả về API (doc 01 §2).
import json
import os
from functools import lru_cache
from pathlib import Path
from typing import Any

from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_ROOT = Path(__file__).resolve().parent.parent

# Ghi đè runtime (M3, doc 02 §3 GET/PUT /settings): provider/model LLM do extension
# chọn. CHỈ các trường KHÔNG bí mật; `llm_api_key` không bao giờ được ghi/nhận từ
# PUT /settings — key đến từ .env hoặc data/secrets.json (PUT /settings/llm-key).
OVERRIDABLE = ("llm_base_url", "llm_model", "llm_temperature", "llm_timeout_s")


class Settings(BaseSettings):
    # env_file: backend/.env ưu tiên, rồi .env của CWD (pydantic đọc đủ file, file sau đè trước)
    model_config = SettingsConfigDict(
        env_prefix="MANGA_",
        env_file=(BACKEND_ROOT / ".env", ".env"),
        extra="ignore",
    )

    # Server (doc 06 §6: bind chi 127.0.0.1)
    host: str = "127.0.0.1"
    port: int = 8791

    # Paths
    model_dir: Path = BACKEND_ROOT / "models"
    data_dir: Path = BACKEND_ROOT / "data"
    cache_dir: Path = BACKEND_ROOT / "cache"

    # Perf (doc 07 §2: chua 1 luong cho trinh duyet)
    intra_op_threads: int = 0  # 0 = auto (n_cpu - 1)
    # OCR rec theo lô: máy yếu (i3) lời nhất khi gom nhiều crop/lần gọi; đổi qua
    # .env MANGA_OCR_BATCH_SIZE nếu máy đích đo thấy khác (2026-11-21).
    ocr_batch_size: int = 16

    # Model manager (doc 07 §3)
    idle_unload_minutes: int = 5

    # ===== Dịch LLM (doc 04 §2, M2) =====
    # Mater default: Gemini qua endpoint OpenAI-compat của Google. Đổi provider
    # khác (DeepSeek/OpenRouter/local) chỉ cần đổi base_url + model qua .env.
    # API key: .env hoặc data/secrets.json (Options ghi) — không hardcode, không log.
    llm_base_url: str = "https://generativelanguage.googleapis.com/v1beta/openai/"
    llm_model: str = "gemini-2.0-flash"
    llm_api_key: str = ""
    llm_timeout_s: float = 120.0
    llm_temperature: float = 0.3


def runtime_settings_path() -> Path:
    """File JSON ghi đè phi-bí-mật (cùng thư mục data/ — không commit)."""
    raw = os.environ.get("MANGA_DATA_DIR")
    return (Path(raw) if raw else BACKEND_ROOT / "data") / "settings.json"


def secrets_path() -> Path:
    """File bí mật do Options ghi (API key) — KHÔNG commit, không trả qua API."""
    raw = os.environ.get("MANGA_DATA_DIR")
    return (Path(raw) if raw else BACKEND_ROOT / "data") / "secrets.json"


def secret_overrides() -> dict[str, Any]:
    """API key đã lưu qua Options (nếu có). File hư → bỏ qua, không chết backend."""
    f = secrets_path()
    if not f.exists():
        return {}
    try:
        raw = json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    key = raw.get("llm_api_key")
    return {"llm_api_key": key.strip()} if isinstance(key, str) and key.strip() else {}


def save_llm_key(api_key: str | None) -> Settings:
    """Lưu/xoá API key từ Options (key rỗng/None = xoá file bí mật).

    Key KHÔNG bao giờ được trả về API hay ghi log; file cố gắng đặt quyền 0600
    (POSIX; Windows có thể bỏ qua nếu không hỗ trợ).
    """
    f = secrets_path()
    f.parent.mkdir(parents=True, exist_ok=True)
    key = (api_key or "").strip()
    if not key:
        if f.exists():
            f.unlink()
    else:
        f.write_text(json.dumps({"llm_api_key": key}, ensure_ascii=False), encoding="utf-8")
        try:
            os.chmod(f, 0o600)
        except OSError:
            pass
    get_settings.cache_clear()
    return get_settings()


def runtime_overrides() -> dict[str, Any]:
    """Các giá trị đang ghi đè .env. File thiếu/hư → {} (không chết backend)."""
    f = runtime_settings_path()
    if not f.exists():
        return {}
    try:
        raw = json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    return {k: v for k, v in raw.items() if k in OVERRIDABLE and v is not None}


def _build_settings() -> Settings:
    """Settings từ .env, rồi áp key Options + ghi đè runtime (file hư → bỏ qua)."""
    base = Settings()
    secret = secret_overrides()
    over = runtime_overrides()
    if not secret and not over:
        return base
    # model_dump điền sẵn mọi trường (kể cả api_key từ .env) → env không ghi đè
    data = base.model_dump()
    data.update(secret)  # key nhập qua Options (data/secrets.json) — áp cả khi không có overrides
    data.update(over)  # base_url/model/temperature/timeout
    try:
        return Settings(**data)
    except (ValueError, TypeError):
        # settings.json bị sửa tay sai kiểu → dùng .env, đừng làm sập backend
        return base


@lru_cache
def get_settings() -> Settings:
    return _build_settings()


def save_runtime_settings(partial: dict[str, Any]) -> Settings:
    """Ghi đè provider/model (KHÔNG nhận api_key) rồi nạp lại settings."""
    clean = {k: v for k, v in partial.items() if k in OVERRIDABLE and v is not None}
    merged = {**runtime_overrides(), **clean}
    f = runtime_settings_path()
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
    get_settings.cache_clear()
    return get_settings()


def clear_runtime_settings() -> Settings:
    """Bỏ toàn bộ ghi đè → quay lại giá trị .env."""
    f = runtime_settings_path()
    if f.exists():
        f.unlink()
    get_settings.cache_clear()
    return get_settings()

