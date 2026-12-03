// settings.ts — cấu hình dùng chung cho service worker / content script / options.
//
// Lưu ở `chrome.storage.sync` (theo tài khoản Chrome, đồng bộ nhiều máy); mất
// sync (chưa đăng nhập) thì Chrome vẫn giữ local. Mọi chỗ đọc qua `loadSettings`
// để một nguồn sự thật duy nhất — không hardcode URL/port ở nơi khác nữa.

export interface MtaSettings {
  /** Bật/tắt toàn bộ extension trên trang (popup). */
  enabled: boolean;
  /** Backend local, vd `http://127.0.0.1:8791` (không có dấu / cuối). */
  backendUrl: string;
  /** Ngôn ngữ nguồn gửi backend (backend hiện hỗ trợ en; ja là M7). */
  langSrc: "en" | "ja";
  /** Font chữ Việt trong overlay (CSS font-family). */
  fontFamily: string;
  /** Tự dịch ảnh mới khi cuộn tới (webtoon/lazy-load). */
  autoTranslate: boolean;
  /** Ngưỡng nhận diện ảnh truyện (px hiển thị). */
  minWidth: number;
  minHeight: number;
}

export const SETTINGS_KEY = "mta_settings";

export const DEFAULTS: MtaSettings = {
  enabled: true,
  backendUrl: "http://127.0.0.1:8791",
  langSrc: "en",
  fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
  autoTranslate: false,
  minWidth: 400,
  minHeight: 500,
};

/** Chuẩn hoá URL người dùng gõ: thiếu scheme → http://, bỏ `/` cuối. */
export function normalizeBackendUrl(raw: string): string {
  let u = (raw || "").trim();
  if (!u) return DEFAULTS.backendUrl;
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`;
  return u.replace(/\/+$/, "");
}

function sanitize(partial: Partial<MtaSettings>): MtaSettings {
  const num = (v: unknown, def: number, min: number) => {
    const n = typeof v === "number" ? v : parseInt(String(v ?? ""), 10);
    return Number.isFinite(n) && n >= min ? Math.round(n) : def;
  };
  return {
    enabled: partial.enabled !== false,
    backendUrl: normalizeBackendUrl(String(partial.backendUrl ?? DEFAULTS.backendUrl)),
    langSrc: partial.langSrc === "ja" ? "ja" : "en",
    fontFamily:
      typeof partial.fontFamily === "string" && partial.fontFamily.trim()
        ? partial.fontFamily.trim()
        : DEFAULTS.fontFamily,
    autoTranslate: partial.autoTranslate === true,
    minWidth: num(partial.minWidth, DEFAULTS.minWidth, 50),
    minHeight: num(partial.minHeight, DEFAULTS.minHeight, 50),
  };
}

let cached: MtaSettings | null = null;

export async function loadSettings(force = false): Promise<MtaSettings> {
  if (cached && !force) return cached;
  try {
    const got = await chrome.storage.sync.get(SETTINGS_KEY);
    cached = sanitize((got?.[SETTINGS_KEY] ?? {}) as Partial<MtaSettings>);
  } catch (e) {
    // storage lỗi (hiếm) → dùng mặc định, không chết extension
    console.warn("loadSettings lỗi, dùng mặc định:", e);
    cached = { ...DEFAULTS };
  }
  return cached;
}

export async function saveSettings(patch: Partial<MtaSettings>): Promise<MtaSettings> {
  const next = sanitize({ ...(await loadSettings(true)), ...patch });
  await chrome.storage.sync.set({ [SETTINGS_KEY]: next });
  cached = next;
  return next;
}

export async function resetSettings(): Promise<MtaSettings> {
  return saveSettings({ ...DEFAULTS });
}

/** Theo dõi thay đổi settings (options page lưu → content script áp ngay). */
export function onSettingsChanged(cb: (s: MtaSettings) => void): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync" || !changes[SETTINGS_KEY]) return;
    cached = sanitize((changes[SETTINGS_KEY].newValue ?? {}) as Partial<MtaSettings>);
    cb(cached);
  });
}
