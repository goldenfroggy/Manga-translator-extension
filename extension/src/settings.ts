// settings.ts — cấu hình dùng chung cho service worker / content script / options.
//
// Lưu ở `chrome.storage.sync` (theo tài khoản Chrome, đồng bộ nhiều máy); mất
// sync (chưa đăng nhập) thì Chrome vẫn giữ local. Mọi chỗ đọc qua `loadSettings`
// để một nguồn sự thật duy nhất — không hardcode URL/port ở nơi khác nữa.

/** Phím bổ trợ dùng cho "giữ để xem bản gốc". */
export type ModifierName = "alt" | "ctrl" | "shift" | "meta";

export interface MtaShortcuts {
  /** Ẩn/hiện bản dịch (mặc định Alt+T). */
  toggle: string;
  /** Dịch lại bong bóng đang trỏ/đang chọn (mặc định Alt+R). */
  retranslate: string;
  /** Giữ phím này để xem bản gốc (mặc định Alt). */
  holdOriginal: ModifierName;
}

export const DEFAULT_SHORTCUTS: MtaShortcuts = {
  toggle: "Alt+T",
  retranslate: "Alt+R",
  holdOriginal: "alt",
};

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
  /** Phím tắt trên trang (options sửa được). */
  shortcuts: MtaShortcuts;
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
  shortcuts: { ...DEFAULT_SHORTCUTS },
};

// ===== Phím tắt: parse / format / so khớp KeyboardEvent =====

export interface ParsedShortcut {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  /** Token phím đã chuẩn hoá (lowercase); "" = chỉ có phím bổ trợ. */
  key: string;
}

const MODIFIER_ALIASES: Record<string, ModifierName> = {
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  option: "alt",
  opt: "alt",
  shift: "shift",
  meta: "meta",
  cmd: "meta",
  command: "meta",
  win: "meta",
  super: "meta",
};

/** Phím đặc biệt: alias trong chuỗi → token chuẩn. */
const NAMED_KEYS: Record<string, string> = {
  space: "space",
  spacebar: "space",
  enter: "enter",
  return: "enter",
  escape: "escape",
  esc: "escape",
  tab: "tab",
  backspace: "backspace",
  delete: "delete",
  del: "delete",
  insert: "insert",
  ins: "insert",
  home: "home",
  end: "end",
  pageup: "pageup",
  pgup: "pageup",
  pagedown: "pagedown",
  pgdn: "pagedown",
  arrowup: "arrowup",
  up: "arrowup",
  arrowdown: "arrowdown",
  down: "arrowdown",
  arrowleft: "arrowleft",
  left: "arrowleft",
  arrowright: "arrowright",
  right: "arrowright",
};

const CANONICAL_NAMED_KEYS = new Set(Object.values(NAMED_KEYS));

/** Đọc phím từ KeyboardEvent ổn định theo bàn phím vật lý (ev.code). */
export function eventKeyToken(ev: KeyboardEvent): string {
  const code = ev.code || "";
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return m[1].toLowerCase();
  m = /^Digit([0-9])$/.exec(code);
  if (m) return m[1];
  m = /^F([1-9]|1[0-2])$/.exec(code);
  if (m) return `f${m[1]}`;
  if (code === "Space") return "space";
  const byCode: Record<string, string> = {
    Enter: "enter",
    NumpadEnter: "enter",
    Escape: "escape",
    Tab: "tab",
    Backspace: "backspace",
    Delete: "delete",
    Insert: "insert",
    Home: "home",
    End: "end",
    PageUp: "pageup",
    PageDown: "pagedown",
    ArrowUp: "arrowup",
    ArrowDown: "arrowdown",
    ArrowLeft: "arrowleft",
    ArrowRight: "arrowright",
  };
  if (byCode[code]) return byCode[code];
  return normalizeKeyName(ev.key);
}

function normalizeKeyName(key: string): string {
  const k = (key || "").trim();
  if (!k) return "";
  if (k === " ") return "space";
  const low = k.toLowerCase();
  return NAMED_KEYS[low] ?? low;
}

/** Parsed từ chuỗi như "Alt+Shift+T"; null nếu không hợp lệ. */
export function parseShortcut(text: string): ParsedShortcut | null {
  const parts = String(text ?? "")
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return null;
  const out: ParsedShortcut = { ctrl: false, alt: false, shift: false, meta: false, key: "" };
  for (const part of parts) {
    const mod = MODIFIER_ALIASES[part.toLowerCase()];
    if (mod) {
      out[mod] = true;
      continue;
    }
    if (out.key) return null; // 2 phím thường → không hợp lệ
    const key = normalizeKeyName(part);
    const ok =
      (key.length === 1 && key !== "+") ||
      CANONICAL_NAMED_KEYS.has(key) ||
      /^f([1-9]|1[0-2])$/.test(key);
    if (!ok) return null;
    out.key = key;
  }
  return out;
}

function displayKey(key: string): string {
  if (key.length === 1) return key.toUpperCase();
  if (/^f([1-9]|1[0-2])$/.test(key)) return key.toUpperCase();
  const names: Record<string, string> = {
    space: "Space",
    enter: "Enter",
    escape: "Esc",
    tab: "Tab",
    backspace: "Backspace",
    delete: "Delete",
    insert: "Insert",
    home: "Home",
    end: "End",
    pageup: "PageUp",
    pagedown: "PageDown",
    arrowup: "ArrowUp",
    arrowdown: "ArrowDown",
    arrowleft: "ArrowLeft",
    arrowright: "ArrowRight",
  };
  return names[key] ?? key;
}

/** Chuẩn hoá hiển thị: "alt+shift+t" → "Alt+Shift+T". */
export function formatShortcut(sc: ParsedShortcut): string {
  const parts: string[] = [];
  if (sc.ctrl) parts.push("Ctrl");
  if (sc.alt) parts.push("Alt");
  if (sc.shift) parts.push("Shift");
  if (sc.meta) parts.push("Meta");
  if (sc.key) parts.push(displayKey(sc.key));
  return parts.join("+");
}

/** Ghi tổ hợp từ một keydown (dùng ở options); cần ít nhất 1 modifier hoặc F1–F12. */
export function shortcutFromEvent(ev: KeyboardEvent): string | null {
  const key = eventKeyToken(ev);
  if (!key || key === "alt" || key === "control" || key === "shift" || key === "meta") return null;
  const sc: ParsedShortcut = {
    ctrl: ev.ctrlKey,
    alt: ev.altKey,
    shift: ev.shiftKey,
    meta: ev.metaKey,
    key,
  };
  const hasMod = sc.ctrl || sc.alt || sc.shift || sc.meta;
  if (!hasMod && !/^f([1-9]|1[0-2])$/.test(key)) return null;
  return formatShortcut(sc);
}

/** KeyboardEvent có khớp tổ hợp đã cấu hình không (khớp CHÍNH XÁC modifier). */
export function matchShortcut(ev: KeyboardEvent, sc: ParsedShortcut): boolean {
  if (ev.ctrlKey !== sc.ctrl || ev.altKey !== sc.alt) return false;
  if (ev.shiftKey !== sc.shift || ev.metaKey !== sc.meta) return false;
  if (!sc.key) return false;
  return eventKeyToken(ev) === sc.key;
}

/** Các lựa chọn cho "giữ phím để xem bản gốc" (options). */
export const HOLD_MODIFIER_OPTIONS: { value: ModifierName; label: string; key: string }[] = [
  { value: "alt", label: "Alt", key: "Alt" },
  { value: "ctrl", label: "Ctrl", key: "Control" },
  { value: "shift", label: "Shift", key: "Shift" },
  { value: "meta", label: "Meta / Win / Cmd", key: "Meta" },
];

/** Có phải keydown/keyup của phím "giữ để xem bản gốc" không. */
export function isHoldKey(ev: KeyboardEvent, hold: ModifierName): boolean {
  const opt = HOLD_MODIFIER_OPTIONS.find((o) => o.value === hold);
  return !!opt && ev.key === opt.key;
}

function normalizeShortcut(raw: unknown, fallback: string): string {
  const parsed = typeof raw === "string" ? parseShortcut(raw) : null;
  return parsed && parsed.key ? formatShortcut(parsed) : fallback;
}

function sanitizeShortcuts(raw: unknown): MtaShortcuts {
  const r = (raw ?? {}) as Record<string, unknown>;
  const hold = String(r.holdOriginal ?? "").toLowerCase();
  const holdOk = HOLD_MODIFIER_OPTIONS.some((o) => o.value === hold);
  return {
    toggle: normalizeShortcut(r.toggle, DEFAULT_SHORTCUTS.toggle),
    retranslate: normalizeShortcut(r.retranslate, DEFAULT_SHORTCUTS.retranslate),
    holdOriginal: holdOk ? (hold as ModifierName) : DEFAULT_SHORTCUTS.holdOriginal,
  };
}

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
    shortcuts: sanitizeShortcuts(partial.shortcuts),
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
