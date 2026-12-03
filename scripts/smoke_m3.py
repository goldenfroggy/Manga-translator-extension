#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Smoke test M3 (phần backend): `POST /pages/{id}/retranslate` — dịch lại 1 bong bóng.

Dùng TestClient (không cần server) + provider LLM GIẢ nên chạy offline, không
tốn quota. Kiểm:
- `/health` version m3.
- retranslate: đúng id, có gửi [NGỮ_CẢNH_TRANG], chỉ 1 id trong [TRANG_HIỆN_TẠI],
  không đọc/ghi cache trang.
- items rỗng → engine=none; LLM chưa cấu hình → engine=off (200, không chết).
- `/pages/process` vẫn chạy như M2 (hồi quy).
Chạy:  backend\\.venv\\Scripts\\python.exe scripts\\smoke_m3.py
"""
import json
import pathlib
import sys

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "backend"))

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

try:
    import cv2
    import multipart  # noqa: F401
    from fastapi.testclient import TestClient
except ModuleNotFoundError as exc:
    print(f"[LỖI DEPS] Thiếu {exc.name} — chạy lại setup-backend.bat")
    sys.exit(1)


class FakeProvider:
    """Provider LLM giả: trả đúng schema, ghi lại prompt để assert."""

    configured = True

    def __init__(self):
        self.calls: list[list[dict]] = []

    def chat(self, messages):
        self.calls.append(messages)
        user = messages[-1]["content"]
        block = user.split("[TRANG_HIỆN_TẠI]", 1)[-1]
        items = []
        for line in block.strip().splitlines():
            line = line.strip()
            if ":" not in line:
                continue
            sid, src = line.split(":", 1)
            items.append({"id": int(sid.strip()), "vi": f"VI{src.strip()}"})
        return json.dumps({"items": items}, ensure_ascii=False)


def make_page() -> np.ndarray:
    img = np.full((1200, 800, 3), (255, 255, 255), np.uint8)
    cv2.ellipse(img, (400, 200), (260, 90), 0, 0, 360, (255, 255, 255), -1)
    cv2.putText(img, "I WON'T LET YOU HURT HER!", (150, 210),
                cv2.FONT_HERSHEY_SIMPLEX, 0.9, 0, 2)
    return img


def main() -> None:
    from app.api import pages as pages_api
    from app.api.app import app
    from app.config import Settings
    from app.translate.translator import PageTranslator

    fake = FakeProvider()
    real_translator = pages_api._translator
    real_provider = real_translator._provider
    real_translator._provider = fake

    try:
        with TestClient(app) as c:
            h = c.get("/health").json()
            print("HEALTH:", json.dumps({k: h[k] for k in ("status", "version")}))
            assert h["status"] == "ok" and h["version"] == "m3", h

            # ---- retranslate 1 bong bóng + ngữ cảnh trang ----
            body = {
                "items": [{"id": 3, "src_text": "STAY BACK!"}],
                "lang_src": "en",
                "context": ["I WON'T LET YOU HURT HER!", "Is she crying?"],
            }
            r = c.post("/pages/abc123/retranslate", json=body)
            j = r.json()
            print("\n[retranslate]", r.status_code, json.dumps(j, ensure_ascii=False))
            assert r.status_code == 200, (r.status_code, r.text[:400])
            assert j["page_id"] == "abc123"
            assert j["engine"] == "llm"
            assert [it["id"] for it in j["items"]] == [3], j
            assert j["items"][0]["vi"].startswith("VI"), j

            # Prompt phải có ngữ cảnh + chỉ đúng 1 dòng cần dịch
            user = fake.calls[-1][-1]["content"]
            assert "[NGỮ_CẢNH_TRANG]" in user, user
            assert "I WON'T LET YOU HURT HER!" in user and "Is she crying?" in user, user
            active = user.split("[TRANG_HIỆN_TẠI]", 1)[1].strip().splitlines()
            assert len(active) == 1 and active[0].startswith("3:"), active
            print("   → đúng 1 id cần dịch, có ngữ cảnh trang OK")

            # ---- không ghi cache trang: gọi lại phải gọi LLM lần nữa ----
            n_before = len(fake.calls)
            c.post("/pages/abc123/retranslate", json=body)
            assert len(fake.calls) == n_before + 1, "retranslate không được đọc cache"
            print("   → gọi lại = gọi LLM mới (không cache) OK")

            # ---- items rỗng / text trắng → engine none, không gọi LLM ----
            n_before = len(fake.calls)
            j2 = c.post("/pages/abc123/retranslate",
                        json={"items": [{"id": 1, "src_text": "   "}]}).json()
            assert j2["engine"] == "none" and j2["items"] == [], j2
            assert len(fake.calls) == n_before
            print("[items rỗng] engine=none, không gọi LLM OK")

            # ---- hồi quy: /pages/process vẫn chạy ----
            ok, buf = cv2.imencode(".png", make_page())
            assert ok
            rp = c.post("/pages/process",
                        files={"image": ("page.png", buf.tobytes(), "image/png")},
                        data={"lang_src": "en"})
            jp = rp.json()
            assert rp.status_code == 200, (rp.status_code, rp.text[:400])
            assert len(jp["regions"]) >= 1 and len(jp["patches"]) >= 1, jp.keys()
            # "llm" lần đầu / "cache" nếu cùng text đã dịch ở lần chạy trước
            assert jp["engine"]["translate"] in ("llm", "cache"), jp["engine"]
            print(f"[pages/process] {len(jp['regions'])} vùng, "
                  f"{len(jp['patches'])} patch, translate={jp['engine']['translate']} OK")

        # ---- LLM chưa cấu hình → engine=off (200) ----
        pages_api._translator = PageTranslator(
            Settings(llm_api_key="", llm_base_url="", llm_model=""))
        with TestClient(app) as c:
            j3 = c.post("/pages/abc123/retranslate",
                        json={"items": [{"id": 1, "src_text": "hello"}]}).json()
            assert j3["engine"] == "off" and j3["items"] == [], j3
            print("[chưa cấu hình LLM] engine=off OK")
    finally:
        pages_api._translator = real_translator
        real_translator._provider = real_provider

    print("\n=== SMOKE M3 (backend retranslate): PASS ===")


if __name__ == "__main__":
    main()
