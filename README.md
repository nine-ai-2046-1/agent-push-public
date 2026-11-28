# agent-push

把「任務完成」直接推到你的手機。一個 Cloudflare Worker + D1，零第三方推送服務，唔需要 Firebase、唔需要 App Store 上架。

English quick start: [jump to English](#english)

---

# 中文

## 一句話講清楚

- 你部手機**訂閱**一次（5 步，做一次就夠）
- 之後 agent 用**一句命令**發通知，你手機就彈出
- 一個 `handle`（例如 `your-handle`）= 你。你所有裝置（iPhone、電腦 Chrome）都掛在同一個 handle 下

服務地址：`https://<your-worker>.workers.dev`

## 我想收到通知（新手機，做一次）

1. 叫 agent 出一個配對碼：`agent-push pair --handle your-handle` → 得到 8 位碼，例如 `XXXXXXXX`
2. iPhone 用 **Safari** 開 `https://<your-worker>.workers.dev/?pair=XXXXXXXX`
3. 按 **分享 → 加入主畫面**
4. 由**主畫面那個圖示**開啟（重要：普通 Safari 分頁收唔到推播）
5. 按「訂閱通知」→ 允許通知 → 見到 `已綁定 device_id: dev_…` 就成功

> 配對碼一次性，600 秒內有效。過期就叫 agent 再出。

## 我想發通知（一句命令）

```bash
agent-push send --handle your-handle --title "構建完成" --body "123 tests passed" --url /builds/42
```

就係咁多。手機收到的通知標題是「構建完成」，內容「123 tests passed」，點下去會開你指定的連結。

想指定某一部機（例如只發 iPhone，唔發電腦）：

```bash
agent-push devices --handle your-handle                  # 睇有邊幾部機，抄低 device id
agent-push send --handle your-handle --device dev_xxxx --title "只發呢部"
```

## 邊個會收到？

| 名詞 | 意思 |
|---|---|
| `handle` | 收件人代號，例如 `your-handle`。決定「邊個人收」 |
| `device` | 一部已訂閱的裝置（iPhone、電腦瀏覽器各算一部） |
| `device_token` | 該裝置的取消訂閱憑證，只在訂閱成功時顯示一次 |
| `pair code` | 一次性 8 位碼，用來讓一部新裝置加入某個 handle |

發送時：
- 只寫 `--handle` → 該 handle 下**所有**未取消的裝置都收到
- 加 `--device` → 只發那一部

## 收唔到點算

| 現象 | 原因 | 點做 |
|---|---|---|
| 手機完全冇反應 | 用 Safari 分頁訂閱，不是主畫面 App | 重新做第 3–5 步 |
| 見到「已綁定」但收唔到 | iPhone 專注模式／通知摘要 | 關專注模式；或開 App 看「事件紀錄」是否有 `收到 push` |
| 頁面打碼後報錯 | 打了頁面上的示範字，不是真碼 | 叫 agent 重新 `pair`，用新碼 |
| 命令 exit 1，寫 `gone (pruned)` | 裝置已失效（刪了 App／重裝） | 重新做訂閱 5 步 |
| `Unauthorized` | API key 被換掉 | 向 admin 拿新 key，再 `agent-push init` |
| `429` | 發得太密（同一 handle 每分鐘 20 條） | 等一陣，或合併成一條 |

## 換手機 / 取消訂閱

- **換機**：新機照「我想收到通知」做一次；舊機可以留著（不會收到重複內容），或叫 admin 撒銷
- **取消**：在訂閱頁按「取消訂閱」，或者用訂閱時那個 `device_token` 呼叫 `POST /api/unsubscribe`

## 進階

```bash
# 安裝 CLI（Node 18+，零依賴）
cd agent-push && npm link

# 初始化（只需一次，會先驗 health 再寫 config）
agent-push init --base https://<your-worker>.workers.dev --key ap_xxx --handle your-handle

# 自檢 8 項
agent-push doctor --handle your-handle
```

- CLI 設定檔：`~/.config/agent-push/config.json`（目錄 700、檔案 600）
- API key 永不完整顯示，只露 `ap_xxxx…1234`
- API 參考：[docs/API.md](docs/API.md)
- 部署 runbook：[docs/DEPLOY.md](docs/DEPLOY.md)
- 安全模型與限制：[docs/SECURITY.md](docs/SECURITY.md)
- 給 agent 用的 skill：[skill/SKILL.md](skill/SKILL.md)

---

# English

## One line

Subscribe your phone once. After that, one command from any agent makes the phone ring.

Service: `https://<your-worker>.workers.dev`

## Receive notifications (do this once)

1. Ask the agent for a pair code: `agent-push pair --handle your-handle` → e.g. `XXXXXXXX`
2. Open `https://<your-worker>.workers.dev/?pair=XXXXXXXX` in **Safari** on iPhone
3. Tap **Share → Add to Home Screen**
4. Open it from the **Home Screen icon** (a normal Safari tab cannot receive Web Push on iOS)
5. Tap **Subscribe**, allow notifications, and confirm you see `已綁定 device_id: dev_…`

Pair codes are single-use and expire in 600 seconds.

## Send a notification (one command)

```bash
agent-push send --handle your-handle --title "Build finished" --body "123 tests passed" --url /builds/42
```

Target a single device:

```bash
agent-push devices --handle your-handle
agent-push send --handle your-handle --device dev_xxxx --title "This phone only"
```

## Who receives it?

| Term | Meaning |
|---|---|
| `handle` | Recipient alias, e.g. `your-handle` |
| `device` | One subscribed device (an iPhone and a desktop browser count as two) |
| `pair code` | Single-use 8-char code that attaches a new device to a handle |

No `--device` → every active device under that handle. With `--device` → just that one.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Nothing arrives | Subscribed in a Safari tab, not the Home Screen app | Redo steps 3–5 |
| Device bound but silent | iOS Focus / notification summary | Turn off Focus, check the in-app event log |
| Error after entering a code | Typed a placeholder, not a real code | Ask the agent for a fresh `pair` code |
| `gone (pruned)` | Device is dead (app removed) | Re-subscribe |
| `Unauthorized` | API key rotated | Get a new key, re-run `init` |
| `429` | Too many sends (20/min per handle) | Wait, or merge into one notification |

## Install the CLI

```bash
cd agent-push && npm link
agent-push init --base https://<your-worker>.workers.dev --key ap_xxx --handle your-handle
agent-push doctor --handle your-handle
```

Config: `~/.config/agent-push/config.json` (dir 700, file 600).

Docs: [API](docs/API.md) · [Deploy](docs/DEPLOY.md) · [Security](docs/SECURITY.md) · [Agent skill](skill/SKILL.md)

## How it works (short version)

```
 agent / CLI ──POST /api/send──▶ Worker (VAPID ES256 + RFC 8291 aes128gcm)
                                   │
                                   ├──▶ web.push.apple.com ──▶ iPhone (PWA)
                                   └──▶ fcm.googleapis.com ──▶ Chrome / Edge
```

No Firebase SDK in the sender, no app store listing, no third-party push SaaS. The Worker holds the VAPID private key (secret) and the D1 database holds device subscriptions.
