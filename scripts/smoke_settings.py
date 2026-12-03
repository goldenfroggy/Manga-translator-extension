#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Smoke test M3: `GET/PUT /settings`, `PUT /settings/llm-key`, `POST /settings/models`.

Chạy offline bằng TestClient, dùng thư mục data TẠM (không đụng DB/settings thật).
Kiểm:
- GET trả base_url/model/key_configured; KHÔNG lộ API key, không có trường api_key.
- PUT ghi `data/settings.json` (chỉ trường phi-bí-mật), GET phản ánh giá trị mới,
  `PageTranslator` được tạo lại.
- PUT `api_key` bị bỏ qua; base_url/model/temperature/timeout sai → 400.
- PUT `{"reset": true}` xoá ghi đè → quay lại giá trị .env.
- Key nhập qua Options: ghi/xoá `data/secrets.json`, không trả key, tạo lại translator.
- `POST /settings/models` trả danh sách (provider giả), validate base_url.
Chạy:  backend\\.venv\\Scripts\\python.exe scripts\\smoke_settings.py
"""
import json
import os
import pathlib
import shutil
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "backend"))

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

# Thư mục data tạm: cả Settings.data_dir lẫn runtime settings.json đều dùng
# MANGA_DATA_DIR, nên test không ghi vào backend/data thật.
TMP = pathlib.Path(tempfile.mkdtemp(prefix="manga-settings-"))
os.environ["MANGA_DATA_DIR"] = str(TMP)
os.environ["MANGA_LLM_API_KEY"] = "sk-test-KHONG-DUOC-LO"
os.environ["MANGA_LLM_BASE_URL"] = "https://example.invalid/v1"
os.environ["MANGA_LLM_MODEL"] = "test-model"
os.environ["MANGA_LLM_TEMPERATURE"] = "0.3"
os.environ["MANGA_LLM_TIMEOUT_S"] = "120"

try:
    import multipart  # noqa: F401
    from fastapi.testclient import TestClient
except ModuleNotFoundError as exc:
    print(f"[LỖI DEPS] Thiếu {exc.name} — chạy lại setup-backend.bat")
    sys.exit(1)

from app.api import pages  # noqa: E402
from app.api.app import app  # noqa: E402
from app.config import get_settings, runtime_settings_path, secrets_path  # noqa: E402
from app.translate.provider import OpenAICompatProvider  # noqa: E402

failures = 0


def check(cond: bool, msg: str) -> None:
    global failures
    if cond:
        print(f"OK: {msg}")
    else:
        failures += 1
        print(f"FAIL: {msg}")


def main() -> int:
    settings_file = runtime_settings_path()
    check(settings_file == TMP / "settings.json", "settings.json nằm trong data tạm")

    with TestClient(app) as client:
        # --- GET: giá trị .env, không lộ key -------------------------------
        r = client.get("/settings")
        check(r.status_code == 200, "GET /settings = 200")
        llm = r.json()["llm"]
        check(llm["base_url"] == "https://example.invalid/v1", "GET đọc base_url từ .env")
        check(llm["model"] == "test-model", "GET đọc model từ .env")
        check(llm["key_configured"] is True, "key_configured = true")
        check(llm["configured"] is True, "configured = true (đủ base_url+model+key)")
        check("api_key" not in llm, "GET KHÔNG có trường api_key")
        check("sk-test-KHONG-DUOC-LO" not in json.dumps(llm), "GET KHÔNG lộ giá trị key")

        # --- PUT: ghi đè phi-bí-mật ---------------------------------------
        before = pages._translator
        r = client.put(
            "/settings",
            json={
                "base_url": "http://127.0.0.1:9999/v1",
                "model": "local-model",
                "temperature": 0.7,
                "timeout_s": 30,
            },
        )
        check(r.status_code == 200, "PUT /settings = 200")
        llm = r.json()["llm"]
        check(llm["base_url"] == "http://127.0.0.1:9999/v1", "PUT trả base_url mới")
        check(llm["model"] == "local-model", "PUT trả model mới")
        check(llm["temperature"] == 0.7, "PUT trả temperature mới")
        check(llm["timeout_s"] == 30, "PUT trả timeout_s mới")
        check(pages._translator is not before, "PUT tạo lại PageTranslator (dùng cấu hình mới)")

        check(settings_file.exists(), "PUT ghi data/settings.json")
        raw = json.loads(settings_file.read_text(encoding="utf-8"))
        check(raw.get("llm_model") == "local-model", "settings.json có llm_model")
        check("llm_api_key" not in raw, "settings.json KHÔNG chứa llm_api_key")

        llm = client.get("/settings").json()["llm"]
        check(llm["model"] == "local-model", "GET sau PUT phản ánh model mới")
        check(llm["overrides"].get("llm_model") == "local-model", "GET báo đúng overrides")

        # --- PUT: api_key bị bỏ qua (ràng buộc doc 01 §2) -------------------
        r = client.put("/settings", json={"model": "model-2", "api_key": "hack-key"})
        check(r.status_code == 200, "PUT kèm api_key vẫn 200")
        raw = json.loads(settings_file.read_text(encoding="utf-8"))
        check("llm_api_key" not in raw and "hack-key" not in json.dumps(raw),
              "api_key gửi lên bị BỎ QUA, không ghi xuống file")
        check(client.get("/settings").json()["llm"]["key_configured"] is True,
              "key vẫn đọc từ .env sau khi gửi api_key giả")

        # --- PUT: validate ------------------------------------------------
        check(client.put("/settings", json={"base_url": "ftp://x"}).status_code == 400,
              "base_url sai scheme → 400")
        check(client.put("/settings", json={"model": "   "}).status_code == 400,
              "model rỗng → 400")
        check(client.put("/settings", json={"temperature": 9}).status_code == 400,
              "temperature ngoài [0,2] → 400")
        check(client.put("/settings", json={"timeout_s": 0}).status_code == 400,
              "timeout_s ngoài [1,600] → 400")

        # --- PUT reset: quay lại .env -------------------------------------
        r = client.put("/settings", json={"reset": True})
        check(r.status_code == 200, "PUT reset = 200")
        check(not settings_file.exists(), "reset xoá data/settings.json")
        llm = r.json()["llm"]
        check(llm["base_url"] == "https://example.invalid/v1", "reset → base_url từ .env")
        check(llm["model"] == "test-model", "reset → model từ .env")
        check(llm["overrides"] == {}, "reset → không còn overrides")

        # --- settings.json bị sửa tay sai kiểu → bỏ qua, không chết backend --
        settings_file.write_text('{"llm_temperature": "không-phải-số"}', encoding="utf-8")
        get_settings.cache_clear()
        r = client.get("/settings")
        check(r.status_code == 200, "settings.json sai kiểu → GET vẫn 200")
        check(r.json()["llm"]["model"] == "test-model", "settings.json sai kiểu → dùng .env")
        settings_file.unlink()
        get_settings.cache_clear()

        # --- API key nhập từ Options (data/secrets.json) -------------------
        secrets_file = secrets_path()
        check(not secrets_file.exists(), "ban đầu chưa có secrets.json")
        before = pages._translator
        r = client.put("/settings/llm-key", json={"api_key": "sk-options-key"})
        check(r.status_code == 200, "PUT /settings/llm-key = 200")
        check(secrets_file.exists(), "lưu key → data/secrets.json")
        raw = json.loads(secrets_file.read_text(encoding="utf-8"))
        check(raw.get("llm_api_key") == "sk-options-key", "secrets.json chứa key")
        check("sk-options-key" not in json.dumps(r.json()), "PUT key KHÔNG trả key")
        check(r.json()["llm"]["key_configured"] is True, "key_configured = true")
        # Bẫy: không có settings.json (vừa reset) thì key Options vẫn phải được áp.
        check(get_settings().llm_api_key == "sk-options-key",
              "key Options thắng .env kể cả khi không có settings.json")
        check(pages._translator is not before, "lưu key tạo lại PageTranslator")
        check("sk-options-key" not in json.dumps(client.get("/settings").json()),
              "GET /settings KHÔNG lộ key nhập từ Options")

        r = client.put("/settings/llm-key", json={"api_key": ""})
        check(r.status_code == 200, "xoá key = 200")
        check(not secrets_file.exists(), "xoá key → xoá secrets.json")
        check(r.json()["llm"]["key_configured"] is True, "xoá key → dùng lại key .env")
        check(get_settings().llm_api_key == "sk-test-KHONG-DUOC-LO",
              "xoá key → quay lại key .env")

        # --- /settings/models: provider giả, không gọi mạng ----------------
        orig = OpenAICompatProvider.list_models
        OpenAICompatProvider.list_models = lambda self: ["model-a", "model-b"]  # type: ignore[method-assign]
        try:
            r = client.post("/settings/models", json={"base_url": "https://example.invalid/v1"})
        finally:
            OpenAICompatProvider.list_models = orig  # type: ignore[method-assign]
        check(r.status_code == 200, "POST /settings/models = 200")
        j = r.json()
        check(j["models"] == ["model-a", "model-b"] and j["count"] == 2,
              "trả đúng danh sách model")
        check(client.post("/settings/models", json={"base_url": "ftp://x"}).status_code == 400,
              "models: base_url sai scheme → 400")

        # --- /health vẫn chạy ---------------------------------------------
        h = client.get("/health")
        check(h.status_code == 200 and h.json()["version"] == "m3", "/health vẫn OK (m3)")

    print()
    if failures:
        print(f"=== SMOKE SETTINGS: FAIL ({failures} mục) ===")
        return 1
    print("=== SMOKE SETTINGS: PASS ===")
    return 0


if __name__ == "__main__":
    try:
        code = main()
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
    sys.exit(code)
