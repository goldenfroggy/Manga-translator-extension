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


class FailingProvider(FakeProvider):
    """Provider giả lỗi `fail_times` lần đầu với code/retryable cho trước."""

    def __init__(self, code="server", retryable=True, fail_times=99):
        super().__init__()
        self.code = code
        self.retryable = retryable
        self.fail_times = fail_times
        self.n = 0

    def chat(self, messages):
        from app.translate.provider import LLMError

        self.n += 1
        if self.n <= self.fail_times:
            raise LLMError(f"giả lập lỗi {self.code}", code=self.code,
                           retryable=self.retryable)
        return super().chat(messages)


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

            # ---- tự thử lại khi lỗi TẠM THỜI, dừng ngay khi lỗi CẤU HÌNH ----
            flaky = FailingProvider(code="server", retryable=True, fail_times=1)
            real_translator._provider = flaky
            jr = c.post("/pages/abc123/retranslate",
                        json={"items": [{"id": 5, "src_text": "TRY AGAIN"}]}).json()
            assert jr["engine"] == "llm" and jr["items"][0]["id"] == 5, jr
            assert flaky.n == 2, flaky.n  # lỗi 1 lần → tự thử lại thành công
            assert "error" not in jr, jr
            print("[lỗi tạm thời] tự thử lại → engine=llm OK")

            bad_model = FailingProvider(code="model", retryable=False, fail_times=99)
            real_translator._provider = bad_model
            jb2 = c.post("/pages/abc123/retranslate",
                         json={"items": [{"id": 6, "src_text": "NO MODEL"}]}).json()
            assert jb2["engine"] == "failed" and jb2["items"] == [], jb2
            assert jb2["error"]["code"] == "model", jb2
            assert jb2["error"]["retryable"] is False, jb2
            assert jb2["error"]["missing_ids"] == [6], jb2
            assert bad_model.n == 1, bad_model.n  # lỗi cấu hình → KHÔNG thử lại
            print("[model sai] dừng ngay, error.code=model retryable=False OK")

            retry_fail = FailingProvider(code="rate_limit", retryable=True, fail_times=99)
            real_translator._provider = retry_fail
            jr2 = c.post("/pages/abc123/retranslate",
                         json={"items": [{"id": 7, "src_text": "TOO MANY"}]}).json()
            assert jr2["engine"] == "failed", jr2
            assert jr2["error"]["retryable"] is True, jr2
            assert jr2["error"]["missing_ids"] == [7], jr2
            assert retry_fail.n == 2, retry_fail.n  # tối đa 2 lần/request backend
            print("[lỗi tạm thời lặp] thử 2 lần rồi error.retryable=True OK")

            real_translator._provider = fake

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

    # ---- engine.translate_error: lỗi cấu hình → retryable=False; lỗi tạm → True ----
    tr_bad = PageTranslator(Settings(llm_base_url="http://127.0.0.1:9/none",
                                     llm_api_key="k", llm_model="m", llm_timeout_s=3))
    tr_bad._provider = FailingProvider(code="model", retryable=False, fail_times=99)
    page = {"regions": [{"id": 1, "src_text": "hello model"}],
            "timing_ms": {}, "engine": {}}
    tr_bad.translate_result(page, "en")
    err = page["engine"]["translate_error"]
    assert page["engine"]["translate"] == "failed", page["engine"]
    assert err["code"] == "model" and err["retryable"] is False, err
    assert err["missing"] == 1, err
    print("[translate_error] model sai → retryable=False OK")

    tr_retry = PageTranslator(Settings(llm_base_url="http://127.0.0.1:9/none",
                                       llm_api_key="k", llm_model="m", llm_timeout_s=3))
    tr_retry._provider = FailingProvider(code="server", retryable=True, fail_times=99)
    page2 = {"regions": [{"id": 1, "src_text": "hello server"}],
             "timing_ms": {}, "engine": {}}
    tr_retry.translate_result(page2, "en")
    err2 = page2["engine"]["translate_error"]
    assert err2["retryable"] is True, err2
    print("[translate_error] lỗi server → retryable=True OK")

    # ---- phân loại lỗi HTTP: chỉ key/model mới dừng ----
    from app.translate.provider import _classify_http

    cases = [
        (401, "unauthorized", "auth", False),
        (403, "forbidden", "auth", False),
        (404, "not found", "model", False),
        (429, "rate limit", "rate_limit", True),
        (500, "boom", "server", True),
        (400, '{"error":"The model `x` does not exist"}', "model", False),
        (400, '{"error":"API key not valid"}', "auth", False),
        (400, '{"error":"bad prompt"}', "http", True),
    ]
    for status, body, want_code, want_retry in cases:
        got = _classify_http(status, body)
        assert got == (want_code, want_retry), (status, body, got)
    print("[phân loại lỗi HTTP] 401/403/404/model 400 → dừng; 429/5xx/400 → retry OK")

    print("\n=== SMOKE M3 (backend retranslate): PASS ===")


if __name__ == "__main__":
    main()
