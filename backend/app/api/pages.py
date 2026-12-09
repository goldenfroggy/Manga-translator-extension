"""API /pages/process + /chapters (contract doc 02 §3).

Contract `/pages/process`:
- Request multipart: `image` (file bytes) + metadata
  (lang_src, series, chapter, page_index, image_url, hash — service worker
  tính sha256; backend tính lại nếu thiếu/không hợp lệ).
- Response: `page_id`, `size`, `regions[]`, `patches[]`, `timing_ms`.
- Cache theo `sha256 + lang_src + pipeline_ver` (doc 02 §4): có cache → trả
  ngay, patch PNG nạp lại từ đĩa rồi b64.

M2 (dịch, doc 04 §2): tầng dịch chạy SAU khi có trang (cache-trang hay mới) —
cache-trang M1 giữ nguyên (pipeline_ver = m1-rapidocr, không chứa vi_text).
Vi_text có cache riêng theo `sha256(texts) + lang + trans_ver`. LLM chưa cấu
hình (.env trống) hoặc lỗi → vi_text rỗng + engine flag, trang vẫn trả 200.

M3 (doc 02 §3): `POST /pages/{page_id}/retranslate` — dịch lại 1 vài bong bóng
(Alt+R ở extension); chỉ gọi LLM, không chạy lại OCR/inpaint, không dùng cache.
Khi LLM lỗi, response kèm `engine.translate_error` / `error` = {code, retryable}
để extension tự dịch lại (lỗi tạm thời) hoặc dừng (thiếu key/model không hợp lệ).
"""
from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path

import cv2
import numpy as np
from fastapi import APIRouter, Depends, File, Form
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from app.config import Settings, get_settings
from app.db import get_or_create_chapter, get_page, put_page
from app.pipeline.orchestrate import PIPELINE_VER, PagePipeline
from app.pipeline.types import PageResult, Region
from app.translate.translator import PageTranslator

router = APIRouter()

_pipeline = PagePipeline()
_translator = PageTranslator()


def reset_translator() -> None:
    """Tạo lại PageTranslator sau khi đổi provider/model (PUT /settings).

    PageTranslator giữ settings + provider tại lúc khởi tạo; không tạo lại thì
    lần dịch sau vẫn dùng model cũ.
    """
    global _translator
    _translator = PageTranslator()


class _ChapterReq(BaseModel):
    series: str
    chapter: str | None = None
    url: str | None = None


class _RetranslateItem(BaseModel):
    id: int
    src_text: str


class _RetranslateReq(BaseModel):
    """Body cho `POST /pages/{page_id}/retranslate` (doc 02 §3).

    `items`: các bong bóng cần dịch lại (id + text gốc OCR).
    `context`: (tuỳ chọn) text các bong bóng khác trên trang — chỉ để LLM hiểu
    ngữ cảnh, không dịch. Extension gửi tối đa ~10 câu gần nhất.
    """

    items: list[_RetranslateItem]
    lang_src: str = "en"
    context: list[str] | None = None


def _decode_image(data: bytes) -> np.ndarray:
    """Decode ảnh từ bytes — không dùng cv2.imread (tên file Unicode, doc AGENTS)."""
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return None
    return img


def _bgr_to_hex(bgr) -> str | None:
    if bgr is None:
        return None
    b, g, r = [max(0, min(255, int(v))) for v in bgr]
    return f"#{r:02x}{g:02x}{b:02x}"


def _region_to_json(r: Region) -> dict:
    x1, y1, x2, y2 = r.bbox
    return {
        "id": r.order,
        "order": r.order,
        "bbox": [x1, y1, x2, y2],
        "polygon": r.polygon,
        "src_text": r.src_text,
        "vi_text": r.vi_text,  # M2 mới điền
        "kind": "ocr_low" if not r.src_text else r.kind,
        "score": round(r.score, 4),
        "text_color": _bgr_to_hex(r.text_color),
        "bg_color": _bgr_to_hex(r.bg_color),
        "engine": "rapidocr-rec",
    }


def _result_to_response(page_id: str, img_shape, res: PageResult) -> dict:
    """PageResult → JSON đúng dạng ví dụ doc 02 §3."""
    h, w = img_shape[:2]
    patches = []
    for (bx1, by1, bx2, by2), patch in res.patches:
        ok, buf = cv2.imencode(".png", patch)
        patches.append({
            "bbox": [bx1, by1, bx2, by2],
            # lỗi encode hiếm → chuỗi rỗng, extension tự dùng bbox nền trắng
            "png_b64": base64.b64encode(buf.tobytes()).decode() if ok else "",
        })
    return {
        "page_id": page_id,
        "pipeline_ver": PIPELINE_VER,
        "size": [w, h],
        "regions": [_region_to_json(r) for r in res.regions],
        "patches": patches,
        "timing_ms": res.timing_ms,
        "engine": res.engine,
    }


def _resolve_patch_dir(settings: Settings, cached: dict) -> Path:
    """patches_dir trong DB (path tương đối, hoặc tuyệt đối của bản cũ) → Path thật.

    Trích phần sau 'cache/' để DB copy giữa máy nào (Windows/WSL) cũng resolve
    về đúng layout `cache/pages/{hash16}/` — bẫy 2026-11-08: path tuyệt đối
    khiến cache-hit máy khác trả patch rỗng.
    """
    raw = cached["patches_dir"].replace("\\", "/")
    if "cache/" in raw:
        raw = raw.split("cache/")[-1]
    return settings.cache_dir / raw


def _load_from_cache(page_id: str, result: dict, cache_dir: Path) -> dict:
    """Nạp patch PNG từ đĩa → b64. Không file nào đọc được → coi như cache hư."""
    ok = 0
    for p in result.get("patches", []):
        f = cache_dir / Path(p["file"]).name
        if f.exists():
            p["png_b64"] = base64.b64encode(f.read_bytes()).decode()
            ok += 1
        else:
            p["png_b64"] = ""
        p.pop("file", None)
    if result.get("patches") and not ok:
        raise KeyError("cache-hư")  # endpoint đón → chạy lại pipeline
    return {**result, "page_id": page_id, "cached": True}


def _store_patches(result: dict, patches_dir: Path, patches_dir_rel: str) -> None:
    """Lưu patch PNG ra đĩa; result chỉ giữ path TƯƠNG ĐỐI (repo/máy nào cũng đọc được)."""
    patches_dir.mkdir(parents=True, exist_ok=True)
    for i, p in enumerate(result["patches"]):
        f = patches_dir / f"patch-{i}.png"
        f.write_bytes(base64.b64decode(p["png_b64"]))
        p["file"] = f"{patches_dir_rel}/patch-{i}.png"
        del p["png_b64"]


@router.post("/pages/process")
def process_page(
    image: bytes = File(...),
    lang_src: str = Form("en"),
    hash_client: str | None = Form(None, alias="hash"),
    series: str | None = Form(None),
    chapter: str | None = Form(None),
    page_index: int | None = Form(None),
    image_url: str | None = Form(None),
    settings: Settings = Depends(get_settings),
):
    img = _decode_image(image)
    if img is None:
        return JSONResponse(status_code=400,
                            content={"error": "Ảnh không decode được (png/jpg/webp?)"})

    page_id = hashlib.sha256(image).hexdigest()

    cached = get_page(page_id, lang_src, PIPELINE_VER)
    result: dict
    if cached is not None:
        try:
            result = _load_from_cache(page_id, cached["result"],
                                      _resolve_patch_dir(settings, cached))
        except KeyError:  # cache hư (file patch mất) → chạy lại như miss
            result = _pipeline_response(page_id, img, settings, lang_src)
    else:
        result = _pipeline_response(page_id, img, settings, lang_src)

    # Tầng dịch (M2, doc 04 §2): sau khi có trang — cả cache-trang lẫn vừa pipeline
    _translator.translate_result(result, lang_src)
    return result


def _pipeline_response(page_id: str, img: np.ndarray, settings: Settings, lang_src: str) -> dict:
    """Chạy pipeline M1 + cache trang; trả dict JSON (chưa có vi_text)."""
    res = _pipeline.process(img)
    result = _result_to_response(page_id, img.shape, res)

    # Cache (doc 02 §4): patch PNG ra đĩa, DB chỉ giữ path tương đối
    rel = f"pages/{page_id[:16]}"
    _store_patches(result, settings.cache_dir / rel, rel)
    put_page(page_id, lang_src, PIPELINE_VER, result, rel)

    # Trả về b64 — nạp lại từ đĩa (cùng code path với cache hit để tự kiểm chứng)
    return _load_from_cache(page_id, result, settings.cache_dir / rel)


@router.post("/pages/{page_id}/retranslate")
def retranslate_page(page_id: str, req: _RetranslateReq):
    """Dịch lại 1 vài bong bóng (M3, doc 02 §3 / doc 06 §4 Alt+R).

    Không chạy lại OCR/inpaint — chỉ gọi LLM cho đúng các `src_text` gửi lên.
    `page_id` chỉ để log/đối chiếu; text do client gửi (đã có từ kết quả
    `/pages/process`). LLM chưa cấu hình/lỗi → 200 với `items` rỗng + `engine`
    flag, để extension báo lỗi thân thiện thay vì trang chết.
    """
    srcs = [{"id": it.id, "src": it.src_text} for it in req.items if it.src_text.strip()]
    if not srcs:
        return {"page_id": page_id, "items": [], "engine": "none"}
    if not _translator.configured:
        return {"page_id": page_id, "items": [], "engine": "off"}

    ctx = [c for c in (req.context or []) if c and c.strip()][:12]
    items, info = _translator.retranslate_ex(srcs, req.lang_src, context=ctx or None)
    out = {
        "page_id": page_id,
        "items": [{"id": int(k), "vi": v} for k, v in items.items()],
        "engine": "llm" if items else "failed",
    }
    # Bong bóng chưa dịch được → trả lỗi có cấu trúc để extension biết có nên
    # tự gọi lại (retryable) hay dừng (thiếu key/model không hợp lệ).
    missing_ids = [it.id for it in req.items
                   if it.src_text.strip() and str(it.id) not in items]
    if missing_ids:
        err = info or {
            "code": "incomplete",
            "retryable": True,
            "message": "LLM không trả bản dịch",
        }
        err["missing_ids"] = missing_ids
        out["error"] = err
    return out


@router.post("/chapters")
def chapters(req: _ChapterReq):
    return {"chapter_id": get_or_create_chapter(req.series, req.chapter, req.url)}
