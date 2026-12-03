// options.ts — trang Cài đặt: backend URL/port, provider/model LLM, ngôn ngữ,
// font, tự dịch, ngưỡng ảnh.
//
// Provider/model LLM KHÔNG lưu ở chrome.storage: backend là nguồn sự thật
// (`GET/PUT /settings`, doc 02 §3). Trang này đọc/ghi qua service worker; API key
// chỉ nằm ở `backend/.env` nên không có ô nhập key (doc 01 §2).
/// <reference types="chrome"/>

import { MtaSettings, loadSettings, normalizeBackendUrl, resetSettings, saveSettings } from "./settings";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const urlEl = $<HTMLInputElement>("backendUrl");
const langEl = $<HTMLSelectElement>("langSrc");
const fontEl = $<HTMLInputElement>("fontFamily");
const autoEl = $<HTMLInputElement>("autoTranslate");
const minWEl = $<HTMLInputElement>("minWidth");
const minHEl = $<HTMLInputElement>("minHeight");
const statusEl = $<HTMLDivElement>("status");

const llmProviderEl = $<HTMLSelectElement>("llmProvider");
const llmBaseUrlEl = $<HTMLInputElement>("llmBaseUrl");
const llmApiKeyEl = $<HTMLInputElement>("llmApiKey");
const llmModelEl = $<HTMLInputElement>("llmModel");
const llmModelsEl = $<HTMLDataListElement>("llmModels");
const llmTempEl = $<HTMLInputElement>("llmTemperature");
const llmTimeoutEl = $<HTMLInputElement>("llmTimeout");
const llmStatusEl = $<HTMLDivElement>("llmStatus");

interface LlmSettings {
  base_url: string;
  model: string;
  temperature: number;
  timeout_s: number;
  configured: boolean;
  key_configured: boolean;
  overrides: Record<string, unknown>;
}

/** Preset provider — chỉ điền sẵn form, người dùng vẫn sửa được. */
const LLM_PRESETS: Record<string, { base: string; model: string }> = {
  gemini: {
    base: "https://generativelanguage.googleapis.com/v1beta/openai/",
    model: "gemini-2.0-flash",
  },
  openrouter: {
    base: "https://openrouter.ai/api/v1",
    model: "google/gemini-2.0-flash-001",
  },
  deepseek: {
    base: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  },
};

function setStatus(text: string, kind: "ok" | "err" | "info"): void {
  statusEl.textContent = text;
  statusEl.className = kind;
}

function setLlmStatus(text: string, kind: "ok" | "err" | "info"): void {
  llmStatusEl.textContent = text;
  llmStatusEl.className = `hint ${kind}`;
}

/** Gửi message tới service worker, trả undefined nếu SW không phản hồi. */
function send(msg: unknown): Promise<any> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (r) => {
      if (chrome.runtime.lastError) resolve(undefined);
      else resolve(r);
    });
  });
}

function fill(s: MtaSettings): void {
  urlEl.value = s.backendUrl;
  langEl.value = s.langSrc;
  fontEl.value = s.fontFamily;
  autoEl.checked = s.autoTranslate;
  minWEl.value = String(s.minWidth);
  minHEl.value = String(s.minHeight);
}

function read(): Partial<MtaSettings> {
  return {
    backendUrl: normalizeBackendUrl(urlEl.value),
    langSrc: langEl.value === "ja" ? "ja" : "en",
    fontFamily: fontEl.value,
    autoTranslate: autoEl.checked,
    minWidth: parseInt(minWEl.value, 10),
    minHeight: parseInt(minHEl.value, 10),
  };
}

async function save(announce = true): Promise<MtaSettings> {
  const s = await saveSettings(read());
  fill(s); // hiện lại giá trị đã chuẩn hoá
  if (announce) setStatus("Đã lưu cài đặt.", "ok");
  return s;
}

function detectProvider(baseUrl: string): string {
  const b = baseUrl.toLowerCase();
  if (b.includes("generativelanguage.googleapis.com")) return "gemini";
  if (b.includes("openrouter.ai")) return "openrouter";
  if (b.includes("deepseek.com")) return "deepseek";
  return "custom";
}

function applyKeyState(llm: LlmSettings): void {
  // Không giữ key trong trang; chỉ đổi placeholder theo trạng thái backend.
  llmApiKeyEl.value = "";
  llmApiKeyEl.placeholder = llm.key_configured
    ? "Đã cấu hình — nhập key mới để đổi"
    : "Dán API key…";
}

function fillLlm(llm: LlmSettings): void {
  llmProviderEl.value = detectProvider(llm.base_url);
  llmBaseUrlEl.value = llm.base_url;
  llmModelEl.value = llm.model;
  llmTempEl.value = String(llm.temperature);
  llmTimeoutEl.value = String(llm.timeout_s);
  applyKeyState(llm);

  const keyNote = llm.key_configured
    ? "API key: đã cấu hình trong backend."
    : "API key: CHƯA cấu hình — nhập key ở trên hoặc thêm MANGA_LLM_API_KEY vào backend/.env.";
  const over = Object.keys(llm.overrides || {});
  const overNote = over.length ? ` Đang ghi đè .env: ${over.join(", ")}.` : " Đang dùng giá trị từ backend/.env.";
  setLlmStatus(`${keyNote}${overNote}`, llm.key_configured ? "ok" : "err");
}

function populateModels(models: string[]): void {
  llmModelsEl.innerHTML = "";
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m;
    llmModelsEl.appendChild(opt);
  }
}

async function loadLlm(): Promise<void> {
  setLlmStatus("Đang đọc cấu hình từ backend …", "info");
  const r = await send({ action: "getLlmSettings" });
  if (!r) {
    setLlmStatus("Không gọi được service worker — nạp lại extension ở chrome://extensions.", "err");
    return;
  }
  if (!r.ok) {
    const e = r.error || {};
    setLlmStatus(
      `${e.message ?? "Không đọc được cấu hình LLM."}${e.hint ? `\n${e.hint}` : ""}`,
      "err"
    );
    return;
  }
  fillLlm(r.data.llm);
}

async function saveLlm(): Promise<void> {
  const base = llmBaseUrlEl.value.trim();
  const model = llmModelEl.value.trim();
  const temperature = parseFloat(llmTempEl.value);
  const timeout = parseFloat(llmTimeoutEl.value);

  if (!/^https?:\/\//i.test(base)) {
    setLlmStatus("Base URL phải bắt đầu bằng http:// hoặc https://.", "err");
    return;
  }
  if (!model) {
    setLlmStatus("Model không được để trống.", "err");
    return;
  }
  if (!(temperature >= 0 && temperature <= 2)) {
    setLlmStatus("Temperature phải trong khoảng 0 – 2.", "err");
    return;
  }
  if (!(timeout >= 1 && timeout <= 600)) {
    setLlmStatus("Timeout phải trong khoảng 1 – 600 giây.", "err");
    return;
  }

  setLlmStatus("Đang lưu cấu hình LLM …", "info");
  const r = await send({
    action: "saveLlmSettings",
    patch: { base_url: base, model, temperature, timeout_s: timeout },
  });
  if (!r) {
    setLlmStatus("Không gọi được service worker — nạp lại extension ở chrome://extensions.", "err");
    return;
  }
  if (!r.ok) {
    const e = r.error || {};
    setLlmStatus(`${e.message ?? "Lưu cấu hình thất bại."}${e.hint ? `\n${e.hint}` : ""}`, "err");
    return;
  }
  fillLlm(r.data.llm);
  setLlmStatus("Đã lưu cấu hình LLM — áp dụng cho lần dịch tiếp theo.", "ok");
}

async function saveKey(): Promise<void> {
  const key = llmApiKeyEl.value.trim();
  if (!key) {
    setLlmStatus("Nhập API key trước khi bấm Lưu key.", "err");
    return;
  }
  setLlmStatus("Đang lưu API key vào backend …", "info");
  const r = await send({ action: "saveLlmKey", apiKey: key });
  if (!r) {
    setLlmStatus("Không gọi được service worker — nạp lại extension ở chrome://extensions.", "err");
    return;
  }
  if (!r.ok) {
    const e = r.error || {};
    setLlmStatus(`${e.message ?? "Lưu key thất bại."}${e.hint ? `\n${e.hint}` : ""}`, "err");
    return;
  }
  llmApiKeyEl.value = ""; // không giữ key trong trang
  applyKeyState(r.data.llm); // không đụng Base URL/model người dùng đang sửa
  setLlmStatus("Đã lưu API key vào backend (không lưu trong extension).", "ok");
}

async function clearKey(): Promise<void> {
  if (!confirm("Xoá API key đã lưu trong backend? (Sẽ dùng lại key trong backend/.env nếu có)")) return;
  setLlmStatus("Đang xoá API key …", "info");
  const r = await send({ action: "saveLlmKey", apiKey: "" });
  if (!r) {
    setLlmStatus("Không gọi được service worker — nạp lại extension ở chrome://extensions.", "err");
    return;
  }
  if (!r.ok) {
    const e = r.error || {};
    setLlmStatus(`${e.message ?? "Xoá key thất bại."}${e.hint ? `\n${e.hint}` : ""}`, "err");
    return;
  }
  applyKeyState(r.data.llm); // giữ nguyên Base URL/model đang sửa
  setLlmStatus("Đã xoá key đã lưu — dùng lại key trong backend/.env (nếu có).", "ok");
}

async function fetchModels(): Promise<void> {
  const base = llmBaseUrlEl.value.trim();
  if (!/^https?:\/\//i.test(base)) {
    setLlmStatus("Base URL phải bắt đầu bằng http:// hoặc https://.", "err");
    return;
  }
  const key = llmApiKeyEl.value.trim();
  setLlmStatus("Đang lấy danh sách model từ provider …", "info");
  const r = await send({ action: "fetchModels", baseUrl: base, apiKey: key || undefined });
  if (!r) {
    setLlmStatus("Không gọi được service worker — nạp lại extension ở chrome://extensions.", "err");
    return;
  }
  if (!r.ok) {
    const e = r.error || {};
    setLlmStatus(`${e.message ?? "Không lấy được danh sách model."}${e.hint ? `\n${e.hint}` : ""}`, "err");
    return;
  }
  const models: string[] = r.data?.models || [];
  populateModels(models);
  const note = key ? " (key đang dùng để thử, chưa lưu — bấm Lưu key nếu muốn giữ)" : "";
  setLlmStatus(
    `Đã lấy ${models.length} model — bấm vào ô Model để chọn (vẫn gõ tự do được).${note}`,
    "ok"
  );
}

async function resetLlm(): Promise<void> {
  if (!confirm("Bỏ mọi ghi đè provider/model và dùng lại giá trị trong backend/.env?")) return;
  setLlmStatus("Đang khôi phục từ backend/.env …", "info");
  const r = await send({ action: "saveLlmSettings", patch: { reset: true } });
  if (!r) {
    setLlmStatus("Không gọi được service worker — nạp lại extension ở chrome://extensions.", "err");
    return;
  }
  if (!r.ok) {
    const e = r.error || {};
    setLlmStatus(`${e.message ?? "Khôi phục thất bại."}${e.hint ? `\n${e.hint}` : ""}`, "err");
    return;
  }
  fillLlm(r.data.llm);
  setLlmStatus("Đã dùng lại cấu hình trong backend/.env.", "ok");
}

async function testConnection(): Promise<void> {
  const s = await save(false);
  setStatus(`Đang kiểm tra ${s.backendUrl} …`, "info");
  const h = await send({ action: "checkBackend" });
  if (!h) {
    setStatus("Không gọi được service worker — nạp lại extension ở chrome://extensions.", "err");
    return;
  }
  if (h.ok) {
    setStatus(
      `Kết nối OK — backend ${h.version}${h.ram ? `, RAM ${Math.round(h.ram)}MB` : ""}` +
        `${h.llmConfigured ? `, LLM: ${h.llmModel ?? "?"}` : " (LLM CHƯA cấu hình — điền backend/.env)"}.`,
      "ok"
    );
  } else {
    const e = h.error || {};
    setStatus(`${e.message ?? "Không kết nối được backend."}${e.hint ? `\n${e.hint}` : ""}`, "err");
  }
}

llmProviderEl.addEventListener("change", () => {
  const preset = LLM_PRESETS[llmProviderEl.value];
  if (!preset) return; // "custom": giữ nguyên giá trị người dùng đã nhập
  llmBaseUrlEl.value = preset.base;
  llmModelEl.value = preset.model;
  populateModels([]); // danh sách model cũ không còn đúng provider
});

$<HTMLButtonElement>("llmSave").addEventListener("click", () => void saveLlm());
$<HTMLButtonElement>("llmFetchModels").addEventListener("click", () => void fetchModels());
$<HTMLButtonElement>("llmSaveKey").addEventListener("click", () => void saveKey());
$<HTMLButtonElement>("llmClearKey").addEventListener("click", () => void clearKey());
$<HTMLButtonElement>("llmReset").addEventListener("click", () => void resetLlm());

$<HTMLButtonElement>("save").addEventListener("click", async () => {
  await save();
  // URL backend có thể vừa đổi → đọc lại cấu hình LLM từ backend mới.
  void loadLlm();
});
$<HTMLButtonElement>("test").addEventListener("click", () => void testConnection());
$<HTMLButtonElement>("reset").addEventListener("click", async () => {
  fill(await resetSettings());
  setStatus("Đã khôi phục mặc định.", "ok");
});

void (async () => {
  fill(await loadSettings());
  setStatus("Thay đổi rồi bấm Lưu — cài đặt áp dụng ngay cho các tab đang mở.", "info");
  void loadLlm();
})();
