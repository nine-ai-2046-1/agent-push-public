---
name: nine-agent-push
description: 用 iPhone／手機收 Agent 推送通知。當 agent 要主動通知用戶（任務完成、構建失敗、長任務跑完、需要人決策、定時提醒），或要查已綁定裝置、重新配對、取消訂閱時使用。句內出現「通知我」「推播」「push 我」「手機響」「send 個 notification」等亦適用。
---

# nine-agent-push — Agent → 手機 推送通知

一個自建 Web Push 服務（Cloudflare Worker + D1），讓任何 agent 可以一句命令，把通知送到用戶已訂閱的 iPhone／瀏覽器。

- Worker：`https://<your-worker>.workers.dev`
- CLI：`agent-push`
- 訂閱端：iOS 必須「加入主畫面」(A2HS)，否則收不到

## 安裝 CLI

本 Skill 只講**用法**，唔重複安裝步驟。安裝（Node 18+、`npm link`、零依賴、config 位置、權限 600/700）一律以 repo 文件為準：

- 中文：`README.md` → 〈安裝 CLI（Node 18+，零依賴）〉
- English: `README.md` → “Install the CLI”
- 兩者都係同一份 `../README.md`（與本檔案同 repo，路徑相對 `skill/`）

檢查已裝好冇：`agent-push --version` → 應該有輸出；跟住跳去下面「前置」。

## 何時用

| 情境 | 用邊個命令 |
|---|---|
| 任務完成／失敗，要通知用戶 | `send` |
| 用戶換手機，要重新綁定 | `pair` |
| 想知道邊部機綁咗 | `devices` |
| 查最近發過乜 | `sends` |
| 用戶話「收唔到」 | `doctor` → `send --device` 單發排查 |

唔好用嚟：發 SMS／WhatsApp、群發給陌生人、代替正式告警系統（無 SLA、無重試隊列）。

## 前置（每次先確認）

```bash
agent-push doctor --handle your-handle
```

`doctor` 8 項全 pass 才可以發送。若 `config exists` 是 false：

```bash
agent-push init --base https://<your-worker>.workers.dev --key ap_xxx --handle your-handle
```

API key 由 admin 端簽發（`POST /api/admin/keys`，帶 `ADMIN_TOKEN`），**不要**把 key 寫入 commit、log、或回覆正文。

## 核心命令

```bash
# 發一條通知（最常用）
agent-push send --handle your-handle --title "構建完成" --body "123 tests passed" --url /builds/42

# 只發給某一部機
agent-push send --handle your-handle --device dev_xxxx --title "測試"

# 生成一次性配對碼（給新裝置用）
agent-push pair --handle your-handle
# → pair code: XXXXXXXX, subscribe: https://.../?pair=XXXXXXXX, 600s

# 列出裝置（只露 push host，不露 endpoint）
agent-push devices --handle your-handle

# 最近 20 條發送紀錄
agent-push sends --handle your-handle
```

`send` 的 flag：`--body`、`--url`、`--device`、`--urgency low|normal|high`、`--ttl <秒>`、`--tag`。
`--tag` 相同時，同一部機的舊通知會被新通知取代（適合「進度更新」類）。

## 判斷成敗（要睇 exit code，唔好只睇 stdout）

| 情況 | stdout | exit |
|---|---|---|
| 全部成功 | `ok 1 fail 0`，HTTP 200 | 0 |
| 全部失敗（如裝置已失效） | `ok 0 fail 1` | **1** |
| 裝置被 push service 判 410 | `gone (pruned)`，DB 自動 revoke | 1 |
| 配對碼過期／已用 | HTTP 410 E4101 | 1 |
| 未 config | `No Worker URL configured…` | 1 |

有 `gone` 代表該裝置已死（用戶刪了 app 或重裝），叫用戶重新 `pair`。

## 用戶端流程（iOS，教用戶照做）

1. Safari 開 `https://<your-worker>.workers.dev/?pair=<CODE>`
2. **分享 → 加入主畫面**
3. 由**主畫面圖示**開啟（普通 Safari 分頁收不到 push）
4. 按「訂閱通知」→ 允許通知
5. 見到 `已綁定 device_id: dev_…` 才算成功

配對碼一次性、600 秒。用戶話「登記好了」時，**必須**用 `devices` 核對有無新裝置，不要只信口頭確認。

## 常見坑

| 症狀 | 原因 | 處理 |
|---|---|---|
| 頁面打碼後冇反應／失敗 | 打了頁面上的 placeholder 假碼 | 頁面已改提示；真碼只由 `pair` 生成 |
| 收不到通知但 ok=1 | iPhone Focus／通知摘要 | 叫用戶檢查「專注模式」、或開 app 看事件紀錄 |
| `No active devices` | 裝置全部 revoked | 重新 `pair` |
| `Unauthorized` | key 被 rotate／revoke | 向 admin 要新 key，再 `init` |
| 429 E4290 | 觸發 rate limit（send 20/min per handle） | 等 retry 秒數，或合併通知 |

## 安全邊界

- 只發給已用一次性配對碼訂閱過、且未 revoke 的裝置。
- 單次 payload 上限：title 200 / body 1000 / url 512 字元；超出自動 400。
- endpoint（capability URL）永不回傳、不寫 log、不進 audit 表。
- 不要為同一個 handle 建立第二個 user 來繞過 rate limit。

## 驗證

```bash
node skill/verify-skill.mjs          # 檢查本文檔命令 ↔ CLI ↔ live 服務一致
node scripts/abuse-drill.mjs         # 安全 drill
```
