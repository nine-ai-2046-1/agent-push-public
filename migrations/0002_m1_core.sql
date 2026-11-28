-- agent-push :: M1 additions
-- 1) devices.token_hash —— 取消訂閱用的裝置憑證（只存 SHA-256）
-- 2) system user —— API key 擁有者（單租戶 POC）

ALTER TABLE devices ADD COLUMN token_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_devices_endpoint ON devices(endpoint);

INSERT OR IGNORE INTO users (id, handle, created_at)
VALUES ('system', 'system', '2026-11-01T00:00:00.000Z');
