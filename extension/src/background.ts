// background.ts — service worker: cầu nối DUY NHẤT tới backend local.
//
// Vì sao qua đây (doc 02 §1): content script chạy trong origin của trang (HTTPS)
// nên bị chặn CORS/mixed-content khi gọi http://127.0.0.1; service worker có
// host_permissions nên gọi được. Backend vẫn bind 127.0.0.1, không lộ ra mạng.
//
// Mọi phản hồi lỗi trả về dạng CÓ CẤU TRÚC `{ok:false, error:{code,message,hint}}`
// để popup/content script báo lỗi thân thiện (doc 06 §5: "không im lặng").

/// <reference types="chrome"/>

import { loadSettings, MtaSettings, onSettingsChanged } from "./settings";

console.log("Manga Translator Service Worker started");

export interface ApiError {
  code: "backend_off" | "timeout" | "http" | "bad_response" | "image" | "disabled";
  message: string;
  hint?: string;
}

export interface HealthResult {
  ok: boolean;
  version?: string;
  ram?: number;
  llmConfigured?: boolean;
  llmModel?: string;
  error?: ApiError;
}

type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

const HEALTH_TIMEOUT_MS = 4000;
const PROCESS_TIMEOUT_MS = 240_000; // OCR máy yếu ~12s/trang + LLM cả trang
const RETRANSLATE_TIMEOUT_MS = 120_000;
const MODELS_TIMEOUT_MS = 25_000; // GET /models có thể chậm với provider lớn

const DISABLED: ApiError = {
  code: "disabled",
  message: "Extension đang tắt",
  hint: "Bật extension trong popup rồi thử lại.",
};

let settings: MtaSettings | null = null;
onSettingsChanged((s) => {
  settings = s;
});

async function cfg(): Promise<MtaSettings> {
  settings ??= await loadSettings();
  return settings;
}

function backendOffError(url: string, detail: string): ApiError {
  return {
    code: "backend_off",
    message: `Không kết nối được backend tại ${url}`,
    hint:
      "Backend chưa chạy. Trên Windows: mở thư mục repo, chạy start-backend.bat " +
      "rồi thử lại. (Đổi URL/port ở trang Cài đặt nếu backend chạy port khác.) " +
      `Chi tiết: ${detail}`,
  };
}

/** fetch + timeout; lỗi mạng/timeout → ApiError thân thiện. */
async function safeFetch(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<ApiResult<Response>> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { ok: true, data: res };
  } catch (e: unknown) {
    const err = e as Error;
    const timeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    const base = backendOffError(url, timeout ? `quá ${Math.round(timeoutMs / 1000)}s` : err?.message || String(e));
    return { ok: false, error: timeout ? { ...base, code: "timeout" } : base };
  }
}

async function readErrorBody(res: Response): Promise<string> {
  try {
    const text = await res.text();
    try {
      const j = JSON.parse(text);
      return j.error || j.detail || text.slice(0, 300);
    } catch {
      return text.slice(0, 300);
    }
  } catch {
    return `HTTP ${res.status}`;
  }
}

// ===== Health =====
export async function checkBackendHealth(): Promise<HealthResult> {
  const { backendUrl } = await cfg();
  const r = await safeFetch(`${backendUrl}/health`, { method: "GET" }, HEALTH_TIMEOUT_MS);
  if (!r.ok) return { ok: false, error: r.error };
  if (!r.data.ok) {
    return {
      ok: false,
      error: { code: "http", message: `Backend trả HTTP ${r.data.status}`, hint: "Xem log cửa sổ backend." },
    };
  }
  try {
    const j = await r.data.json();
    return {
      ok: true,
      version: j.version,
      ram: j.ram,
      llmConfigured: j.llm?.configured,
      llmModel: j.llm?.model,
    };
  } catch {
    return {
      ok: false,
      error: { code: "bad_response", message: "Backend trả dữ liệu không phải JSON", hint: "Kiểm tra URL backend trong Cài đặt." },
    };
  }
}

// ===== Cấu hình LLM (GET/PUT /settings, doc 02 §3) =====
//
// Provider/model do backend giữ (data/settings.json, đè lên .env); extension chỉ
// đọc/ghi các trường PHI-BÍ-MẬT. API key không bao giờ đi qua đây — backend chỉ
// trả `key_configured: boolean` (ràng buộc doc 01 §2).
export interface LlmSettings {
  base_url: string;
  model: string;
  temperature: number;
  timeout_s: number;
  configured: boolean;
  key_configured: boolean;
  overrides: Record<string, unknown>;
}

export interface LlmSettingsPatch {
  base_url?: string;
  model?: string;
  temperature?: number;
  timeout_s?: number;
  reset?: boolean;
}

/** Gọi 1 endpoint JSON của backend, chuẩn hoá lỗi HTTP/parse về ApiError. */
async function requestJson<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<ApiResult<T>> {
  const r = await safeFetch(url, init, timeoutMs);
  if (!r.ok) return r;
  if (!r.data.ok) {
    return {
      ok: false,
      error: {
        code: "http",
        message: `Backend lỗi ${r.data.status}: ${await readErrorBody(r.data)}`,
        hint: "Xem log cửa sổ backend.",
      },
    };
  }
  try {
    return { ok: true, data: (await r.data.json()) as T };
  } catch {
    return {
      ok: false,
      error: {
        code: "bad_response",
        message: "Phản hồi backend không phải JSON",
        hint: "Kiểm tra URL backend trong Cài đặt.",
      },
    };
  }
}

export async function getLlmSettings(): Promise<ApiResult<{ llm: LlmSettings }>> {
  const { backendUrl } = await cfg();
  return requestJson(`${backendUrl}/settings`, { method: "GET" }, HEALTH_TIMEOUT_MS);
}

export async function saveLlmSettings(
  patch: LlmSettingsPatch
): Promise<ApiResult<{ llm: LlmSettings }>> {
  const { backendUrl } = await cfg();
  return requestJson(
    `${backendUrl}/settings`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
    8000
  );
}

/** Lưu API key vào backend (data/secrets.json); gửi chuỗi rỗng để xoá. */
export async function saveLlmKey(
  apiKey: string
): Promise<ApiResult<{ llm: LlmSettings }>> {
  const { backendUrl } = await cfg();
  return requestJson(
    `${backendUrl}/settings/llm-key`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: apiKey }),
    },
    10_000
  );
}

/** Lấy danh sách model từ provider (không lưu key gửi kèm). */
export async function fetchModels(
  baseUrl: string,
  apiKey?: string
): Promise<ApiResult<{ models: string[]; count: number }>> {
  const { backendUrl } = await cfg();
  return requestJson(
    `${backendUrl}/settings/models`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ base_url: baseUrl, api_key: apiKey || undefined }),
    },
    MODELS_TIMEOUT_MS
  );
}

// ===== Ảnh: data URL → Blob (không dựa vào fetch(data:) trong service worker) =====
function dataUrlToBlob(dataUrl: string): Blob {
  const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(dataUrl);
  if (!m || !m[2]) throw new Error("Không phải data URL base64");
  const bin = atob(m[3]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: m[1] || "image/png" });
}

// ===== Dịch 1 trang =====
export async function processImageWithBackend(
  imageData: string | undefined,
  meta: { langSrc?: string; series?: string; chapter?: string; pageIndex?: number; imageUrl?: string } = {}
): Promise<ApiResult<any>> {
  const { backendUrl, langSrc, enabled } = await cfg();
  if (!enabled) return { ok: false, error: DISABLED };

  let blob: Blob | null = null;
  if (imageData) {
    try {
      blob = dataUrlToBlob(imageData);
    } catch (e) {
      return {
        ok: false,
        error: { code: "image", message: "Không đọc được dữ liệu ảnh", hint: String(e) },
      };
    }
  } else if (meta.imageUrl) {
    // Content script không fetch được (CORS/opaque) → SW tải bằng host_permissions
    const r = await safeFetch(meta.imageUrl, { method: "GET", credentials: "include" }, 60_000);
    if (!r.ok) {
      // Lỗi mạng khi TẢI ẢNH không phải "backend tắt" — đừng để content script
      // hiểu nhầm rồi tạm dừng cả hàng đợi 30s.
      return { ok: false, error: { ...r.error, code: "image" } };
    }
    if (!r.data.ok) {
      return {
        ok: false,
        error: {
          code: "image",
          message: `Không tải được ảnh (HTTP ${r.data.status})`,
          hint: "Site có thể chặn hotlink (Referer). Thử tải lại trang.",
        },
      };
    }
    blob = await r.data.blob();
    if (!blob.size) {
      return {
        ok: false,
        error: { code: "image", message: "Ảnh tải về rỗng", hint: "Site chặn tải ảnh — thử mở ảnh trực tiếp." },
      };
    }
  }
  if (!blob) {
    return {
      ok: false,
      error: { code: "image", message: "Không có dữ liệu ảnh để gửi backend" },
    };
  }

  const form = new FormData();
  form.append("image", blob, "image.png");
  form.append("lang_src", meta.langSrc || langSrc);
  if (meta.series) form.append("series", meta.series);
  if (meta.chapter) form.append("chapter", meta.chapter);
  if (meta.pageIndex != null) form.append("page_index", String(meta.pageIndex));
  if (meta.imageUrl) form.append("image_url", meta.imageUrl);

  const r = await safeFetch(`${backendUrl}/pages/process`, { method: "POST", body: form }, PROCESS_TIMEOUT_MS);
  if (!r.ok) return r;
  const res = r.data;
  if (!res.ok) {
    return {
      ok: false,
      error: {
        code: "http",
        message: `Backend lỗi ${res.status}: ${await readErrorBody(res)}`,
        hint: "Ảnh có thể hỏng/định dạng lạ. Thử ảnh khác hoặc xem log backend.",
      },
    };
  }
  try {
    return { ok: true, data: await res.json() };
  } catch {
    return {
      ok: false,
      error: { code: "bad_response", message: "Phản hồi backend không phải JSON", hint: "Kiểm tra URL backend trong Cài đặt." },
    };
  }
}

// ===== Dịch lại 1 vài bong bóng (Alt+R, doc 02 §3) =====
export async function retranslateBubbles(
  pageId: string,
  items: { id: number; src_text: string }[],
  context: string[],
  langOverride?: string
): Promise<ApiResult<{ items: { id: number; vi: string }[]; engine: string }>> {
  const { backendUrl, langSrc, enabled } = await cfg();
  if (!enabled) return { ok: false, error: DISABLED };
  const r = await safeFetch(
    `${backendUrl}/pages/${encodeURIComponent(pageId)}/retranslate`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items, context, lang_src: langOverride || langSrc }),
    },
    RETRANSLATE_TIMEOUT_MS
  );
  if (!r.ok) return r;
  if (!r.data.ok) {
    return {
      ok: false,
      error: {
        code: "http",
        message: `Dịch lại lỗi ${r.data.status}: ${await readErrorBody(r.data)}`,
        hint: "Xem log backend.",
      },
    };
  }
  try {
    return { ok: true, data: await r.data.json() };
  } catch {
    return {
      ok: false,
      error: { code: "bad_response", message: "Phản hồi backend không phải JSON" },
    };
  }
}

// ===== Router message =====
chrome.runtime.onMessage.addListener(
  (request: any, _sender, sendResponse: (response?: any) => void) => {
    if (request.action === "checkBackend") {
      checkBackendHealth().then(sendResponse);
      return true;
    }
    if (request.action === "processImage") {
      processImageWithBackend(request.imageData, {
        langSrc: request.langSrc,
        series: request.series,
        chapter: request.chapter,
        pageIndex: request.pageIndex,
        imageUrl: request.imageUrl,
      }).then(sendResponse);
      return true;
    }
    if (request.action === "retranslate") {
      retranslateBubbles(request.pageId, request.items || [], request.context || [], request.langSrc)
        .then(sendResponse);
      return true;
    }
    if (request.action === "getLlmSettings") {
      getLlmSettings().then(sendResponse);
      return true;
    }
    if (request.action === "saveLlmSettings") {
      saveLlmSettings(request.patch || {}).then(sendResponse);
      return true;
    }
    if (request.action === "saveLlmKey") {
      saveLlmKey(String(request.apiKey ?? "")).then(sendResponse);
      return true;
    }
    if (request.action === "fetchModels") {
      fetchModels(String(request.baseUrl ?? ""), request.apiKey ? String(request.apiKey) : undefined)
        .then(sendResponse);
      return true;
    }
    return false;
  }
);

// Kiểm tra định kỳ nhẹ (doc 06 §5) — chỉ log, popup tự kiểm khi mở.
setInterval(() => {
  checkBackendHealth().then((h) => {
    if (!h.ok) console.warn("Backend không phản hồi:", h.error?.message);
  });
}, 60_000);
