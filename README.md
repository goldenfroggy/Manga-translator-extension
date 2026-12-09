# Manga Translator Extension — Dịch manga EN/JA → VI
Extension Chrome + backend Python chạy local (OCR/inpaint không rời máy, chỉ text gửi LLM).

## Chạy backend (KHÔNG cần cài Python)

1. Copy cả repo sang máy (kèm `testset/en/` nếu muốn benchmark).
2. Chạy `setup-backend.bat` — tự tải Python 3.11 local (~11MB) về `backend\runtime\` và cài deps (~100MB, cần mạng).
3. Chạy `start-backend.bat` — server tại `http://127.0.0.1:8791/health`.
4. Tải model: `backend\runtime\python.exe scripts\download_models.py` (~95MB, chỉ cần cho mode "chất lượng cao").
5. Benchmark: `run-benchmark.bat --testset testset\en --limit 20`.

## Cấu hình dịch (LLM)

Tạo `backend\.env` (mẫu: `backend\.env.example`) và điền khoá API — **khoá chỉ nằm ở backend, extension không lưu khoá**:

```
MANGA_LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
MANGA_LLM_MODEL=gemini-3.5-flash
MANGA_LLM_API_KEY=...
```

Không có key: OCR/inpaint vẫn chạy (ảnh sạch chữ gốc), chỉ không có bản dịch; `/health` báo `llm.configured=false`.

**Đổi provider/model/API key ngay trong extension:** mở **Cài đặt → Dịch (LLM)**:
- Chọn Gemini / OpenRouter / DeepSeek / Tùy chỉnh, sửa Base URL + model rồi **Lưu cấu hình LLM**.
- Nhập **API key** (ô ẩn ký tự) → **Lưu key**; key được ghi vào `backend/data/secrets.json`
  (gitignored, không trả lại qua API), **không lưu trong extension / không sync Chrome**.
  Nút **Xoá key** quay lại key trong `backend/.env`.
- Bấm **Lấy model** để tải danh sách model từ provider; ô Model là combo box vừa chọn vừa gõ tự do.

Cấu hình provider/model ghi vào `backend/data/settings.json` (đè lên `.env`, áp dụng ngay,
không cần restart backend); nút **Dùng lại backend/.env** xoá ghi đè.

## Cài extension (Chrome/Edge, MV3)

1. `cd extension` → `npm install` → `npm run build` (ra `extension/dist/`).
2. Mở `chrome://extensions` → bật **Developer mode** → **Load unpacked** → chọn `extension/dist`.
3. Mở trang truyện, bấm icon extension:
   - **Công tắc Đang bật / Đang tắt** ở trên cùng để bật/tắt toàn bộ extension (tắt = xoá overlay, dừng dịch).
   - **Dịch trang này** để dịch; **Tự dịch ảnh khi cuộn** cho webtoon/lazy-load.
   - Bấm **Cài đặt** để đổi URL/port backend, **provider/model/API key LLM**, font chữ Việt, ngôn ngữ nguồn, ngưỡng nhận diện ảnh, **phím tắt**.
4. Phím tắt trên trang (mặc định, sửa được ở **Cài đặt → Phím tắt**): giữ **Alt** = xem bản gốc;
   **Alt+T** = ẩn/hiện bản dịch; click một bong bóng (hoặc trỏ chuột) rồi **Alt+R** = dịch lại bong bóng đó.
   Tổ hợp tự đặt phải có ít nhất một phím Ctrl/Alt/Shift/Meta (hoặc F1–F12).
5. **Tự dịch lại khi LLM lỗi tạm thời**: nếu provider lỗi mạng/429/5xx hoặc trả thiếu bản dịch,
   extension tự gọi dịch lại các bong bóng còn trống (3s → 8s → 20s → 60s, tối đa 4 lần).
   Chỉ **dừng** khi lỗi cấu hình: thiếu API key, key sai (401/403) hoặc model không hợp lệ
   (404/400 báo model không tồn tại) — khi đó sửa key/model trong Cài đặt rồi tải lại trang.

Backend phải chạy trước; extension báo lỗi kèm hướng dẫn khi backend tắt hoặc sai port.

