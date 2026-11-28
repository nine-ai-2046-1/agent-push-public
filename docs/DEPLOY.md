# 部署 Runbook / Deploy Guide

> 對象：你自己或另一個 agent，要由零起一個新實例，或者接手維護現有實例。

## 0. 前置 / Prerequisites

| 項目 | 版本 | 檢查 |
|---|---|---|
| Node | ≥ 18（內建 `fetch`、WebCrypto） | `node -v` |
| Cloudflare 帳號 | 有 Workers + D1 權限 | `npx wrangler whoami` |
| 依賴 | `npm i`（wrangler、typescript 已列為 devDependency） | `npx wrangler --version` |

`wrangler whoami` 若顯示已登入（OAuth token 會自動 refresh），**不需要**任何瀏覽器授權步驟。

## 1. 建立 D1 並套 migration

```bash
cp wrangler.toml.example wrangler.toml      # 一次；填 account_id / database_id / VAPID_PUBLIC_KEY
npx wrangler d1 create agent-push-db        # 一次；把回傳的 database_id 貼入 wrangler.toml
npx wrangler d1 migrations apply agent-push-db --remote
```

Migration 順序（不可跳）：

| 檔案 | 內容 |
|---|---|
| `0001_init.sql` | users / devices / api_keys / pair_codes / sends |
| `0002_m1_core.sql` | `devices.token_hash` + `system` user |
| `0003_m3_security.sql` | `rate_limits`、`api_keys.masked`、`api_keys.rotated_at` |

## 2. VAPID 金鑰

```bash
node -e '
const { webcrypto } = require("crypto");
(async () => {
  const kp = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign","verify"]);
  const pub = Buffer.from(await webcrypto.subtle.exportKey("raw", kp.publicKey)).toString("base64url");
  const jwk = await webcrypto.subtle.exportKey("jwk", kp.privateKey);
  console.log(JSON.stringify({ publicKey: pub, privateKeyJwk: JSON.stringify(jwk) }, null, 2));
})();
'
```

- 公鑰 → `wrangler.toml` 的 `[vars] VAPID_PUBLIC_KEY`
- 私鑰 JWK（整個 JSON 字串）→ `wrangler secret put VAPID_PRIVATE_KEY`
- `VAPID_SUBJECT` 放 `mailto:` 或 `https://` URL（push 服務會檢查）

**公鑰一旦發佈就不要換**，換了所有現存訂閱會靜默失效（需全部重新訂閱）。

## 3. Secrets

```bash
npx wrangler secret put VAPID_PRIVATE_KEY   # 貼 JWK 字串
npx wrangler secret put ADMIN_TOKEN         # 隨機 32 bytes，base64url
node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))'
```

## 4. 部署

```bash
npx tsc --noEmit          # 先 typecheck
npx wrangler deploy
```

成功會印出 `Current Version ID`。`[triggers] crons = ["0 4 * * *"]` 會同時生效（清 rate-limit 舊窗口 + 過期未用配對碼）。

## 5. 簽發第一條 API key

```bash
ADMIN=... curl -s -X POST https://<your-worker>.workers.dev/api/admin/keys \
  -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  -d '{"name":"cli"}'
```

回傳的 `api_key` 只出現一次，立即寫入 CLI config：

```bash
agent-push init --base https://<your-worker>.workers.dev --key ap_xxx --handle your-handle
```

## 6. 驗收（四層，全部要綠）

| 層 | 命令 | 預期 |
|---|---|---|
| 加密正確性 | `node scripts/verify-push.mjs` | `http_ece` 解密 MATCH、JWT VALID |
| API 契約 | `node scripts/e2e-live.mjs` | 6 項 PASS（含 410 自動 revoke） |
| CLI 可用性 | `agent-push doctor --handle your-handle` | 8/8 pass |
| 安全加固 | `node scripts/abuse-drill.mjs` | 12 drills pass |
| Skill 一致性 | `node skill/verify-skill.mjs` | 14/14 pass |
| 真機 | `agent-push pair` → iPhone A2HS → `send` | HTTP 201 且手機彈通知 |

## 7. 回滾 / Rollback

```bash
npx wrangler deployments list
npx wrangler rollback <version-id>      # 只回程式，不回 D1
```

D1 migration 只加不減（additive only）。要回收欄位請另寫 migration，不要手改 production 表。

## 8. 日常維護

| 頻率 | 動作 |
|---|---|
| 每週 | `node scripts/abuse-drill.mjs`（確認限流仍有效） |
| 每月 | `GET /api/admin/keys` 檢查有無長期未用的 key；rotate 舊 key |
| 出事 | `npx wrangler tail --format json`，搵 `push_failure` 的 `detail`（push 服務原文） |

## 常見部署錯誤

| 錯誤 | 原因 | 處理 |
|---|---|---|
| `VAPID keys are not configured` (E5002) | secret 未設或設錯（私鑰要整段 JSON 字串） | 重跑 `secret put`，再 deploy |
| `d1.status = "error"` | database_id 錯或 migration 未套 | 對 `wrangler.toml`、跑 migrations |
| `E4290` 在驗收時出現 | 上一輪 drill 用光了窗口 | 等窗口過去（或換 handle 測試） |
| `400 BadWebPushTopic` | 直接把 raw tag 塞進 `Topic` header | 已修正：tag 經 SHA-256 派生 22 字元 Topic，勿改回 |
