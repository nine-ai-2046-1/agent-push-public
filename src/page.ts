/** Subscribe PWA (M2-lite): page + service worker + manifest, served by the Worker. */

export const MANIFEST = JSON.stringify({
  name: "Agent Push",
  short_name: "AgentPush",
  start_url: "/",
  display: "standalone",
  background_color: "#0b1020",
  theme_color: "#0b1020",
  icons: [
    {
      src:
        "data:image/svg+xml;utf8," +
        encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">' +
            '<rect width="512" height="512" rx="96" fill="#0b1020"/>' +
            '<circle cx="256" cy="236" r="86" fill="none" stroke="#7cc4ff" stroke-width="18"/>' +
            '<path d="M256 150v-46M256 322v46M120 236h-46M392 236h46" stroke="#7cc4ff" stroke-width="18"/>' +
            "</svg>",
        ),
      sizes: "512x512",
      type: "image/svg+xml",
      purpose: "any maskable",
    },
  ],
});

export const SERVICE_WORKER = `
self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

let lastPush = null;

self.addEventListener("push", (event) => {
  let data = { title: "Agent Push", body: "", url: "/", at: Date.now() };
  try {
    if (event.data) data = Object.assign(data, event.data.json());
  } catch (err) {
    try { data.body = event.data ? event.data.text() : ""; } catch (e) {}
  }
  lastPush = data;
  event.waitUntil((async () => {
    try {
      await self.registration.showNotification(data.title || "Agent Push", {
        body: data.body || "",
        tag: data.tag || undefined,
        data: { url: data.url || "/" },
      });
    } catch (err) {}
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clients) {
      client.postMessage({ type: "push", payload: data });
    }
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clients) {
      if ("focus" in client) { await client.focus(); return; }
    }
    if (self.clients.openWindow) await self.clients.openWindow(url);
  })());
});

self.addEventListener("message", (event) => {
  const msg = event.data || {};
  if (msg.type === "last-push" && event.source) {
    event.source.postMessage({ type: "last-push", payload: lastPush });
  }
});
`;

export const INDEX_HTML = `<!doctype html>
<html lang="zh-Hant-HK">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>Agent Push · 訂閱通知</title>
<link rel="manifest" href="/manifest.webmanifest" />
<meta name="theme-color" content="#0b1020" />
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; padding: 28px 20px 40px;
    background: radial-gradient(120% 90% at 50% 0%, #16233f 0%, #0b1020 55%);
    color: #e8eeff; font: 16px/1.55 -apple-system, "SF Pro Text", system-ui, "PingFang HK", sans-serif;
  }
  .wrap { max-width: 460px; margin: 0 auto; }
  h1 { font-size: 20px; margin: 0 0 6px; letter-spacing: .3px; }
  .sub { color: #8fa4c8; font-size: 13px; margin-bottom: 22px; }
  .card {
    background: rgba(255,255,255,.045); border: 1px solid rgba(255,255,255,.09);
    border-radius: 16px; padding: 18px; margin-bottom: 16px;
  }
  label { display: block; font-size: 13px; color: #a9bcd8; margin-bottom: 8px; }
  input {
    width: 100%; padding: 13px 14px; font-size: 16px; letter-spacing: 2px; text-transform: uppercase;
    border-radius: 12px; border: 1px solid rgba(255,255,255,.16); background: rgba(0,0,0,.28); color: #e8eeff;
  }
  input:focus { outline: none; border-color: #4d9dff; }
  button {
    width: 100%; margin-top: 12px; padding: 14px; font-size: 16px; font-weight: 600;
    border: 0; border-radius: 12px; color: #fff;
    background: linear-gradient(180deg, #4d9dff, #2f7ce0); cursor: pointer;
  }
  button:disabled { opacity: .55; cursor: default; }
  button.ghost { background: transparent; border: 1px solid rgba(255,255,255,.18); font-weight: 500; }
  ul#log { list-style: none; margin: 0; padding: 0; font-size: 13px; color: #b9c8e2; }
  ul#log li { padding: 5px 0; border-bottom: 1px dashed rgba(255,255,255,.08); word-break: break-word; }
  ul#log li:last-child { border-bottom: 0; }
  .ok { color: #6ee7a8; }
  .warn { color: #ffcf6e; }
  .err { color: #ff8f8f; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; word-break: break-all; }
  .kv { font-size: 13px; color: #b9c8e2; }
  .hidden { display: none; }
  .hint { font-size: 12.5px; color: #8fa4c8; margin-top: 10px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>🔔 Agent Push</h1>
  <div class="sub">Web Push 訂閱頁 · 此裝置收到 Agent 通知</div>

  <div id="iosHint" class="card hidden">
    <div class="warn">iOS 16.4+ 只支援「加入主畫面」後的 Web Push。</div>
    <div class="hint">請 <b>Safari → 分享 → 加入主畫面</b>，然後由主畫面圖示重新開此頁再訂閱。普通 Safari 分頁收唔到 push。</div>
  </div>

  <div class="card">
    <label for="pair">配對碼（由 agent 即場提供）</label>
    <input id="pair" placeholder="8 位代碼" autocomplete="off" autocapitalize="characters" maxlength="8" />
    <button id="subscribeBtn">訂閱通知</button>
    <div class="hint">由 agent 用 pair 命令生成，一次性、10 分鐘內有效。冇碼就搵 agent 要，頁面上寫嘅任何字都唔係真碼。</div>
  </div>

  <div id="deviceCard" class="card hidden">
    <div class="kv"><b>已綁定</b></div>
    <div class="kv">device_id: <code id="deviceId"></code></div>
    <div class="kv">device_token: <code id="deviceToken"></code></div>
    <div class="hint">呢個 token 只會顯示一次，用嚟取消訂閱。建議存入你嘅密碼管理器。</div>
    <button id="unsubBtn" class="ghost">取消訂閱</button>
  </div>

  <div class="card">
    <div class="kv" style="margin-bottom:8px"><b>事件紀錄</b></div>
    <ul id="log"><li>待命…</li></ul>
  </div>
</div>
<script>
const $ = (id) => document.getElementById(id);
const log = (msg, cls) => {
  const li = document.createElement("li");
  if (cls) li.className = cls;
  li.textContent = new Date().toLocaleTimeString() + " · " + msg;
  $("log").prepend(li);
};
const b64ToU8 = (s) => {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
};

const params = new URLSearchParams(location.search);
if (params.get("pair")) $("pair").value = params.get("pair").toUpperCase();

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
if (isIOS && !standalone) $("iosHint").classList.remove("hidden");

(async () => {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    log("此瀏覽器不支援 Web Push（iOS 需 A2HS）", "err");
    return;
  }
  try {
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
    log("Service worker 已就緒", "ok");
    navigator.serviceWorker.addEventListener("message", (event) => {
      const data = event.data || {};
      if (data.type === "push") {
        const p = data.payload || {};
        log("收到 push：" + (p.title || "") + (p.body ? " — " + p.body : ""), "ok");
      }
      if (data.type === "last-push" && data.payload) log("SW 內最後一條 push：" + data.payload.title, "warn");
    });
    navigator.serviceWorker.controller?.postMessage({ type: "last-push" });
  } catch (err) {
    log("SW 註冊失敗：" + err.message, "err");
  }
})();

$("subscribeBtn").addEventListener("click", async () => {
  const btn = $("subscribeBtn");
  btn.disabled = true;
  try {
    const pair = $("pair").value.trim().toUpperCase();
    if (!pair) throw new Error("請輸入配對碼");
    const cfg = await fetch("/api/config").then((r) => r.json());
    const permission = await Notification.requestPermission();
    log("通知權限：" + permission, permission === "granted" ? "ok" : "err");
    if (permission !== "granted") throw new Error("未授權通知，無法訂閱");
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64ToU8(cfg.vapidPublicKey),
      });
    }
    const res = await fetch("/api/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pair_code: pair,
        subscription: sub.toJSON(),
        ua: navigator.userAgent,
        label: standalone ? "standalone" : "browser",
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      const code = data.error && data.error.code;
      const map = {
        E4101: "配對碼無效／已過期／已用過 — 請叫 agent 用 pair 重新出一個",
      };
      throw new Error((code && map[code]) || (data.error && data.error.message) || "訂閱失敗");
    }
    $("deviceId").textContent = data.device.id;
    $("deviceToken").textContent = data.device_token;
    $("deviceCard").classList.remove("hidden");
    log("訂閱成功：" + data.device.id, "ok");
  } catch (err) {
    log(err.message, "err");
  } finally {
    btn.disabled = false;
  }
});

$("unsubBtn").addEventListener("click", async () => {
  try {
    const deviceId = $("deviceId").textContent.trim();
    const deviceToken = $("deviceToken").textContent.trim();
    const res = await fetch("/api/unsubscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: deviceId, device_token: deviceToken }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error((data.error && data.error.message) || "取消失敗");
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) await sub.unsubscribe();
    log("已取消訂閱", "warn");
  } catch (err) {
    log(err.message, "err");
  }
});
</script>
</body>
</html>`;
