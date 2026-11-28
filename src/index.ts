/**
 * agent-push :: Worker entry
 * M0 基線 (health/version) + M1 業務端點 (subscribe / unsubscribe / devices / pair / send)
 * + M2-lite 訂閱 PWA（page / sw / manifest）+ M3 安全（限流 / key 生命週期 / cron）。
 */

import { ApiError, ERR, bearerToken, errorResponse, json, optionalString, readJson, requireString } from "./lib/http";
import { INDEX_HTML, MANIFEST, SERVICE_WORKER } from "./page";
import {
  activeDevices,
  consumePairCode,
  createApiKey,
  createPairCode,
  ensureUser,
  getUserByHandle,
  listApiKeys,
  listDevices,
  markDeviceGone,
  parseSubscription,
  recordSend,
  revokeApiKey,
  revokeDevice,
  revokeDeviceAsAdmin,
  rotateApiKey,
  upsertDevice,
  verifyApiKey,
} from "./lib/store";
import { enforceLimit, purgeRateLimits } from "./lib/ratelimit";
import { vapidConfig, vapidPublicKey } from "./lib/vapid";
import { deliverPush } from "./lib/webpush";

export interface Env {
  DB: D1Database;
  SERVICE_VERSION?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  ADMIN_TOKEN?: string;
}

const SERVICE = "agent-push";

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "notifications=(self)",
} as const;

async function dbPing(db: D1Database | undefined): Promise<{ status: string; latency_ms?: number; error?: string }> {
  if (!db) return { status: "unbound" };
  const t0 = Date.now();
  try {
    await db.prepare("SELECT 1 AS ok").first();
    return { status: "ok", latency_ms: Date.now() - t0 };
  } catch (error) {
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

/** Constant-time-ish comparison for the bootstrap admin token. */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function requireAdmin(request: Request, env: Env): Promise<void> {
  if (!env.ADMIN_TOKEN) throw ERR.forbidden("ADMIN_TOKEN is not configured");
  const token = bearerToken(request);
  if (!token || !safeEqual(token, env.ADMIN_TOKEN)) throw ERR.unauthorized("Invalid admin token");
}

/** Best-effort client identity for rate limiting. Cloudflare always sets cf-connecting-ip. */
function clientIp(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown"
  );
}

async function requireApiKey(request: Request, env: Env): Promise<string> {
  return verifyApiKey(env.DB, bearerToken(request));
}

function requireMethod(request: Request, allowed: string[]): void {
  if (!allowed.includes(request.method)) throw ERR.methodNotAllowed(allowed.join(", "));
}

async function handleSubscribe(request: Request, env: Env, ip: string): Promise<Response> {
  requireMethod(request, ["POST"]);
  // Pair codes are 8 chars from a 32-char alphabet (~40 bits). Cap guesses per IP so
  // a leaked/guessed code cannot be brute-forced even inside its 10-minute window.
  await enforceLimit(env.DB, { bucket: `subscribe:ip:${ip}`, limit: 20, windowSeconds: 3600 });
  const body = await readJson(request);
  const pairCode = requireString(body, "pair_code", 16);
  const subscription = parseSubscription(body.subscription);
  const ua = optionalString(body, "ua", 512);
  const label = optionalString(body, "label", 64);

  const userId = await consumePairCode(env.DB, pairCode);
  const { device, deviceToken } = await upsertDevice(env.DB, {
    userId,
    endpoint: subscription.endpoint,
    p256dh: subscription.p256dh,
    auth: subscription.auth,
    ua,
    label,
  });

  return json(
    {
      ok: true,
      device: { id: device.id, created_at: device.created_at, label: device.label },
      // Returned exactly once; only its SHA-256 hash is persisted.
      device_token: deviceToken,
    },
    201,
  );
}

async function handleUnsubscribe(request: Request, env: Env, ip: string): Promise<Response> {
  requireMethod(request, ["POST"]);
  await enforceLimit(env.DB, { bucket: `unsub:ip:${ip}`, limit: 30, windowSeconds: 3600 });
  const body = await readJson(request);
  const deviceId = requireString(body, "device_id", 96);
  const deviceToken = requireString(body, "device_token", 128);
  await revokeDevice(env.DB, deviceId, deviceToken);
  return json({ ok: true });
}

async function handleDevices(request: Request, env: Env, url: URL): Promise<Response> {
  requireMethod(request, ["GET"]);
  const keyId = await requireApiKey(request, env);
  await enforceLimit(env.DB, { bucket: `read:key:${keyId}`, limit: 120, windowSeconds: 60 });
  const handle = url.searchParams.get("handle");
  if (!handle) throw ERR.badRequest("handle query parameter is required");
  const user = await getUserByHandle(env.DB, handle);
  if (!user) throw ERR.notFound("Unknown handle");
  const devices = await listDevices(env.DB, user.id);
  return json({
    ok: true,
    user: { id: user.id, handle: user.handle },
    devices: devices.map((device) => ({
      id: device.id,
      label: device.label,
      ua: device.ua,
      created_at: device.created_at,
      last_seen_at: device.last_seen_at,
      revoked: device.revoked_at !== null,
      // Never echo the full endpoint: it is a capability URL.
      endpoint_host: new URL(device.endpoint).host,
    })),
  });
}

async function handlePair(request: Request, env: Env): Promise<Response> {
  requireMethod(request, ["POST"]);
  const keyId = await requireApiKey(request, env);
  const body = await readJson(request);
  const handle = requireString(body, "handle", 64).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(handle)) {
    throw ERR.badRequest("handle must be 2-64 chars: a-z 0-9 . _ -");
  }
  // Pair codes are a capability: cap per key and per handle so a stolen key cannot
  // mint hundreds of codes (each one is a way to attach an attacker device).
  await enforceLimit(env.DB, { bucket: `pair:key:${keyId}`, limit: 30, windowSeconds: 3600 });
  await enforceLimit(env.DB, { bucket: `pair:handle:${handle}`, limit: 10, windowSeconds: 3600 });
  const user = await ensureUser(env.DB, handle);
  const ttl = Number(body.ttl_seconds ?? 600);
  const code = await createPairCode(env.DB, user.id, Number.isFinite(ttl) ? Math.min(Math.max(ttl, 60), 3600) : 600);
  return json(
    {
      ok: true,
      handle,
      pair_code: code,
      expires_in_seconds: Number.isFinite(ttl) ? Math.min(Math.max(ttl, 60), 3600) : 600,
      subscribe_url: `/?pair=${code}`,
    },
    201,
  );
}

/**
 * Notification deep links: same-origin paths ("/builds/42") or absolute https URLs.
 * Rejects protocol-relative ("//evil"), javascript:, data:, http:.
 */
function isSafeLink(value: string): boolean {
  if (value.startsWith("/") && !value.startsWith("//")) return true;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

async function handleSend(request: Request, env: Env, url: URL): Promise<Response> {
  requireMethod(request, ["POST"]);
  const keyId = await requireApiKey(request, env);
  const body = await readJson(request);
  const handle = requireString(body, "handle", 64).trim().toLowerCase();
  const title = requireString(body, "title", 200);
  const text = optionalString(body, "body", 1000) ?? "";
  const link = optionalString(body, "url", 512) ?? "/";
  if (!isSafeLink(link)) throw ERR.badRequest("url must be a /path or an https:// URL");
  const deviceId = optionalString(body, "device_id", 96);
  const ttlSeconds = Number(body.ttl_seconds ?? 86_400);
  const urgency = optionalString(body, "urgency", 16) ?? "normal";
  const tag = optionalString(body, "tag", 64);

  if (!["very-low", "low", "normal", "high"].includes(urgency)) {
    throw ERR.badRequest("urgency must be very-low | low | normal | high");
  }

  // Send is the expensive path (crypto + outbound push per device): 60/min per key,
  // and 20/min per handle so one agent cannot spam a human's phone.
  await enforceLimit(env.DB, { bucket: `send:key:${keyId}`, limit: 60, windowSeconds: 60 });

  const user = await getUserByHandle(env.DB, handle);
  if (!user) throw ERR.notFound("Unknown handle");
  await enforceLimit(env.DB, { bucket: `send:handle:${user.handle}`, limit: 20, windowSeconds: 60 });

  const devices = await activeDevices(env.DB, user.id, deviceId);
  if (devices.length === 0) throw ERR.gone("No active devices for this handle");

  const vapid = vapidConfig(env);
  const payload = { title, body: text, url: link, tag, at: new Date().toISOString() };

  // Bounded fan-out: at most 8 concurrent push requests.
  const results: Array<{ device_id: string; outcome: string; status: number; attempts: number }> = [];
  let payloadBytes = 0;
  for (let i = 0; i < devices.length; i += 8) {
    const batch = devices.slice(i, i + 8);
    const settled = await Promise.all(
      batch.map((device) =>
        deliverPush(
          { id: device.id, endpoint: device.endpoint, p256dh: device.keys_p256dh, auth: device.keys_auth },
          payload,
          vapid,
          { ttlSeconds: Number.isFinite(ttlSeconds) ? ttlSeconds : 86_400, urgency, messageId: tag },
        ),
      ),
    );
    for (const result of settled) {
      results.push({
        device_id: result.deviceId,
        outcome: result.outcome,
        status: result.status,
        attempts: result.attempts,
      });
      if (result.outcome === "gone") await markDeviceGone(env.DB, result.deviceId);
      if (result.detail) console.log("push_failure", result.deviceId, result.status, result.detail);
    }
  }

  payloadBytes = new TextEncoder().encode(JSON.stringify(payload)).length;
  const okCount = results.filter((r) => r.outcome === "ok").length;
  const sendId = await recordSend(env.DB, {
    userId: user.id,
    deviceCount: devices.length,
    okCount,
    failCount: devices.length - okCount,
    payloadBytes,
  });

  return json({
    ok: okCount > 0,
    send_id: sendId,
    handle,
    device_count: devices.length,
    ok_count: okCount,
    fail_count: devices.length - okCount,
    results,
  });
}

async function handleSends(request: Request, env: Env, url: URL): Promise<Response> {
  requireMethod(request, ["GET"]);
  const keyId = await requireApiKey(request, env);
  await enforceLimit(env.DB, { bucket: `read:key:${keyId}`, limit: 120, windowSeconds: 60 });
  const handle = url.searchParams.get("handle");
  if (!handle) throw ERR.badRequest("handle query parameter is required");
  const user = await getUserByHandle(env.DB, handle);
  if (!user) throw ERR.notFound("Unknown handle");
  const { results } = await env.DB.prepare(
    `SELECT id, device_count, ok_count, fail_count, payload_bytes, created_at
       FROM sends WHERE user_id = ?1 ORDER BY created_at DESC LIMIT 20`,
  )
    .bind(user.id)
    .all();
  return json({ ok: true, sends: results ?? [] });
}

async function handleAdminKeys(request: Request, env: Env, ip: string): Promise<Response> {
  requireMethod(request, ["GET", "POST"]);
  await requireAdmin(request, env);
  await enforceLimit(env.DB, { bucket: `admin:ip:${ip}`, limit: 20, windowSeconds: 60 });

  if (request.method === "GET") {
    const keys = await listApiKeys(env.DB);
    return json({ ok: true, keys });
  }

  const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);
  const name = optionalString(body, "name", 64);
  const created = await createApiKey(env.DB, name);
  // The raw key is returned exactly once; only its SHA-256 hash + masked label persist.
  return json({ ok: true, id: created.id, api_key: created.key, masked: created.masked }, 201);
}

async function handleAdminKeyRevoke(request: Request, env: Env, ip: string): Promise<Response> {
  requireMethod(request, ["POST"]);
  await requireAdmin(request, env);
  await enforceLimit(env.DB, { bucket: `admin:ip:${ip}`, limit: 20, windowSeconds: 60 });
  const body = await readJson(request);
  const id = requireString(body, "id", 64);
  const revoked = await revokeApiKey(env.DB, id);
  return json({ ok: true, id, revoked });
}

async function handleAdminKeyRotate(request: Request, env: Env, ip: string): Promise<Response> {
  requireMethod(request, ["POST"]);
  await requireAdmin(request, env);
  await enforceLimit(env.DB, { bucket: `admin:ip:${ip}`, limit: 20, windowSeconds: 60 });
  const body = await readJson(request);
  const id = requireString(body, "id", 64);
  const rotated = await rotateApiKey(env.DB, id);
  return json({ ok: true, id: rotated.id, replaced: rotated.replaced, api_key: rotated.key, masked: rotated.masked }, 201);
}

async function handleAdminDeviceRevoke(request: Request, env: Env, ip: string): Promise<Response> {
  requireMethod(request, ["POST"]);
  await requireAdmin(request, env);
  await enforceLimit(env.DB, { bucket: `admin:ip:${ip}`, limit: 20, windowSeconds: 60 });
  const body = await readJson(request);
  const deviceId = requireString(body, "device_id", 96);
  const revoked = await revokeDeviceAsAdmin(env.DB, deviceId);
  return json({ ok: true, device_id: deviceId, revoked });
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const ip = clientIp(request);

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { "access-control-allow-origin": "same-origin", "access-control-allow-headers": "authorization,content-type" },
    });
  }

  if (path === "/" && (method === "GET" || method === "HEAD")) {
    return new Response(INDEX_HTML, { status: 200, headers: HTML_HEADERS });
  }
  if (path === "/sw.js") {
    return new Response(SERVICE_WORKER, {
      status: 200,
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-store",
        "service-worker-allowed": "/",
      },
    });
  }
  if (path === "/manifest.webmanifest") {
    return new Response(MANIFEST, {
      status: 200,
      headers: { "content-type": "application/manifest+json; charset=utf-8" },
    });
  }
  if (path === "/api/config") {
    return json({
      ok: true,
      service: SERVICE,
      version: env.SERVICE_VERSION ?? "0.2.1",
      vapidPublicKey: vapidPublicKey(vapidConfig(env)),
    });
  }
  if (path === "/api/health") {
    requireMethod(request, ["GET", "HEAD"]);
    const d1 = await dbPing(env.DB);
    const healthy = d1.status === "ok";
    return json(
      {
        ok: healthy,
        service: SERVICE,
        version: env.SERVICE_VERSION ?? "0.2.1",
        d1,
        ts: new Date().toISOString(),
      },
      healthy ? 200 : 503,
    );
  }
  if (path === "/api/version") {
    requireMethod(request, ["GET", "HEAD"]);
    return json({ service: SERVICE, version: env.SERVICE_VERSION ?? "0.2.1" });
  }

  if (path === "/api/admin/keys") return handleAdminKeys(request, env, ip);
  if (path === "/api/admin/keys/revoke") return handleAdminKeyRevoke(request, env, ip);
  if (path === "/api/admin/keys/rotate") return handleAdminKeyRotate(request, env, ip);
  if (path === "/api/admin/devices/revoke") return handleAdminDeviceRevoke(request, env, ip);
  if (path === "/api/pair") return handlePair(request, env);
  if (path === "/api/subscribe") return handleSubscribe(request, env, ip);
  if (path === "/api/unsubscribe") return handleUnsubscribe(request, env, ip);
  if (path === "/api/devices") return handleDevices(request, env, url);
  if (path === "/api/send") return handleSend(request, env, url);
  if (path === "/api/sends") return handleSends(request, env, url);

  if (path === "/" || path === "/index.html") {
    return json({ ok: false, error: { code: "E4005", message: "Method not allowed, use GET" } }, 405);
  }

  return json({ ok: false, error: { code: "E4004", message: "Not found" } }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      if (!(error instanceof ApiError)) console.error("unhandled_error", error);
      return errorResponse(error);
    }
  },

  /** Daily housekeeping: drop stale rate-limit windows and expired unused pair codes. */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const purgedWindows = await purgeRateLimits(env.DB, 48);
        const cutoff = new Date(Date.now() - 24 * 3600_000).toISOString();
        const deleted = await env.DB
          .prepare("DELETE FROM pair_codes WHERE expires_at < ?1 AND used_at IS NULL")
          .bind(cutoff)
          .run();
        console.log("cron_housekeeping", { purgedWindows, expiredPairCodes: deleted.meta.changes ?? 0 });
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
