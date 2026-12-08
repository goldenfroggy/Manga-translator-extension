// smoke-bundle.mjs — nạp bundle đã build trong Node với stub DOM/chrome.
//
// Mục đích: bắt lỗi runtime NGAY KHI module nạp (import sai, dùng biến chưa có,
// lỗi cú pháp bundle) mà không cần Chrome. KHÔNG thay thế test UI thật.
// Chạy: cd extension && npm run smoke   (sau npm run build)

import { readdirSync } from "node:fs";

const listeners = [];
const storage = {};

globalThis.chrome = {
  runtime: {
    id: "stub",
    lastError: undefined,
    getURL: (p) => `chrome-extension://stub/${p}`,
    onMessage: { addListener: (fn) => listeners.push(fn) },
    sendMessage: (_msg, cb) => cb && cb(undefined),
  },
  storage: {
    sync: {
      get: async (k) => ({ [k]: storage[k] }),
      set: async (obj) => Object.assign(storage, obj),
    },
    onChanged: { addListener: () => {} },
  },
  tabs: { query: async () => [{ id: 1 }], sendMessage: () => {} },
};

class StubObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const noop = () => {};
const fakeEl = () => ({
  style: { cssText: "" },
  dataset: {},
  classList: { add: noop, remove: noop },
  appendChild: noop,
  insertBefore: noop,
  remove: noop,
  addEventListener: noop,
  querySelectorAll: () => [],
  attachShadow: () => ({ getElementById: () => fakeEl(), appendChild: noop }),
  getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 }),
  isConnected: true,
  complete: true,
  naturalWidth: 0,
  clientWidth: 0,
  clientHeight: 0,
  currentSrc: "",
  src: "",
});

globalThis.document = {
  documentElement: fakeEl(),
  body: fakeEl(),
  querySelectorAll: () => [],
  addEventListener: noop,
  createElement: fakeEl,
};
globalThis.window = { addEventListener: noop, setTimeout, clearTimeout, innerHeight: 800 };
globalThis.MutationObserver = StubObserver;
globalThis.IntersectionObserver = StubObserver;
globalThis.ResizeObserver = StubObserver;
globalThis.HTMLImageElement = class {};
globalThis.Node = { DOCUMENT_POSITION_FOLLOWING: 4 };

const dir = process.argv[2] || "dist/assets";
const files = readdirSync(dir);
const content = files.find((f) => /^content\.ts-(?!loader-).*\.js$/.test(f));
const background = files.find((f) => /^background\.ts-.*\.js$/.test(f));
if (!content || !background) {
  console.error(`Không thấy bundle trong ${dir} — chạy npm run build trước.`);
  process.exit(1);
}

await import(`${process.cwd()}/${dir}/${content}`);
await import(`${process.cwd()}/${dir}/${background}`);
console.log(`OK: nạp module không lỗi (content=${content}, background=${background}, listeners=${listeners.length})`);

const bg = listeners[listeners.length - 1]; // background đăng ký sau content
const ask = (msg) => new Promise((resolve) => bg(msg, {}, resolve));

// 1) Backend tắt → lỗi có cấu trúc, không ném exception
const health = await ask({ action: "checkBackend" });
if (health?.ok !== false || !health?.error?.code) {
  console.error("FAIL checkBackend phải trả {ok:false,error.code}", health);
  process.exit(1);
}
console.log(`OK: checkBackend khi backend tắt → code=${health.error.code} (có message/hint)`);

// 2) Ảnh hỏng → code=image, không gọi backend
const bad = await ask({ action: "processImage", imageData: "không-phải-data-url" });
if (bad?.ok !== false || bad?.error?.code !== "image") {
  console.error("FAIL processImage với dữ liệu hỏng", bad);
  process.exit(1);
}
console.log("OK: processImage dữ liệu hỏng → code=image");

// 3) Cấu hình LLM khi backend tắt → lỗi có cấu trúc (không ném exception)
const llm = await ask({ action: "getLlmSettings" });
if (llm?.ok !== false || !llm?.error?.code) {
  console.error("FAIL getLlmSettings phải trả {ok:false,error.code}", llm);
  process.exit(1);
}
console.log(`OK: getLlmSettings khi backend tắt → code=${llm.error.code}`);

// 4) Lưu key / lấy model khi backend tắt → lỗi có cấu trúc
const key = await ask({ action: "saveLlmKey", apiKey: "sk-test" });
if (key?.ok !== false || !key?.error?.code) {
  console.error("FAIL saveLlmKey phải trả {ok:false,error.code}", key);
  process.exit(1);
}
console.log(`OK: saveLlmKey khi backend tắt → code=${key.error.code}`);

const models = await ask({ action: "fetchModels", baseUrl: "https://example.invalid/v1" });
if (models?.ok !== false || !models?.error?.code) {
  console.error("FAIL fetchModels phải trả {ok:false,error.code}", models);
  process.exit(1);
}
console.log(`OK: fetchModels khi backend tắt → code=${models.error.code}`);

console.log("\n=== SMOKE BUNDLE EXTENSION: PASS ===");
process.exit(0);
