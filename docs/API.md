# API 參考 / API Reference

Base URL: `https://<your-worker>.workers.dev`

所有回應都是 JSON，並帶 `cache-control: no-store`。錯誤格式固定：

```json
{ "ok": false, "error": { "code": "E4003", "message": "Invalid API key" } }
```

認證兩種：`Authorization: Bearer ap_…`（一般 API）、`Authorization: Bearer <ADMIN_TOKEN>`（admin 端點）。

---

## 公開端點 / Public

### `GET /api/health`
健康檢查。`d1.status` 非 `ok` 時回 503。

```json
{ "ok": true, "service": "agent-push", "version": "0.2.1", "d1": { "status": "ok", "latency_ms": 2 }, "ts": "…" }
```

### `GET /api/config`
回傳 VAPID 公鑰，訂閱頁用它 `pushManager.subscribe`。

```json
{ "ok": true, "service": "agent-push", "version": "0.2.1", "vapidPublicKey": "<your-vapid-public-key>" }
```

### `GET /api/version`
`{ "service": "agent-push", "version": "0.2.1" }`

### `POST /api/subscribe`
用一次性配對碼把一部裝置綁定到某 handle。**唔需要** API key（配對碼本身就是憑證）。

```json
{
  "pair_code": "XXXXXXXX",
  "subscription": { "endpoint": "https://web.push.apple.com/…", "keys": { "p256dh": "…", "auth": "…" } },
  "ua": "Mozilla/5.0 (iPhone…)",
  "label": "standalone"
}
```

成功 201，`device_token` **只出現這一次**（資料庫只存 SHA-256）：

```json
{ "ok": true, "device": { "id": "dev_…", "created_at": "…", "label": "standalone" }, "device_token": "…" }
```

| 情況 | 狀態 | code |
|---|---|---|
| 配對碼不存在／已用／逾期 | 410 | E4101 |
| endpoint 非 https、p256dh 不是 65 bytes、auth 不是 16 bytes | 400 | E4001 |
| 每 IP 每小時超過 20 次 | 429 | E4290 |

### `POST /api/unsubscribe`
```json
{ "device_id": "dev_…", "device_token": "…" }
```
成功 `{ "ok": true }`；token 不符 → 403 E4004；裝置不存在 → 404 E4004。

---

## 需要 API key / API key required

### `POST /api/pair`
```json
{ "handle": "your-handle", "ttl_seconds": 600 }
```
201：`{ "ok": true, "handle": "your-handle", "pair_code": "XXXXXXXX", "expires_in_seconds": 600, "subscribe_url": "/?pair=XXXXXXXX" }`

限流：每個 key 30/小時、每個 handle 10/小時。

### `GET /api/devices?handle=your-handle`
只露 `endpoint_host`，**永不**回傳完整 endpoint（capability URL）。

```json
{ "ok": true, "user": { "id": "usr_…", "handle": "your-handle" },
  "devices": [{ "id": "dev_…", "label": "standalone", "ua": "…", "created_at": "…",
                "last_seen_at": "…", "revoked": false, "endpoint_host": "web.push.apple.com" }] }
```

### `POST /api/send`
```json
{
  "handle": "your-handle",
  "title": "Build finished",
  "body": "123 tests passed",
  "url": "/builds/42",          // 必須係 /path 或 https:// URL，其他一律 400
  "device_id": "dev_…",        // 可選：只發一部
  "urgency": "normal",          // very-low | low | normal | high
  "ttl_seconds": 86400,
  "tag": "build-42"             // 同 tag 會取代同裝置上一條通知
}
```

```json
{ "ok": true, "send_id": "snd_…", "handle": "your-handle", "device_count": 1, "ok_count": 1, "fail_count": 0,
  "results": [{ "device_id": "dev_…", "outcome": "ok", "status": 201, "attempts": 1 }] }
```

`outcome`：`ok` / `gone`（push 服務回 404/410，DB 自動 revoke）/ `retryable`（429 或 5xx，重試一次）/ `error`（其他 4xx）。
回應 HTTP 一律 **200**（即使全部失敗）；`ok` 只在至少一部成功時為 true，全部失敗時 CLI 會 exit 1。

限流：每個 key 60/分鐘、每個 handle 20/分鐘。

### `GET /api/sends?handle=your-handle`
最近 20 條：`{ ok, sends: [{ id, device_count, ok_count, fail_count, payload_bytes, created_at }] }`

---

## Admin（ADMIN_TOKEN）

| 端點 | 作用 |
|---|---|
| `GET /api/admin/keys` | 列出 key：`id / name / masked / created_at / last_used_at / revoked_at`，唔會回 key 本體 |
| `POST /api/admin/keys` | `{ "name": "cli" }` → 201 `{ id, api_key, masked }`；`api_key` 只此一次 |
| `POST /api/admin/keys/revoke` | `{ "id": "key_…" }` |
| `POST /api/admin/keys/rotate` | `{ "id": "key_…" }` → 舊 key 即時失效，回新 `api_key` |
| `POST /api/admin/devices/revoke` | `{ "device_id": "dev_…" }`，唔需要 device_token（手機遺失時用） |

全部 admin 端點：每 IP 每分鐘 20 次。

---

## 錯誤碼 / Error codes

| code | HTTP | 意思 |
|---|---|---|
| E4001 | 400 | 參數不合法（過長、格式錯、非 https、key 長度錯） |
| E4003 | 401 | 缺 credentials 或 API key 無效／已撒銷 |
| E4004 | 403 / 404 | 權限不足（device token 不符、admin token 錯）／資源不存在 |
| E4005 | 405 | 方法不對 |
| E4101 | 410 | 配對碼或裝置已失效（gone） |
| E4290 | 429 | 觸發限流，訊息內有 retry 秒數 |
| E5001 | 500 | 未預期錯誤 |
| E5002 | 500 | VAPID 金鑰未設定 |

## 限流總表 / Rate limits

| Bucket | 上限 | 窗口 |
|---|---|---|
| `subscribe:ip:<ip>` | 20 | 1 小時 |
| `unsub:ip:<ip>` | 30 | 1 小時 |
| `pair:key:<key>` | 30 | 1 小時 |
| `pair:handle:<handle>` | 10 | 1 小時 |
| `send:key:<key>` | 60 | 1 分鐘 |
| `send:handle:<handle>` | 20 | 1 分鐘 |
| `read:key:<key>` | 120 | 1 分鐘 |
| `admin:ip:<ip>` | 20 | 1 分鐘 |
