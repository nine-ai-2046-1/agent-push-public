# 安全模型 / Security Model

## 資產與信任邊界 / Assets and trust boundary

| 資產 | 在哪 | 泄露後果 |
|---|---|---|
| VAPID 私鑰 | Worker secret | 可冒充本服務向任何已訂閱裝置發推送 |
| `ADMIN_TOKEN` | Worker secret | 可簽發／輪換 key、撒銷任意裝置 |
| API key（`ap_…`） | 呼叫方 config（600） | 可發送通知、讀裝置清單、開配對碼 |
| device endpoint | D1（永不外露） | 是一條 capability URL，可用來直接推送該裝置 |
| `device_token` | 只在訂閱成功時回一次（D1 只存 SHA-256） | 可取消該裝置訂閱 |

信任邊界：`agent / CLI → Worker` 用 Bearer API key；`Worker → push service` 用 VAPID ES256；`push service → 手機` 用 RFC 8291 公鑰加密。Worker 本身**不保存**任何明文訊息內容——payload 只在一次請求的記憶體中存在，D1 只記 `payload_bytes`。

## 已實施的控制 / Controls in place

| 控制 | 實作 | 驗證 |
|---|---|---|
| 憑證只存 hash | API key / device token 都存 SHA-256 | `store.ts`，admin list 只回 `masked` |
| 配對碼一次性 + 短命 | 8 字元、32 字元字母表、600s、`used_at` 寫入 | drill 6b：replay → 410 |
| 常數時間比較 | `safeEqual` 用於 ADMIN_TOKEN | 程式碼審查 |
| 輸入驗證 | 長度上限、https 必須、p256dh 必須 65 bytes、auth 16 bytes | drill 4、5 |
| 裝置憑證綁定 | 取消訂閱要 `device_id + device_token` | drill 7：錯 token → 403 |
| 失效自動清理 | push 服務回 404/410 → DB 即時 revoke | e2e-live 第 5 項 |
| 限流 | D1 fixed-window（見 API.md 限流總表） | drill 10：429 |
| Key 生命週期 | create / revoke / rotate（舊 key 即時失效） | drill 11：rotate 後舊 401 |
| 遺失裝置 kill-switch | `POST /api/admin/devices/revoke`，免 device_token | drill 清理步驟 |
| endpoint 不外露 | `/api/devices` 只回 `endpoint_host` | e2e-live |
| 安全標頭 | `no-store`、`nosniff`、HSTS、`no-referrer` | `lib/http.ts` |
| 資料保留 | 每日 cron 清 48h 前 rate-limit 窗口 + 過期未用配對碼 | `scheduled` handler |

## 威脅模型摘要 / Threat summary

| # | 威脅 | 現狀 | 殘餘風險 |
|---|---|---|---|
| T1 | API key 泄露 | 可 rotate / revoke；key 有 `last_used_at` | 泄露期間可發通知，故 `send:handle` 20/min 封頂 |
| T2 | 配對碼被暴力猜測 | 每 IP 20 次/小時 + 40-bit 熵 | 分散 IP 攻擊理論上仍可能，但 600s 窗口內不可行 |
| T3 | 惡意裝置搶佔 handle | 需要有效配對碼 | 配對碼只由持 key 方簽發 |
| T4 | endpoint 泄露 | 只回 host；不入 log | D1 被讀則全暴露（需 CF 帳號保護） |
| T5 | 訊息內容泄露 | payload 只存在記憶體；加密到裝置公鑰 | push 服務可見路由 metadata（時間、大小），設計上不可避免 |
| T6 | 通知轟炸 | 20/min per handle、60/min per key | 多 handle 可繞過；建議一 handle 對應一人 |
| T7 | 偽造 push | VAPID 私鑰簽 JWT，`aud` 逐 endpoint | 私鑰泄露即全破，故只在 secret 內 |
| T8 | 重放舊通知 | `Topic` 由 tag 派生，push 服務端去重 | 無簽章時間戳，語意上仍是「最新者勝」 |
| T9 | 大 payload DoS | title 200 / body 1000 / url 512；record 4096 | 無全局 body 上限以外的成本控制 |
| T10 | Admin token 暴力破解 | 32-byte 隨機 + 常數時間比較 + 20/min/IP | 無法在合理時間內猜中 |
| T11 | 內部錯誤泄露細節 | `errorResponse` 只回 code + message；stack 只進 log | 非 ApiError 會回 `E5001` 及原文 message |

## 驗證方式 / How to verify

所有控制都可以自己重現，唔使信文檔：

```bash
node scripts/abuse-drill.mjs      # 需要 ADMIN_TOKEN + 已部署的 Worker
```

COVERS: no key / forged key / unknown handle / oversized title / insecure endpoint /
pair-code replay / wrong device token / pair minting rate limit / key rotation.
逐項預期狀態碼見 `scripts/abuse-drill.mjs` 的 `drills` 定義。

## 已知限制 / Known gaps

1. **無審計表**：誰在何時撒銷了 key／裝置，只有 log，沒有結構化表。若要多方共用，建議加 `audit_events`。
2. **限流是 fixed-window**：窗口邊界可短暫放行 2 倍流量。可接受，若要精準需 Durable Object。
3. **多 handle 可繞過 per-handle 限流**：設計上一人一 handle。
4. **`BadWebPushTopic` 陷阱**：實測某些 raw tag（如 13 字元）會被 Apple 拒 400。已改為 SHA-256 派生 22 字元 Topic；**不要**還原成直接傳 tag。
5. **無端到端可驗證簽章**：payload 未簽章，收端信任 push 服務的 TLS 與 VAPID。

## Incident playbook

| 事件 | 立即動作 |
|---|---|
| API key 疑似外泄 | `POST /api/admin/keys/rotate` 對該 key；通知使用者重跑 `init` |
| 手機遺失 | `POST /api/admin/devices/revoke` 指定 `device_id` |
| VAPID 私鑰外泄 | 換 key pair → 所有裝置重新訂閱（舊訂閱全失效，這是預期行為） |
| 異常發送量 | `wrangler tail` 看 `send` 來源 IP；必要時 rotate key 並檢查 `sends` 表 |
