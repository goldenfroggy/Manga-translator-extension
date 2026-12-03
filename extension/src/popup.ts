// popup.ts — bảng điều khiển: trạng thái backend, dịch trang, tự dịch khi cuộn.
//
// Việc dịch chạy TRONG content script (hàng đợi ở đó) để đóng popup giữa chừng
// vẫn dịch tiếp; popup chỉ ra lệnh rồi hỏi tiến độ (poll) để hiển thị.
/// <reference types="chrome"/>

import { loadSettings, saveSettings } from "./settings";

interface ApiError {
  code: string;
  message: string;
  hint?: string;
}

const btn = document.getElementById("translate") as HTMLButtonElement;
const clearBtn = document.getElementById("clear") as HTMLButtonElement;
const optionsBtn = document.getElementById("options") as HTMLButtonElement;
const enabledEl = document.getElementById("enabled") as HTMLInputElement;
const enabledLabelEl = document.getElementById("enabledLabel")!;
const autoEl = document.getElementById("auto") as HTMLInputElement;
const statusEl = document.getElementById("status")!;
const resultsEl = document.getElementById("results")!;
const backendEl = document.getElementById("backend")!;

let enabled = true;

function applyEnabled(on: boolean): void {
  enabled = on;
  enabledEl.checked = on;
  enabledLabelEl.textContent = on ? "Đang bật" : "Đang tắt";
  enabledLabelEl.className = on ? "label" : "label off";
  btn.disabled = !on;
  autoEl.disabled = !on;
  if (!on) setStatus("Extension đang tắt — bật lại để dịch.", false);
}

function setStatus(text: string, isError = false): void {
  statusEl.textContent = text;
  statusEl.className = isError ? "err" : "";
}

function showResult(text: string, ok: boolean): void {
  const div = document.createElement("div");
  div.className = `result ${ok ? "ok" : "err"}`;
  div.textContent = text;
  resultsEl.appendChild(div);
}

function send<T>(msg: any): Promise<T | undefined> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (r) => {
      if (chrome.runtime.lastError) {
        console.warn(chrome.runtime.lastError.message);
        resolve(undefined);
      } else {
        resolve(r as T);
      }
    });
  });
}

function sendTab<T>(tabId: number, msg: any): Promise<T | undefined> {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, msg, (r) => {
      if (chrome.runtime.lastError) {
        console.warn(chrome.runtime.lastError.message);
        resolve(undefined);
      } else {
        resolve(r as T);
      }
    });
  });
}

async function activeTabId(): Promise<number | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

// ===== Trạng thái backend (doc 06 §5: báo lỗi thân thiện, không im lặng) =====
async function refreshHealth(): Promise<boolean> {
  backendEl.className = "";
  backendEl.textContent = "Đang kiểm tra backend…";
  const h = await send<any>({ action: "checkBackend" });
  if (!h) {
    backendEl.className = "err";
    backendEl.textContent = "Không gọi được service worker — nạp lại extension (chrome://extensions).";
    return false;
  }
  if (h.ok) {
    const ram = h.ram ? `, RAM ${Math.round(h.ram)}MB` : "";
    backendEl.className = "ok";
    backendEl.textContent =
      `Backend OK (${h.version}${ram})` +
      (h.llmConfigured
        ? ` — LLM: ${h.llmModel ?? "?"}`
        : " — ⚠ LLM chưa cấu hình (Cài đặt → Dịch (LLM))");
    return true;
  }
  const err = h.error as ApiError | undefined;
  backendEl.className = "err";
  backendEl.textContent = `${err?.message ?? "Backend không chạy."}${err?.hint ? `\n${err.hint}` : ""}`;
  return false;
}

// ===== Dịch trang =====
let polling = false;

async function waitForCompletion(tabId: number): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const t0 = Date.now();
    let last = "";
    while (Date.now() - t0 < 10 * 60_000) {
      const s = await sendTab<any>(tabId, { action: "getStatus" });
      if (!s) break; // tab đóng / content script mất
      const line = `Đang dịch ${s.sessionDone}/${s.sessionTotal || s.total} ảnh…`;
      if (line !== last) {
        setStatus(line);
        last = line;
      }
      if (!s.active) {
        if (s.sessionTotal > 0) {
          const ok = s.sessionDone > 0;
          setStatus(`Hoàn tất ${s.sessionDone}/${s.sessionTotal} ảnh.`, !ok);
          if (s.sessionFailed) {
            showResult(`${s.sessionFailed} ảnh lỗi${s.lastError ? ` — ${s.lastError.message}` : ""}.`, false);
            if (s.lastError?.hint) showResult(s.lastError.hint, false);
          }
        }
        break;
      }
      await new Promise((r) => setTimeout(r, 700));
    }
  } finally {
    polling = false;
  }
}

btn.addEventListener("click", async () => {
  if (!enabled) {
    setStatus("Extension đang tắt — bật lại trước khi dịch.", true);
    return;
  }
  resultsEl.innerHTML = "";
  setStatus("");
  btn.disabled = true;
  try {
    const tabId = await activeTabId();
    if (!tabId) {
      setStatus("Không xác định được tab.", true);
      return;
    }

    const healthy = await refreshHealth();
    if (!healthy) {
      setStatus("Backend chưa chạy — xem hướng dẫn ở khung phía trên.", true);
      return;
    }

    setStatus("Đang tìm ảnh truyện…");
    const r = await sendTab<any>(tabId, { action: "translatePage" });
    if (!r) {
      setStatus("Trang này chưa nạp content script — bấm F5 rồi thử lại.", true);
      return;
    }
    if (!r.queued) {
      setStatus("Không còn ảnh truyện nào cần dịch (đã dịch hết hoặc trang chưa có ảnh).", true);
      return;
    }
    showResult(`Đã đưa ${r.queued} ảnh vào hàng đợi.`, true);
    await waitForCompletion(tabId);
  } catch (e: any) {
    setStatus(`Lỗi: ${e?.message ?? e}`, true);
  } finally {
    btn.disabled = !enabled;
  }
});

clearBtn.addEventListener("click", async () => {
  const tabId = await activeTabId();
  if (!tabId) return;
  const r = await sendTab<any>(tabId, { action: "clearOverlays" });
  setStatus(r ? "Đã xoá bản dịch khỏi trang." : "Không tìm thấy content script — F5 trang.", !r);
});

optionsBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());

// ===== Bật/tắt toàn bộ extension =====
enabledEl.addEventListener("change", async () => {
  const next = enabledEl.checked;
  applyEnabled(next);
  await saveSettings({ enabled: next });
  if (next) {
    await refreshHealth();
    setStatus("Đã bật extension.");
  } else {
    setStatus("Đã tắt extension — overlay đã được xoá khỏi trang.");
  }
});

// ===== Tự dịch khi cuộn =====
void (async () => {
  const s = await loadSettings();
  applyEnabled(s.enabled);
  autoEl.checked = s.autoTranslate;
  await refreshHealth();
})();

autoEl.addEventListener("change", async () => {
  await saveSettings({ autoTranslate: autoEl.checked });
  setStatus(
    autoEl.checked
      ? "Đã bật: ảnh mới khi cuộn sẽ tự dịch."
      : "Đã tắt tự dịch khi cuộn."
  );
});
