// content.ts — chạy trong trang: tìm ảnh truyện, vẽ overlay, dịch theo cuộn.
//
// Luồng (doc 02 §2 / doc 06 §3–§5):
//   1. Quét <img> đủ lớn → gắn id ổn định + IntersectionObserver.
//   2. "Dịch trang này" (popup) → dịch N ảnh đầu; "Tự dịch khi cuộn" (options)
//      → ảnh vào gần viewport tự xếp hàng dịch.
//   3. Mỗi ảnh: lấy bytes (page context) → service worker → backend
//      → vẽ patch sạch + chữ Việt.
//   4. Giữ phím cấu hình (mặc định Alt) = xem gốc; phím tắt ẩn/hiện bản dịch và
//      dịch lại bong bóng đang trỏ/đang chọn (click để chọn) sửa được ở Cài đặt.
//
// Mọi lời gọi backend đi qua service worker (content script bị CORS/mixed-content).

import {
  DEFAULTS,
  MtaSettings,
  isHoldKey,
  loadSettings,
  matchShortcut,
  onSettingsChanged,
  parseShortcut,
} from "./settings";

console.log("Manga Translator Content Script loaded");

interface RegionResult {
  id: number;
  order: number;
  bbox: [number, number, number, number];
  src_text: string;
  vi_text: string;
  kind: string;
  score: number;
  text_color: string | null;
  bg_color: string | null;
}

interface PageResult {
  page_id: string;
  size: [number, number];
  regions: RegionResult[];
  patches: { bbox: [number, number, number, number]; png_b64: string }[];
  timing_ms: Record<string, number>;
  engine: any;
  cached?: boolean;
}

interface ApiError {
  code: string;
  message: string;
  hint?: string;
}

/** Lỗi tầng dịch do backend trả trong `engine.translate_error` / `error`. */
interface TranslateErrorInfo {
  code?: string;
  retryable?: boolean;
  message?: string;
  missing?: number;
  missing_ids?: number[];
}

type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

type EntryStatus = "idle" | "queued" | "processing" | "done" | "error";

interface Entry {
  id: string;
  img: HTMLImageElement;
  /** src lúc tạo entry — site đổi src (lazy-load/recycle) → coi như ảnh mới. */
  src: string;
  status: EntryStatus;
  result?: PageResult;
  layer?: HTMLDivElement;
  regionEls: Map<number, HTMLDivElement>;
  selectedId?: number;
  lastError?: ApiError;
  retryAt?: number;
  /** Vào hàng đợi do tự cuộn (hiện toast tiến trình) thay vì do popup. */
  auto?: boolean;
  /** Lịch tự dịch lại các bong bóng LLM chưa dịch được (chỉ lỗi tạm thời). */
  autoRetry?: { attempts: number; timer?: number };
}

const MAX_PER_RUN = 10; // số ảnh "Dịch trang này" xử lý mỗi lần (doc 06 §3)
const RETRY_COOLDOWN_MS = 30_000; // backend tắt → đợi rồi mới thử lại
const PATCH_MIN_COVER = 0.3; // tỉ lệ bbox có patch → không tô nền (bẫy 2026-11-23)
// LLM báo lỗi tạm thời (mạng/429/5xx/thiếu JSON) → tự gọi retranslate lại.
// Lỗi cấu hình (thiếu key, key sai, model không hợp lệ) → DỪNG ngay.
const AUTO_RETRY_DELAYS_MS = [3000, 8000, 20000, 60000];

let settings: MtaSettings = { ...DEFAULTS };
let toggleShortcut = parseShortcut(settings.shortcuts.toggle)!;
let retranslateShortcut = parseShortcut(settings.shortcuts.retranslate)!;

/** Nạp lại phím tắt sau khi settings đổi (options lưu). */
function applyShortcuts(s: MtaSettings): void {
  toggleShortcut = parseShortcut(s.shortcuts.toggle) ?? parseShortcut(DEFAULTS.shortcuts.toggle)!;
  retranslateShortcut =
    parseShortcut(s.shortcuts.retranslate) ?? parseShortcut(DEFAULTS.shortcuts.retranslate)!;
}

const entries = new Map<string, Entry>();
const imgToId = new WeakMap<HTMLImageElement, string>();
let seq = 0;

const queue: Entry[] = [];
let pumping = false;
let backendDownUntil = 0;
let overlaysHidden = false;
let hovered: { entry: Entry; id: number } | null = null;
let sessionIds: string[] = [];

// ===== Quét ảnh =====
function qualifies(img: HTMLImageElement): boolean {
  if (!settings.enabled) return false;
  if (!img.isConnected) return false;
  const r = img.getBoundingClientRect();
  if (r.width < settings.minWidth || r.height < settings.minHeight) return false;
  return img.complete && img.naturalWidth > 0; // ảnh thật đã nạp (lazy-load bỏ qua)
}

function scanImages(): void {
  if (!settings.enabled) return;
  for (const img of Array.from(document.querySelectorAll("img"))) {
    if (!qualifies(img)) continue;
    const src = img.currentSrc || img.src;
    const known = imgToId.get(img);
    if (known) {
      // Cùng <img> nhưng đổi ảnh (lazy-load thật/recycle) → reset entry
      const e = entries.get(known);
      if (e && e.src !== src) {
        e.src = src;
        e.result = undefined;
        e.status = "idle";
        e.lastError = undefined;
        cancelAutoRetry(e);
        e.layer?.remove();
        e.layer = undefined;
        e.regionEls.clear();
        e.selectedId = undefined;
      }
      continue;
    }
    const id = `mta-${++seq}`;
    imgToId.set(img, id);
    const entry: Entry = { id, img, src, status: "idle", regionEls: new Map() };
    entries.set(id, entry);
    intersection.observe(img);
    resizeObs.observe(img);
  }
  // Dọn entry của ảnh đã bị trang gỡ (webtoon cuộn vô hạn)
  for (const [id, e] of entries) {
    if (!e.img.isConnected) {
      intersection.unobserve(e.img);
      resizeObs.unobserve(e.img);
      cancelAutoRetry(e);
      e.layer?.remove();
      entries.delete(id);
    }
  }
}

let scanTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleScan(delay = 400): void {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(scanImages, delay);
}

// Ảnh lười nạp: DOM đổi (thêm ảnh) hoặc src/srcset đổi (nạp xong)
const mutations = new MutationObserver(() => scheduleScan());
mutations.observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["src", "srcset"],
});
document.addEventListener("load", (ev) => {
  if (ev.target instanceof HTMLImageElement) scheduleScan(200);
}, true);

// ===== Hàng đợi dịch (1 worker — backend cũng 1 worker, doc 07 §2) =====
function retryable(e: Entry): boolean {
  if (e.status === "idle" || e.status === "queued" || e.status === "processing") return true;
  if (e.status === "done") return false;
  // lỗi backend tắt/timeout → cho thử lại sau cooldown
  return !!e.lastError && (e.lastError.code === "backend_off" || e.lastError.code === "timeout")
    && Date.now() >= (e.retryAt ?? 0);
}

function enqueue(entry: Entry, auto = false): void {
  if (!settings.enabled) return;
  if (!retryable(entry)) return;
  if (entry.status === "queued" || entry.status === "processing") return;
  if (Date.now() < backendDownUntil) return;
  entry.status = "queued";
  entry.auto = auto;
  queue.push(entry);
  void pump();
}

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length) {
      if (!settings.enabled) {
        queue.length = 0;
        break;
      }
      const entry = queue.shift()!;
      if (!entry.img.isConnected) {
        entry.status = "idle";
        continue;
      }
      await translateEntry(entry);
    }
  } finally {
    pumping = false;
  }
}

async function translateEntry(entry: Entry): Promise<void> {
  if (!settings.enabled) {
    entry.status = "idle";
    return;
  }
  entry.status = "processing";
  entry.lastError = undefined;
  cancelAutoRetry(entry);
  if (entry.auto) toast("Đang dịch ảnh khi cuộn…", "info", 2500);

  try {
    const payload = await imagePayload(entry.img);
    const resp = await sendMessage<ApiResult<PageResult>>({
      action: "processImage",
      ...payload,
      langSrc: settings.langSrc,
      imageUrl: entry.img.currentSrc || entry.img.src,
    });
    if (!settings.enabled) {
      entry.status = "idle";
      return;
    }
    if (!resp) {
      entry.status = "error";
      entry.lastError = { code: "orphan", message: "Extension vừa được nạp lại", hint: "F5 trang này rồi thử lại." };
      toastError(entry.lastError);
      return;
    }
    if (!resp.ok) {
      entry.status = "error";
      entry.lastError = resp.error;
      if (resp.error.code === "backend_off" || resp.error.code === "timeout") {
        backendDownUntil = Date.now() + RETRY_COOLDOWN_MS;
        entry.retryAt = backendDownUntil;
      }
      toastError(resp.error);
      return;
    }
    entry.result = resp.data;
    entry.status = "done";
    try {
      renderOverlay(entry);
    } catch (e) {
      // Vẽ lỗi KHÔNG được coi là dịch lỗi (kết quả backend vẫn dùng được)
      console.warn("renderOverlay lỗi:", e);
    }
    const nVi = resp.data.regions.filter((r) => r.vi_text).length;
    if (nVi && entry.auto) toast(`Đã dịch ảnh (${nVi} bong bóng).`, "info", 2500);
    if (!resp.data.regions.length) {
      if (entry.auto) toast("Ảnh không có chữ để dịch.", "info", 2500);
      return;
    }
    const missing = missingRegions(entry);
    if (missing.length) handleUntranslated(entry, missing);
  } catch (e: any) {
    entry.status = "error";
    entry.lastError = { code: "image", message: "Không lấy được dữ liệu ảnh", hint: String(e?.message || e) };
    toastError(entry.lastError);
  }
}

/** Bytes ảnh: ưu tiên fetch trong page (blob URL, CDN có CORS); lỗi → nhờ SW tải. */
async function imagePayload(img: HTMLImageElement): Promise<{ imageData?: string; imageUrl?: string }> {
  try {
    return { imageData: await getBase64FromImage(img) };
  } catch (e) {
    console.warn("fetch ảnh trong page lỗi → nhờ service worker tải:", e);
    return { imageUrl: img.currentSrc || img.src };
  }
}

// ===== Observer =====
const intersection = new IntersectionObserver(
  (list) => {
    if (!settings.enabled) return;
    for (const item of list) {
      if (!item.isIntersecting) continue;
      const id = imgToId.get(item.target as HTMLImageElement);
      const entry = id ? entries.get(id) : undefined;
      if (!entry) continue;
      if (settings.autoTranslate) enqueue(entry, true);
    }
  },
  { rootMargin: "400px 0px" }
);

const resizeObs = new ResizeObserver((list) => {
  for (const item of list) {
    const id = imgToId.get(item.target as HTMLImageElement);
    const entry = id ? entries.get(id) : undefined;
    if (entry?.status === "done" && entry.result) scheduleRerender(entry);
  }
});

const rerenderTimers = new Map<string, ReturnType<typeof setTimeout>>();
function scheduleRerender(entry: Entry): void {
  const old = rerenderTimers.get(entry.id);
  if (old) clearTimeout(old);
  rerenderTimers.set(
    entry.id,
    setTimeout(() => {
      rerenderTimers.delete(entry.id);
      if (entry.img.isConnected && entry.result) renderOverlay(entry);
    }, 200)
  );
}

window.addEventListener("resize", () => {
  for (const e of entries.values()) if (e.status === "done" && e.result) scheduleRerender(e);
});

// ===== Overlay (doc 06 §4): patch sạch trước, rồi chữ Việt =====
function renderOverlay(entry: Entry): void {
  if (!settings.enabled) return;
  const { img, result } = entry;
  if (!result || !img.isConnected) return;

  // Bọc ẢNH (hoặc <picture> chứa nó — không đút div vào giữa picture, làm hỏng
  // srcset) trong wrapper relative; idempotent.
  const anchor: HTMLElement =
    img.parentElement?.tagName === "PICTURE" ? img.parentElement : img;
  let wrapper = anchor.parentElement;
  if (!wrapper || !wrapper.dataset.mtaWrapper) {
    wrapper = document.createElement("div");
    wrapper.dataset.mtaWrapper = "1";
    wrapper.style.position = "relative";
    anchor.parentNode?.insertBefore(wrapper, anchor);
    wrapper.appendChild(anchor);
  }

  entry.layer?.remove();
  entry.regionEls.clear();

  const [origW, origH] = result.size;
  const sx = img.clientWidth / origW;
  const sy = img.clientHeight / origH;

  // Neo layer đúng vị trí/kích thước ẢNH trong wrapper (wrapper có thể rộng
  // hơn ảnh khi ảnh căn giữa → 100% sẽ lệch; dùng offsetLeft/clientWidth).
  const layer = document.createElement("div");
  layer.className = "mta-layer";
  layer.style.cssText =
    `position:absolute;left:${img.offsetLeft}px;top:${img.offsetTop}px;` +
    `width:${img.clientWidth}px;height:${img.clientHeight}px;` +
    "pointer-events:none;overflow:hidden;";
  if (overlaysHidden) layer.style.visibility = "hidden";
  wrapper.appendChild(layer);
  entry.layer = layer;

  // 1. Patch sạch đè lên vùng chữ gốc — TRỪ vùng không có bản dịch (LLM tắt/lỗi):
  // xoá chữ gốc mà không thay gì sẽ để bong bóng trống, tệ hơn giữ nguyên.
  const untranslated = result.regions.filter((r) => !r.vi_text);
  for (const patch of result.patches) {
    if (coveredByUntranslated(patch.bbox, untranslated) >= 0.6) continue;
    const [x1, y1, x2, y2] = patch.bbox;
    const el = document.createElement("div");
    el.style.position = "absolute";
    el.style.left = `${x1 * sx}px`;
    el.style.top = `${y1 * sy}px`;
    el.style.width = `${(x2 - x1) * sx}px`;
    el.style.height = `${(y2 - y1) * sy}px`;
    el.style.backgroundSize = "100% 100%";
    el.style.backgroundImage = patch.png_b64
      ? `url(data:image/png;base64,${patch.png_b64})`
      : "none";
    if (!patch.png_b64) el.style.background = "#fff";
    layer.appendChild(el);
  }

  // 2. Chữ Việt đè lên patch
  for (const region of result.regions) {
    if (!region.vi_text) continue;
    const [x1, y1, x2, y2] = region.bbox;
    const el = document.createElement("div");
    el.style.position = "absolute";
    el.style.left = `${x1 * sx}px`;
    el.style.top = `${y1 * sy}px`;
    el.style.width = `${(x2 - x1) * sx}px`;
    el.style.height = `${(y2 - y1) * sy}px`;
    el.style.display = "flex";
    el.style.alignItems = "center";
    el.style.justifyContent = "center";
    // Padding px theo chiều cao bbox — padding % của CSS tính theo chiều rộng
    // KHUNG CHỨA (cả ảnh) → bbox hẹp bị bóp còn ~1px (bẫy 2026-11-23)
    const pad = Math.max(2, Math.min(8, (y2 - y1) * sy * 0.06));
    el.style.padding = `${pad}px`;
    el.style.boxSizing = "border-box";
    el.style.overflow = "hidden";
    el.style.textAlign = "center";
    el.style.pointerEvents = "auto"; // click chọn bong bóng để Alt+R
    el.style.cursor = "pointer";

    const bg = parseHex(region.bg_color) ?? { r: 255, g: 255, b: 255 };
    let text = parseHex(region.text_color);
    if (!text || contrast(text, bg) < 3) {
      text = luminance(bg) > 0.5 ? { r: 17, g: 17, b: 17 } : { r: 255, g: 255, b: 255 };
    }
    el.style.color = rgbToCss(text);
    el.style.lineHeight = "1.15";
    el.style.fontFamily = settings.fontFamily;
    el.style.fontWeight = "600";
    el.style.whiteSpace = "pre-wrap";
    el.style.wordBreak = "break-word";
    el.style.textShadow = "none";
    el.textContent = region.vi_text;

    // Chỉ tô nền khi bbox KHÔNG được patch che đủ (patch theo từng dòng sau
    // khi gộp region → phải kiểm theo DIỆN TÍCH PHỦ, bẫy 2026-11-23)
    if (coverage(region.bbox, result.patches) < PATCH_MIN_COVER) {
      el.style.backgroundColor = rgbToCss(bg);
    }

    // Phải GẮN vào DOM trước khi đo: clientHeight của node rời = 0 (bẫy 2026-11-22)
    layer.appendChild(el);
    fitText(el, (y2 - y1) * sy, (x2 - x1) * sx);

    if (region.kind === "ocr_low") {
      el.style.outline = "2px solid rgba(255, 200, 0, 0.8)"; // OCR tin cậy thấp
    }
    if (entry.selectedId === region.id) el.style.boxShadow = "0 0 0 2px #2b7cff";

    el.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      selectRegion(entry, region.id);
    });
    el.addEventListener("mouseenter", () => {
      hovered = { entry, id: region.id };
    });

    entry.regionEls.set(region.id, el);
  }
}

/** Tỉ lệ diện tích patch nằm trong các region KHÔNG có bản dịch. */
function coveredByUntranslated(
  bbox: [number, number, number, number],
  untranslated: RegionResult[]
): number {
  const [x1, y1, x2, y2] = bbox;
  const area = Math.max(1, (x2 - x1) * (y2 - y1));
  let covered = 0;
  for (const r of untranslated) {
    const [rx1, ry1, rx2, ry2] = r.bbox;
    const iw = Math.min(rx2, x2) - Math.max(rx1, x1);
    const ih = Math.min(ry2, y2) - Math.max(ry1, y1);
    if (iw > 0 && ih > 0) covered += iw * ih;
  }
  return covered / area;
}

/** Tỉ lệ diện tích bbox được patch PNG che. */
function coverage(bbox: [number, number, number, number], patches: PageResult["patches"]): number {
  const [x1, y1, x2, y2] = bbox;
  const area = Math.max(1, (x2 - x1) * (y2 - y1));
  let covered = 0;
  for (const p of patches) {
    if (!p.png_b64) continue;
    const [px1, py1, px2, py2] = p.bbox;
    const iw = Math.min(px2, x2) - Math.max(px1, x1);
    const ih = Math.min(py2, y2) - Math.max(py1, y1);
    if (iw > 0 && ih > 0) covered += iw * ih;
  }
  return covered / area;
}

/** Thu chữ cho vừa khung: bắt đầu ≤35% cao / 30% rộng rồi giảm dần tới 8px. */
function fitText(el: HTMLElement, boxH?: number, boxW?: number): void {
  const h = boxH ?? el.clientHeight;
  const w = boxW ?? el.clientWidth;
  let fs = Math.max(8, Math.min(h * 0.35, w * 0.3));
  el.style.fontSize = `${fs}px`;
  let guard = 0;
  while (
    fs > 8 &&
    (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1) &&
    guard++ < 200
  ) {
    fs -= 1;
    el.style.fontSize = `${fs}px`;
  }
}

function selectRegion(entry: Entry, regionId: number): void {
  for (const [id, el] of entry.regionEls) {
    el.style.boxShadow = id === regionId ? "0 0 0 2px #2b7cff" : "";
  }
  entry.selectedId = regionId;
  const region = entry.result?.regions.find((r) => r.id === regionId);
  if (region) toast(`Đã chọn bong bóng ${regionId} — ${settings.shortcuts.retranslate} để dịch lại.`, "info", 2500);
}

// ===== Dịch lại 1 bong bóng (Alt+R, doc 02 §3 /pages/{id}/retranslate) =====
async function retranslateRegion(entry: Entry, regionId: number): Promise<void> {
  if (!settings.enabled) return;
  const region = entry.result?.regions.find((r) => r.id === regionId);
  const el = entry.regionEls.get(regionId);
  if (!region?.src_text) {
    toast("Bong bóng này không có chữ gốc (OCR trượt) — không dịch lại được.", "error");
    return;
  }
  if (el) el.style.opacity = "0.45";
  const context = (entry.result?.regions ?? [])
    .filter((r) => r.id !== regionId && r.src_text)
    .map((r) => r.src_text)
    .slice(0, 12);
  const resp = await sendMessage<any>({
    action: "retranslate",
    pageId: entry.result!.page_id,
    items: [{ id: regionId, src_text: region.src_text }],
    context,
    langSrc: settings.langSrc,
  });
  if (el) el.style.opacity = "1";

  if (!resp) {
    toast("Extension vừa được nạp lại — F5 trang rồi thử lại.", "error");
    return;
  }
  if (!resp.ok) {
    toastError(resp.error);
    return;
  }
  if (resp.data?.engine === "off") {
    toast("LLM chưa cấu hình trong backend/.env — điền MANGA_LLM_API_KEY.", "error", 6000);
    return;
  }
  const item = (resp.data?.items ?? []).find((i: any) => i.id === regionId);
  if (!item?.vi) {
    toast("Không dịch lại được bong bóng này — xem log backend.", "error");
    return;
  }
  region.vi_text = item.vi;
  if (el) {
    el.textContent = item.vi;
    fitText(el);
  }
  if (!missingRegions(entry).length) cancelAutoRetry(entry);
  toast("Đã dịch lại bong bóng.", "info", 2000);
}

// ===== Tự dịch lại khi LLM báo lỗi (lỗi tạm thời) =====
//
// Backend trả `engine.translate_error`/`error` = {code, retryable, message}.
// - retryable (mạng, 429, 5xx, model trả thiếu JSON…) → tự gọi
//   `/pages/{id}/retranslate` cho các bong bóng còn thiếu, tối đa
//   AUTO_RETRY_DELAYS_MS.length lần.
// - KHÔNG retryable (thiếu API key, key sai, model không hợp lệ) → dừng ngay,
//   báo người dùng sửa Cài đặt, tránh spam provider/quota.

/** Lỗi cấu hình (thiếu key/key sai/model sai) — dừng, không tự thử lại. */
function isPermanentTranslateError(info?: TranslateErrorInfo | null): boolean {
  if (!info) return false;
  if (info.retryable === false) return true;
  return info.code === "config" || info.code === "auth" || info.code === "model";
}

function translateError(entry: Entry): TranslateErrorInfo | undefined {
  return entry.result?.engine?.translate_error as TranslateErrorInfo | undefined;
}

/** Các bong bóng có chữ gốc nhưng chưa có bản dịch. */
function missingRegions(entry: Entry): RegionResult[] {
  return (entry.result?.regions ?? []).filter((r) => r.src_text && !r.vi_text);
}

function cancelAutoRetry(entry: Entry): void {
  if (entry.autoRetry?.timer) clearTimeout(entry.autoRetry.timer);
  entry.autoRetry = undefined;
}

/** Xếp các lần tự dịch lại TUẦN TỰ (nhiều ảnh cùng lỗi không dồn request). */
let autoRetryChain: Promise<void> = Promise.resolve();
function queueAutoRetranslate(entry: Entry): void {
  autoRetryChain = autoRetryChain
    .catch(() => undefined)
    .then(() => autoRetranslateMissing(entry));
}

/** Lên lịch lần tự dịch lại kế tiếp (nếu còn lượt). */
function scheduleAutoRetry(entry: Entry, notify: boolean): void {
  const missing = missingRegions(entry);
  if (!missing.length) {
    cancelAutoRetry(entry);
    return;
  }
  const st = entry.autoRetry ?? { attempts: 0 };
  if (st.attempts >= AUTO_RETRY_DELAYS_MS.length) {
    if (notify) {
      toast(
        `LLM vẫn lỗi sau ${AUTO_RETRY_DELAYS_MS.length} lần tự thử lại — ` +
          "kiểm tra log/kết nối backend rồi tải lại trang.",
        "error",
        8000
      );
    }
    return;
  }
  const delay = AUTO_RETRY_DELAYS_MS[st.attempts];
  st.attempts += 1;
  if (st.timer) clearTimeout(st.timer);
  st.timer = window.setTimeout(() => {
    st.timer = undefined;
    queueAutoRetranslate(entry);
  }, delay);
  entry.autoRetry = st;
  if (notify) {
    toast(
      `LLM chưa dịch được ${missing.length} bong bóng — tự thử lại sau ` +
        `${Math.round(delay / 1000)}s (${st.attempts}/${AUTO_RETRY_DELAYS_MS.length}).`,
      "info",
      3000
    );
  }
}

/** Xử lý các bong bóng chưa dịch sau khi /pages/process trả về. */
function handleUntranslated(entry: Entry, missing: RegionResult[]): void {
  const info = translateError(entry);
  if (entry.result?.engine?.translate === "off" || info?.code === "config") {
    cancelAutoRetry(entry);
    toast(
      "Không có bản dịch: LLM chưa cấu hình trong backend/.env (MANGA_LLM_API_KEY).",
      "error",
      8000
    );
    return;
  }
  if (isPermanentTranslateError(info)) {
    cancelAutoRetry(entry);
    toast(
      `Không thể dịch tự động: ${info?.message || "LLM từ chối"} — ` +
        "kiểm tra API key/model trong Cài đặt.",
      "error",
      8000
    );
    return;
  }
  if (missing.length) scheduleAutoRetry(entry, true);
}

/** Gọi retranslate cho các bong bóng còn thiếu; cập nhật overlay nếu có kết quả. */
async function autoRetranslateMissing(entry: Entry): Promise<void> {
  if (!settings.enabled || !entry.img.isConnected || !entry.result) return;
  const missing = missingRegions(entry);
  if (!missing.length) {
    cancelAutoRetry(entry);
    return;
  }
  const context = (entry.result?.regions ?? [])
    .filter((r) => r.src_text && r.vi_text)
    .map((r) => r.src_text)
    .slice(0, 12);
  const resp = await sendMessage<any>({
    action: "retranslate",
    pageId: entry.result.page_id,
    items: missing.map((r) => ({ id: r.id, src_text: r.src_text })),
    context,
    langSrc: settings.langSrc,
  });
  if (!settings.enabled || !entry.img.isConnected) return;
  if (!resp) return; // extension vừa reload — không còn context để thử

  if (!resp.ok) {
    toastError(resp.error);
    // Backend tắt/chậm: vẫn theo lịch (không tính là lỗi LLM vĩnh viễn).
    if (resp.error.code === "backend_off" || resp.error.code === "timeout") {
      scheduleAutoRetry(entry, false);
    }
    return;
  }
  if (resp.data?.engine === "off") {
    cancelAutoRetry(entry);
    toast(
      "Không có bản dịch: LLM chưa cấu hình trong backend/.env (MANGA_LLM_API_KEY).",
      "error",
      8000
    );
    return;
  }

  const items = (resp.data?.items ?? []) as { id: number; vi: string }[];
  let got = 0;
  for (const item of items) {
    if (!item?.vi) continue;
    const region = entry.result?.regions.find((r) => r.id === item.id);
    if (region && region.vi_text !== item.vi) {
      region.vi_text = item.vi;
      got += 1;
    }
  }
  if (got) {
    try {
      renderOverlay(entry);
    } catch (e) {
      console.warn("renderOverlay lỗi:", e);
    }
    if (entry.auto) toast(`Đã tự dịch lại ${got} bong bóng.`, "info", 2500);
  }

  if (!missingRegions(entry).length) {
    cancelAutoRetry(entry);
    return;
  }
  const info: TranslateErrorInfo | undefined = resp.data?.error ?? translateError(entry);
  if (isPermanentTranslateError(info)) {
    cancelAutoRetry(entry);
    toast(
      `Không thể dịch tự động: ${info?.message || "LLM từ chối"} — ` +
        "kiểm tra API key/model trong Cài đặt.",
      "error",
      8000
    );
    return;
  }
  scheduleAutoRetry(entry, false);
}

// ===== Phím tắt (sửa được ở Cài đặt → Phím tắt) =====
document.addEventListener("keydown", (ev) => {
  if (!settings.enabled) return;
  if (isHoldKey(ev, settings.shortcuts.holdOriginal)) setOverlaysHidden(true);
  if (ev.repeat) return; // giữ phím không lặp hành động (tránh spam retranslate)
  if (matchShortcut(ev, toggleShortcut)) {
    ev.preventDefault();
    setOverlaysHidden(!overlaysHidden);
    return;
  }
  if (matchShortcut(ev, retranslateShortcut)) {
    ev.preventDefault();
    const target = hovered && hovered.entry.img.isConnected ? hovered : selectedTarget();
    if (!target) {
      toast(
        `Trỏ/click vào một bong bóng rồi bấm ${settings.shortcuts.retranslate}.`,
        "info",
        3000
      );
      return;
    }
    void retranslateRegion(target.entry, target.id);
  }
});
document.addEventListener("keyup", (ev) => {
  if (isHoldKey(ev, settings.shortcuts.holdOriginal)) setOverlaysHidden(false);
});

function selectedTarget(): { entry: Entry; id: number } | null {
  for (const e of entries.values()) {
    if (e.selectedId != null) return { entry: e, id: e.selectedId };
  }
  return null;
}

function setOverlaysHidden(hidden: boolean): void {
  overlaysHidden = hidden;
  for (const e of entries.values()) if (e.layer) e.layer.style.visibility = hidden ? "hidden" : "";
}

// ===== Toast nhỏ (shadow DOM để CSS trang không ảnh hưởng) =====
let toastHost: HTMLDivElement | null = null;
let toastTimer: number | undefined;

function ensureToast(): HTMLElement {
  if (!toastHost || !toastHost.isConnected) {
    toastHost = document.createElement("div");
    toastHost.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:2147483647;pointer-events:none;";
    const root = toastHost.attachShadow({ mode: "open" });
    // KHÔNG chèn <style>: CSP của trang có thể chặn style element do content
    // script thêm vào DOM → đặt style trực tiếp qua CSSOM (luôn được phép).
    const t = document.createElement("div");
    t.id = "t";
    t.style.cssText =
      "display:none;max-width:340px;padding:9px 12px;border-radius:8px;" +
      "background:#1f2937;color:#f9fafb;font:13px/1.4 system-ui,sans-serif;" +
      "box-shadow:0 6px 24px rgba(0,0,0,.35);white-space:pre-wrap";
    root.appendChild(t);
    document.documentElement.appendChild(toastHost);
  }
  return toastHost.shadowRoot!.getElementById("t") as HTMLElement;
}

function toast(msg: string, kind: "info" | "error", ms = 4000): void {
  try {
    const el = ensureToast();
    el.textContent = msg;
    el.style.background = kind === "error" ? "#7f1d1d" : "#1f2937";
    el.style.display = "block";
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      el.style.display = "none";
    }, ms);
  } catch {
    console.log("[Manga Translator]", msg);
  }
}

function toastError(err: ApiError | undefined): void {
  if (!err) return;
  toast(`${err.message}${err.hint ? `\n${err.hint}` : ""}`, "error", 8000);
}

// ===== Giao tiếp service worker (guard context đã bị reload) =====
function sendMessage<T>(msg: any): Promise<T | undefined> {
  return new Promise((resolve) => {
    if (!chrome.runtime?.id) {
      resolve(undefined);
      return;
    }
    try {
      chrome.runtime.sendMessage(msg, (r) => {
        if (chrome.runtime.lastError) {
          console.warn("sendMessage:", chrome.runtime.lastError.message);
          resolve(undefined);
        } else {
          resolve(r as T);
        }
      });
    } catch (e) {
      console.warn("sendMessage ném lỗi (context reload?):", e);
      resolve(undefined);
    }
  });
}

function snapshot() {
  const list = sessionIds.map((id) => entries.get(id)).filter((e): e is Entry => !!e);
  const all = [...entries.values()].filter((e) => e.img.isConnected);
  const busy = pumping || queue.length > 0;
  const lastErr = all.find((e) => e.lastError)?.lastError;
  return {
    enabled: settings.enabled,
    total: all.length,
    done: all.filter((e) => e.status === "done").length,
    sessionTotal: sessionIds.length,
    sessionDone: list.filter((e) => e.status === "done").length,
    sessionFailed: list.filter((e) => e.status === "error").length,
    busy,
    active: sessionIds.length > 0 && (busy || list.some((e) => e.status === "queued" || e.status === "processing")),
    lastError: lastErr ? { code: lastErr.code, message: lastErr.message, hint: lastErr.hint } : null,
  };
}

/** Dịch N ảnh đầu (theo thứ tự trong DOM = thứ tự đọc). */
function translatePage(limit = MAX_PER_RUN): number {
  if (!settings.enabled) return 0;
  scanImages();
  const targets = [...entries.values()]
    .filter((e) => e.img.isConnected && e.status !== "done" && retryable(e))
    .sort((a, b) => (a.img.compareDocumentPosition(b.img) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    .slice(0, limit);
  sessionIds = targets.map((e) => e.id);
  for (const e of targets) enqueue(e);
  return targets.length;
}

function clearOverlays(): void {
  for (const e of entries.values()) {
    cancelAutoRetry(e);
    e.layer?.remove();
    e.layer = undefined;
    e.regionEls.clear();
    e.status = "idle";
    e.result = undefined;
    e.selectedId = undefined;
  }
  sessionIds = [];
  queue.length = 0;
}

// ===== Message từ popup =====
try {
  chrome.runtime.onMessage.addListener((request: any, _sender, sendResponse: (r?: any) => void) => {
    if (request.action === "translatePage") {
      const n = translatePage(request.limit ?? MAX_PER_RUN);
      sendResponse({ ok: true, queued: n, status: snapshot() });
      return false;
    }
    if (request.action === "getStatus") {
      sendResponse(snapshot());
      return false;
    }
    if (request.action === "clearOverlays") {
      clearOverlays();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
} catch (e) {
  console.warn("Không đăng ký được listener (extension vừa reload?) — F5 trang:", e);
}

// ===== Helpers màu =====
function parseHex(h: string | null): { r: number; g: number; b: number } | null {
  if (!h || !h.startsWith("#")) return null;
  const n = parseInt(h.slice(1), 16);
  if (Number.isNaN(n) || h.length !== 7) return null;
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function luminance(c: { r: number; g: number; b: number }): number {
  return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
}

function contrast(a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function rgbToCss(c: { r: number; g: number; b: number }): string {
  return `rgb(${c.r},${c.g},${c.b})`;
}

async function getBase64FromImage(img: HTMLImageElement): Promise<string> {
  const url = img.currentSrc || img.src;
  if (!url) throw new Error("Ảnh không có src");
  const response = await fetch(url);
  if (!response.ok) throw new Error(`fetch ảnh ${response.status}`);
  const blob = await response.blob();
  if (!blob.size) throw new Error("Ảnh rỗng (CORS?)");
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("FileReader lỗi"));
    reader.readAsDataURL(blob);
  });
}

// ===== Khởi động: nạp settings rồi quét =====
function enqueueVisible(auto = true): void {
  if (!settings.enabled || !settings.autoTranslate) return;
  for (const e of entries.values()) {
    const r = e.img.getBoundingClientRect();
    if (r.top < innerHeight + 400 && r.bottom > -400 && retryable(e)) enqueue(e, auto);
  }
}

void (async () => {
  settings = await loadSettings();
  applyShortcuts(settings);
  onSettingsChanged((s) => {
    const wasEnabled = settings.enabled;
    settings = s;
    applyShortcuts(s);
    if (!s.enabled) {
      // Tắt extension: bỏ overlay + hàng đợi; request đang chạy sẽ tự bỏ kết quả.
      clearOverlays();
      backendDownUntil = 0;
      return;
    }
    if (!wasEnabled) scanImages();
    scheduleScan(100);
    enqueueVisible(true);
  });
  scanImages();
  enqueueVisible(true);
})();

// Backend tắt rồi bật lại: IntersectionObserver không bắn lại cho ảnh đứng yên
// → tự thử lại ảnh đang gần màn hình mỗi 15s (khi đã hết cooldown).
setInterval(() => {
  if (!settings.enabled || !settings.autoTranslate || Date.now() < backendDownUntil) return;
  enqueueVisible(true);
}, 15_000);
