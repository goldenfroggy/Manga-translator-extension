"""Orchestrate pipeline M1 (doc 08 M1): detect → OCR → inpaint.

DỊCH (LLM) là M2 — ở đây `vi_text` trả rỗng, `timing_ms.translate` = 0.

Nguyên tắc (doc 02 §6):
- 1 worker duy nhất, đồng bộ — dùng `threading.Lock` (FastAPI chạy endpoint
  sync trong threadpool; lock đảm bảo không 2 trang xử lý song song).
- Lỗi từng tầng không làm hỏng cả trang: OCR lỗi 1 vùng → bỏ qua vùng đó
  (`kind="ocr_low"`); inpaint lỗi → patch là crop gốc, chưa xoá chữ.

2026-11-20 (bẫy dịch): DBNet tách TỪNG DÒNG chữ thành 1 region → LLM dịch
mảnh rời ("TIME, SO" / "DISHES..." → câu vô nghĩa). Bước `_merge_line_regions`
gộp các dòng cùng bong bóng (chồng/lệch dọc nhỏ + chồng ngang) thành 1 region
TRƯỚC khi dịch/render; patch inpaint vẫn giữ theo từng dòng gốc.
"""
from __future__ import annotations

import threading
import time

import cv2
import numpy as np

from app.config import get_settings
from app.models.registry import ModelRegistry
from app.pipeline.detector import RapidOCRDetector
from app.pipeline.inpaint import _region_bg_color, inpaint_region
from app.pipeline.ocr import RapidOCREngine
from app.pipeline.types import PageResult, Region

# Phiên bản pipeline — đổi khi model/thuật toán đổi → tự vô hiệu cache (doc 02 §6)
# 2026-11-20: +merge line regions → cache cũ (chưa gộp) không được tái dùng.
# 2026-11-21: OCR rec theo lô (batch) → kết quả/cache khác bản từng-vùng.
PIPELINE_VER = "m1-rapidocr-merge-batch"

# Ngưỡng gộp dòng cùng bong bóng (đo trên trang thật 2026-11-20: dòng trong
# bong bóng thường chồng dọc 0–3px hoặc hở < 0.5 chiều cao; giữa 2 bong bóng
# khác nhau hở ≥ 1 chiều cao hoặc lệch ngang — chọn 0.7*h là cân bằng).
_MERGE_GAP_RATIO = 0.7      # hở dọc tối đa (theo median chiều cao dòng)
_MERGE_OVERLAP_RATIO = 0.35  # chồng ngang tối thiểu (theo chiều rộng nhỏ hơn;
# bong bóng vẽ tay hay lệch ~40% giữa dòng trên/dưới — 0.5 bỏ sót, 0.35 vẫn an
# toàn vì 2 bong bóng khác nhau thường không chồng ngang hoặc hở dọc lớn)


def _reading_order(regions: list[Region]) -> None:
    """Gán `order`: hàng trên→dưới, trong hàng phải→trái (thứ tự đọc manga).

    Heuristic M1 (doc 08: "nhận diện sai thứ tự đọc" = rủi ro đã biết, sẽ có
    chế độ chỉnh tay sau): gom regions theo y-center, sai số ~70% chiều cao TB.
    """
    if not regions:
        return
    heights = sorted(r.bbox[3] - r.bbox[1] for r in regions)
    tol = max(20, int(0.7 * heights[len(heights) // 2]))

    keyed = sorted(regions, key=lambda r: (r.bbox[1] + r.bbox[3]) / 2)
    rows: list[list[Region]] = [[keyed[0]]]
    row_y = (keyed[0].bbox[1] + keyed[0].bbox[3]) / 2
    for r in keyed[1:]:
        yc = (r.bbox[1] + r.bbox[3]) / 2
        if abs(yc - row_y) <= tol:
            rows[-1].append(r)
        else:
            rows.append([r])
            row_y = yc
    i = 0
    for row in rows:
        row.sort(key=lambda r: -r.bbox[0])  # phải → trái
        for r in row:
            i += 1
            r.order = i


def estimate_text_color(crop: np.ndarray) -> tuple[int, int, int]:
    """Màu chữ ≈ median của 25% pixel tối nhất trong crop (nền thường sáng hơn)."""
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY) if crop.ndim == 3 else crop
    if gray.size == 0 or crop.ndim != 3:
        return (0, 0, 0)
    thresh = np.percentile(gray, 25)
    dark = crop.reshape(-1, crop.shape[2])[gray.reshape(-1) <= thresh]
    if dark.size == 0:
        return (0, 0, 0)
    return tuple(int(v) for v in np.median(dark, axis=0))


def _median_height(regions: list[Region]) -> float:
    """Chiều cao dòng đại diện — CHẶN TRẦN 64px.

    Trang bìa/credit có box chữ dọc cao 200–400px làm median phình to → ngưỡng
    hở dọc thành khổng lồ và gộp cả trang thành 1 region (bẫy 2026-11-20).
    """
    hs = sorted(r.bbox[3] - r.bbox[1] for r in regions)
    return float(min(64, max(1, hs[len(hs) // 2])))


def _boxes_same_bubble(
    a: tuple[int, int, int, int], b: tuple[int, int, int, int], med_h: float
) -> bool:
    """2 khối chữ có khả năng cùng 1 bong bóng không.

    Điều kiện: xếp dọc liền nhau (hở ≤ 0.7×chiều cao dòng) + chồng ngang
    ≥ 35% chiều rộng nhỏ hơn. Dùng để gộp trước khi dịch; KHÔNG gộp 2 bong
    bóng cạnh nhau (không chồng ngang) hay 2 bong bóng xếp dọc cách xa.
    """
    if b[1] < a[1]:  # đảm bảo a ở trên
        a, b = b, a
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    # Chỉ gộp box dạng "dòng chữ" — loại khối chữ dọc/khối lớn (bìa, credit)
    if ay2 - ay1 > 2.2 * med_h or by2 - by1 > 2.2 * med_h:
        return False
    if by1 - ay2 > _MERGE_GAP_RATIO * med_h:
        return False
    overlap = min(ax2, bx2) - max(ax1, bx1)
    min_w = min(ax2 - ax1, bx2 - bx1)
    if min_w <= 0:
        return False
    return overlap >= _MERGE_OVERLAP_RATIO * min_w


def _group_bbox(members: list[Region]) -> tuple[int, int, int, int]:
    return (
        min(m.bbox[0] for m in members),
        min(m.bbox[1] for m in members),
        max(m.bbox[2] for m in members),
        max(m.bbox[3] for m in members),
    )


def _merge_line_regions(regions: list[Region]) -> list[Region]:
    """Gộp các region cùng bong bóng → 1 region/khối (lặp tới khi ổn định).

    - bbox = hợp các bbox thành viên; src_text = nối theo trục DỌC (trên→dưới,
      cùng hàng thì phải→trái) — KHÔNG dùng `order` toàn trang vì thứ tự đọc
      heuristic hay xen kẽ cột.
    - score = min (an toàn), kind = "ocr_low" nếu mọi thành viên rỗng text.
    - text_color = median màu thành viên (màu chữ đồng nhất trong 1 bong bóng).
    - `order` đánh lại tuần tự theo order nhỏ nhất của nhóm.
    Patch inpaint vẫn theo từng dòng gốc (không mất chi tiết xoá chữ).
    """
    if len(regions) < 2:
        return regions

    med_h = _median_height(regions)
    groups: list[list[Region]] = [[r] for r in regions]

    def group_text_len(members: list[Region]) -> int:
        return sum(len(m.src_text) for m in members)

    # Lặp: mỗi lượt gộp theo bbox của NHÓM (bong bóng nhiều dòng lệch dần
    # từng dòng — gộp từng cặp một lượt sẽ bỏ sót cặp đầu/cuối).
    for _ in range(3):
        boxes = [_group_bbox(g) for g in groups]
        n = len(groups)
        parent = list(range(n))

        def find(i: int) -> int:
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        by_top = sorted(range(n), key=lambda i: boxes[i][1])
        changed = False
        for pos, i in enumerate(by_top):
            for j in by_top[pos + 1:]:
                if boxes[j][1] - boxes[i][3] > _MERGE_GAP_RATIO * med_h:
                    break  # y1 tăng dần → hở dọc chỉ tăng, dừng sớm
                # Chặn nhóm phình quá lớn (chồng nối tiếp kiểu cột chữ dọc) —
                # 1 bong bóng thật hiếm khi > 12 dòng / 300 ký tự.
                if (len(groups[i]) + len(groups[j]) > 12
                        or group_text_len(groups[i]) + group_text_len(groups[j]) > 300):
                    continue
                if _boxes_same_bubble(boxes[i], boxes[j], med_h):
                    ri, rj = find(i), find(j)
                    if ri != rj:
                        parent[rj] = ri
                        changed = True

        if not changed:
            break
        new_groups: dict[int, list[Region]] = {}
        for i in range(n):
            new_groups.setdefault(find(i), []).extend(groups[i])
        groups = list(new_groups.values())

    merged: list[Region] = []
    for members in groups:
        if len(members) == 1:
            merged.append(members[0])
            continue
        # Thứ tự đọc trong khối: trên→dưới, cùng hàng phải→trái
        members.sort(key=lambda r: ((r.bbox[1] + r.bbox[3]) / 2, -r.bbox[0]))
        colors = [m.text_color for m in members if m.text_color is not None]
        color = (
            tuple(int(np.median([c[k] for c in colors])) for k in range(3))
            if colors else None
        )
        merged.append(Region(
            bbox=_group_bbox(members),
            polygon=None,
            mask=None,
            kind="ocr_low" if all(not m.src_text for m in members) else "speech",
            score=min(m.score for m in members),
            src_text=" ".join(m.src_text for m in members if m.src_text),
            order=min(m.order for m in members),
            text_color=color,
        ))

    merged.sort(key=lambda r: r.order)
    for i, r in enumerate(merged, start=1):
        r.order = i
    return merged


class PagePipeline:
    """Pipeline 1 trang — giữ instance detector/OCR lâu dài, 1 worker duy nhất."""

    def __init__(self, settings=None, lang_src: str = "en"):
        self.settings = settings or get_settings()
        self._lock = threading.Lock()
        self._detector: RapidOCRDetector | None = None
        self._ocr: RapidOCREngine | None = None
        self._lang = lang_src

    # Lazy load (doc 07 §3): khởi động backend không nạp model nặng nào
    def _ensure_models(self) -> None:
        if self._detector is None:
            self._detector = RapidOCRDetector(threads=self.settings.intra_op_threads)
            ModelRegistry.shared(self.settings).touch("rapidocr-det", self._detector)
        if self._ocr is None:
            self._ocr = RapidOCREngine(dst_lang=self._lang, batch_size=self.settings.ocr_batch_size)
            ModelRegistry.shared(self.settings).touch("rapidocr-rec", self._ocr)

    def _safe_ocr(self, img: np.ndarray, regions: list[Region]) -> None:
        """OCR theo lô (nhanh); nếu lô lỗi → fallback từng vùng để mất 1 vùng chứ không mất trang."""
        try:
            self._ocr.read_regions(img, regions)
        except Exception:
            for r in regions:  # lỗi 1 bong bóng → bỏ qua bong bóng đó
                try:
                    self._ocr.read_regions(img, [r])
                except Exception:
                    r.src_text = ""
                    r.score = 0.0
        for r in regions:
            if not r.src_text:
                r.kind = "ocr_low"

    def process(self, img: np.ndarray) -> PageResult:
        """Pipeline đầy đủ 1 trang (có lock — thứ tự xử lý trang tuần tự)."""
        with self._lock:
            return self._process(img)

    def _process(self, img: np.ndarray) -> PageResult:
        self._ensure_models()
        res = PageResult(
            engine={"detector": "rapidocr", "ocr": "rapidocr-rec", "inpaint": "tier1-2"}
        )

        t0 = time.perf_counter()
        regions = self._detector.detect(img)
        res.timing_ms["detect"] = round((time.perf_counter() - t0) * 1000)

        if not regions:  # trang không chữ (bìa/tranh toàn cảnh) → trả sớm (doc 07 §3b)
            res.timing_ms["ocr"] = res.timing_ms["inpaint"] = 0
            res.timing_ms["translate"] = 0
            return res

        t0 = time.perf_counter()
        self._safe_ocr(img, regions)
        res.timing_ms["ocr"] = round((time.perf_counter() - t0) * 1000)

        _reading_order(regions)

        # Inpaint + màu chữ theo từng DÒNG gốc (patch giữ chi tiết xoá chữ),
        # rồi mới gộp dòng cùng bong bóng để dịch/render cả câu.
        t0 = time.perf_counter()
        for r in regions:
            x1, y1, x2, y2 = r.bbox
            try:
                patch = inpaint_region(img, r, max_tier=2)
            except Exception:
                patch = img[y1:y2, x1:x2].copy()
            res.patches.append((r.bbox, patch))
            crop = img[y1:y2, x1:x2]
            r.text_color = estimate_text_color(crop)
        res.timing_ms["inpaint"] = round((time.perf_counter() - t0) * 1000)

        t0 = time.perf_counter()
        regions = _merge_line_regions(regions)
        for r in regions:
            r.bg_color = _region_bg_color(img, r)
        res.timing_ms["merge"] = round((time.perf_counter() - t0) * 1000)

        res.timing_ms["translate"] = 0
        res.regions = regions
        return res
