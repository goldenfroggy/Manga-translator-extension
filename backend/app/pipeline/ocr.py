"""OCR (doc 03 §4). RapidOCR, CHẾ ĐỘ REC-ONLY vùng đã detect.

QUAN TRỌNG (verified bằng experiment 08/11): RapidOCR corrupt state — sau khi
gọi detection (use_rec=False), rec-only trên CÙNG instance trả rỗng. Vì vậy
class này giữ instance riêng chỉ cho recognition. Muốn detection full page,
dùng RapidOCRDetector (detector.py) — instance khác.

Quy trình: crop -> phóng x2 nếu chữ nhỏ -> xám + tương phản -> rec.

2026-11-21 (tối ưu máy đích): rec THEO LÔ qua `engine.recognize_txt(list)` —
máy đích i3 đo 105ms/vùng khi gọi từng crop một (4.8s/trang TB, worst 12.5s >>
ngưỡng doc 07). Gom lô + sắp theo tỉ lệ rộng/cao (giảm padding tới max_wh_ratio
của lô) để tận dụng batch của TextRecognizer (rec_batch_num).
"""
from __future__ import annotations

import numpy as np

from app.pipeline.types import Region

# Số crop gửi 1 lần vào recognize_txt (tự chia tiếp theo rec_batch_num bên trong).
# Đo máy dev 2026-11-21 (page15, 123 vùng): 1→2999ms, 8→2614, 16→2913, 32→2684;
# máy đích i3 gọi từng vùng tốn 73–143ms/vùng nên gom lô lời hơn (đổi qua .env).
_BATCH_SIZE = 16


class RapidOCREngine:
    name = "rapidocr-rec"

    def __init__(self, dst_lang: str = "en", batch_size: int = _BATCH_SIZE):
        from rapidocr import RapidOCR

        self.lang = dst_lang
        self.batch_size = max(1, batch_size)
        # Instance RIÊNG chỉ cho recognition (state corruption, xem docstring)
        self.engine = RapidOCR()

    def _prepare_crop(self, crop: np.ndarray) -> np.ndarray:
        h, w = crop.shape[:2]
        if h < 24 or w < 24:  # chữ nhỏ: phóng x2 như doc 03
            crop = cv2_resize(crop, (w * 2, max(1, h * 2)))
        gray = _clahe(cv2_gray(crop))
        # API batch recognize_txt KHÔNG tự convert: phải 3 kênh (model rec 3x48x320)
        import cv2

        return cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR)

    def read_regions(self, img: np.ndarray, regions: list[Region]) -> list[Region]:
        H, W = img.shape[:2]
        prepared: list[tuple[Region, np.ndarray]] = []
        for r in regions:
            x1, y1, x2, y2 = r.bbox
            pad = max(2, (y2 - y1) // 10)  # lề nhỏ tránh cắt mép chữ
            crop = img[max(0, y1 - pad):min(H, y2 + pad), max(0, x1 - pad):min(W, x2 + pad)]
            if crop.size == 0:
                continue
            prepared.append((r, self._prepare_crop(crop)))
        if not prepared:
            return regions

        # Cùng tỉ lệ rộng/cao vào 1 lô -> padding ít (batch chuẩn hoá theo max_wh_ratio)
        prepared.sort(key=lambda p: p[1].shape[1] / max(1, p[1].shape[0]))

        for i in range(0, len(prepared), self.batch_size):
            chunk = prepared[i:i + self.batch_size]
            out = self.engine.recognize_txt([c for _, c in chunk])
            txts = list(out.txts or [])
            scores = list(out.scores or [])
            for (r, _), txt, score in zip(chunk, txts, scores):
                # chữ comic in hoa dễ nhầm I/l/1 — để LLM sửa lỗi hiển nhiên ở bước dịch (doc 03 §4)
                r.src_text = (txt or "").strip()
                r.score = float(score) if score is not None else 0.0
        return regions


def cv2_resize(img, size):
    import cv2

    return cv2.resize(img, size, interpolation=cv2.INTER_CUBIC)


def cv2_gray(img):
    import cv2

    return cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img


def _clahe(gray):
    import cv2

    return cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(gray)
