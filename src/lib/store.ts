/** D1 access layer. All SQL is bound — no string interpolation with user input. */

import { fromB64url, hex, randomBytes, toB64url } from "./b64";
import { ApiError, ERR } from "./http";

export interface UserRow {
  id: string;
  handle: string;
  created_at: string;
}

export interface DeviceRow {
  id: string;
  user_id: string;
  endpoint: string;
  keys_p256dh: string;
  keys_auth: string;
  ua: string | null;
  label: string | null;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return hex(digest);
}

export function newId(prefix: string): string {
  return `${prefix}_${toB64url(randomBytes(12))}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export async function getUserByHandle(db: D1Database, handle: string): Promise<UserRow | null> {
  return db
    .prepare("SELECT id, handle, created_at FROM users WHERE handle = ?1")
    .bind(handle)
    .first<UserRow>();
}

export async function ensureUser(db: D1Database, handle: string): Promise<UserRow> {
  const existing = await getUserByHandle(db, handle);
  if (existing) return existing;
  const row: UserRow = { id: newId("usr"), handle, created_at: nowIso() };
  await db
    .prepare("INSERT INTO users (id, handle, created_at) VALUES (?1, ?2, ?3)")
    .bind(row.id, row.handle, row.created_at)
    .run();
  return row;
}

export async function listDevices(db: D1Database, userId: string): Promise<DeviceRow[]> {
  const { results } = await db
    .prepare(
      "SELECT * FROM devices WHERE user_id = ?1 ORDER BY created_at DESC",
    )
    .bind(userId)
    .all<DeviceRow>();
  return results ?? [];
}

export async function activeDevices(
  db: D1Database,
  userId: string,
  deviceId?: string,
): Promise<DeviceRow[]> {
  const rows = await listDevices(db, userId);
  return rows.filter((row) => row.revoked_at === null && (!deviceId || row.id === deviceId));
}

export async function upsertDevice(
  db: D1Database,
  input: {
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    ua?: string;
    label?: string;
  },
): Promise<{ device: DeviceRow; deviceToken: string }> {
  const deviceToken = toB64url(randomBytes(32));
  const tokenHash = await sha256Hex(deviceToken);
  const existing = await db
    .prepare("SELECT * FROM devices WHERE endpoint = ?1")
    .bind(input.endpoint)
    .first<DeviceRow>();

  if (existing) {
    // Re-subscribing the same endpoint (e.g. key rotation) refreshes keys in place.
    await db
      .prepare(
        `UPDATE devices
            SET user_id = ?2, keys_p256dh = ?3, keys_auth = ?4, ua = ?5, label = ?6,
                last_seen_at = ?7, revoked_at = NULL, token_hash = ?8
          WHERE id = ?1`,
      )
      .bind(
        existing.id,
        input.userId,
        input.p256dh,
        input.auth,
        input.ua ?? null,
        input.label ?? null,
        nowIso(),
        tokenHash,
      )
      .run();
    return { device: { ...existing, user_id: input.userId, revoked_at: null }, deviceToken };
  }

  const row: DeviceRow = {
    id: newId("dev"),
    user_id: input.userId,
    endpoint: input.endpoint,
    keys_p256dh: input.p256dh,
    keys_auth: input.auth,
    ua: input.ua ?? null,
    label: input.label ?? null,
    created_at: nowIso(),
    last_seen_at: nowIso(),
    revoked_at: null,
  };
  await db
    .prepare(
      `INSERT INTO devices
         (id, user_id, endpoint, keys_p256dh, keys_auth, ua, label, created_at, last_seen_at, revoked_at, token_hash)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, ?10)`,
    )
    .bind(
      row.id,
      row.user_id,
      row.endpoint,
      row.keys_p256dh,
      row.keys_auth,
      row.ua,
      row.label,
      row.created_at,
      row.last_seen_at,
      tokenHash,
    )
    .run();
  return { device: row, deviceToken };
}

export async function revokeDevice(
  db: D1Database,
  deviceId: string,
  deviceToken: string,
): Promise<boolean> {
  const tokenHash = await sha256Hex(deviceToken);
  const row = await db
    .prepare("SELECT id, token_hash FROM devices WHERE id = ?1")
    .bind(deviceId)
    .first<{ id: string; token_hash: string | null }>();
  if (!row) throw ERR.notFound("Unknown device");
  if (row.token_hash !== tokenHash) throw ERR.forbidden("Device token does not match");
  await db.prepare("UPDATE devices SET revoked_at = ?2 WHERE id = ?1").bind(deviceId, nowIso()).run();
  return true;
}

export async function markDeviceGone(db: D1Database, deviceId: string): Promise<void> {
  await db.prepare("UPDATE devices SET revoked_at = ?2 WHERE id = ?1").bind(deviceId, nowIso()).run();
}

export async function createPairCode(db: D1Database, userId: string, ttlSeconds = 600): Promise<string> {
  // 8 chars, unambiguous alphabet, one-time, short-lived.
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  const bytes = randomBytes(8);
  for (let i = 0; i < 8; i++) code += alphabet[bytes[i]! % alphabet.length];
  const created = new Date();
  const expires = new Date(created.getTime() + ttlSeconds * 1000);
  await db
    .prepare(
      "INSERT INTO pair_codes (code, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
    )
    .bind(code, userId, created.toISOString(), expires.toISOString())
    .run();
  return code;
}

export async function consumePairCode(db: D1Database, code: string): Promise<string> {
  const row = await db
    .prepare("SELECT code, user_id, expires_at, used_at FROM pair_codes WHERE code = ?1")
    .bind(code.toUpperCase())
    .first<{ code: string; user_id: string; expires_at: string; used_at: string | null }>();
  if (!row) throw ERR.gone("Pair code not found");
  if (row.used_at) throw ERR.gone("Pair code already used");
  if (row.expires_at < nowIso()) throw ERR.gone("Pair code expired");
  await db.prepare("UPDATE pair_codes SET used_at = ?2 WHERE code = ?1").bind(row.code, nowIso()).run();
  return row.user_id;
}

export async function createApiKey(
  db: D1Database,
  name: string | undefined,
): Promise<{ id: string; key: string; masked: string }> {
  const rawKey = `ap_${toB64url(randomBytes(24))}`;
  const keyHash = await sha256Hex(rawKey);
  const masked = `${rawKey.slice(0, 8)}…${rawKey.slice(-4)}`;
  const id = newId("key");
  await db
    .prepare(
      "INSERT INTO api_keys (id, user_id, key_hash, name, created_at, masked) VALUES (?1, 'system', ?2, ?3, ?4, ?5)",
    )
    .bind(id, keyHash, name ?? null, nowIso(), masked)
    .run();
  return { id, key: rawKey, masked };
}

/** Admin listing: never returns key material, only the masked label. */
export async function listApiKeys(db: D1Database): Promise<
  Array<{
    id: string;
    name: string | null;
    masked: string | null;
    created_at: string;
    last_used_at: string | null;
    revoked_at: string | null;
    rotated_at: string | null;
  }>
> {
  const { results } = await db
    .prepare(
      `SELECT id, name, masked, created_at, last_used_at, revoked_at, rotated_at
         FROM api_keys ORDER BY created_at DESC LIMIT 100`,
    )
    .all<{
      id: string;
      name: string | null;
      masked: string | null;
      created_at: string;
      last_used_at: string | null;
      revoked_at: string | null;
      rotated_at: string | null;
    }>();
  return results ?? [];
}

export async function revokeApiKey(db: D1Database, id: string): Promise<boolean> {
  const row = await db.prepare("SELECT id, revoked_at FROM api_keys WHERE id = ?1").bind(id).first<{
    id: string;
    revoked_at: string | null;
  }>();
  if (!row) throw ERR.notFound("Unknown API key");
  if (row.revoked_at) return false;
  await db.prepare("UPDATE api_keys SET revoked_at = ?2 WHERE id = ?1").bind(id, nowIso()).run();
  return true;
}

/** Revoke the old key and mint a fresh one carrying the same name. */
export async function rotateApiKey(
  db: D1Database,
  id: string,
): Promise<{ id: string; key: string; masked: string; replaced: string }> {
  const row = await db.prepare("SELECT id, name, revoked_at FROM api_keys WHERE id = ?1").bind(id).first<{
    id: string;
    name: string | null;
    revoked_at: string | null;
  }>();
  if (!row) throw ERR.notFound("Unknown API key");
  const now = nowIso();
  await db.prepare("UPDATE api_keys SET revoked_at = ?2, rotated_at = ?2 WHERE id = ?1").bind(row.id, now).run();
  const created = await createApiKey(db, row.name ?? undefined);
  return { ...created, replaced: row.id };
}

/** Admin kill-switch for a lost device (no device token required). */
export async function revokeDeviceAsAdmin(db: D1Database, deviceId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT id, revoked_at FROM devices WHERE id = ?1")
    .bind(deviceId)
    .first<{ id: string; revoked_at: string | null }>();
  if (!row) throw ERR.notFound("Unknown device");
  if (row.revoked_at) return false;
  await db.prepare("UPDATE devices SET revoked_at = ?2 WHERE id = ?1").bind(deviceId, nowIso()).run();
  return true;
}

export async function verifyApiKey(db: D1Database, token: string | undefined): Promise<string> {
  if (!token) throw ERR.unauthorized();
  const keyHash = await sha256Hex(token);
  const row = await db
    .prepare("SELECT id FROM api_keys WHERE key_hash = ?1 AND revoked_at IS NULL")
    .bind(keyHash)
    .first<{ id: string }>();
  if (!row) throw ERR.unauthorized("Invalid API key");
  await db.prepare("UPDATE api_keys SET last_used_at = ?2 WHERE id = ?1").bind(row.id, nowIso()).run();
  return row.id;
}

export async function recordSend(
  db: D1Database,
  input: {
    userId: string;
    deviceCount: number;
    okCount: number;
    failCount: number;
    payloadBytes: number;
  },
): Promise<string> {
  const id = newId("snd");
  await db
    .prepare(
      "INSERT INTO sends (id, user_id, device_count, ok_count, fail_count, payload_bytes, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )
    .bind(
      id,
      input.userId,
      input.deviceCount,
      input.okCount,
      input.failCount,
      input.payloadBytes,
      nowIso(),
    )
    .run();
  return id;
}

/** Defensive validation of a Web Push subscription object coming from a client. */
export function parseSubscription(value: unknown): {
  endpoint: string;
  p256dh: string;
  auth: string;
} {
  if (typeof value !== "object" || value === null) throw ERR.badRequest("subscription is required");
  const subscription = value as Record<string, unknown>;
  const endpoint = subscription.endpoint;
  const keys = subscription.keys;
  if (typeof endpoint !== "string" || !/^https:\/\//.test(endpoint)) {
    throw ERR.badRequest("subscription.endpoint must be an https URL");
  }
  if (endpoint.length > 512) throw ERR.badRequest("subscription.endpoint is too long");
  if (typeof keys !== "object" || keys === null) throw ERR.badRequest("subscription.keys is required");
  const { p256dh, auth } = keys as Record<string, unknown>;
  if (typeof p256dh !== "string" || typeof auth !== "string") {
    throw ERR.badRequest("subscription.keys must contain p256dh and auth");
  }
  try {
    if (fromB64url(p256dh).length !== 65) throw ERR.badRequest("Invalid p256dh key");
    if (fromB64url(auth).length !== 16) throw ERR.badRequest("Invalid auth secret");
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw ERR.badRequest("Invalid subscription keys");
  }
  return { endpoint, p256dh, auth };
}
