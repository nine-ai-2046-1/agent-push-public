#!/usr/bin/env node
/**
 * scripts/abuse-drill.mjs — security drills against the LIVE Worker.
 *
 * Proves that the hardening actually rejects abuse instead of only being documented:
 * auth, input validation, replay, rate limiting, key rotation, device kill-switch.
 *
 *   ADMIN_TOKEN=xxx node scripts/abuse-drill.mjs
 *   (ADMIN_TOKEN may also be supplied via /tmp/vapid.json `adminToken`)
 *
 * Exit 0 = every drill behaved as expected.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { webcrypto as crypto } from "node:crypto";

const CONFIG =
  process.env.AGENT_PUSH_CONFIG ??
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "agent-push", "config.json");

const cfg = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, "utf8")) : {};
const BASE = (process.env.AGENT_PUSH_URL ?? cfg.base_url ?? "").replace(/\/+$/, "");
const KEY = process.env.AGENT_PUSH_API_KEY ?? cfg.api_key;
const ADMIN =
  process.env.ADMIN_TOKEN ??
  (existsSync("/tmp/vapid.json") ? JSON.parse(readFileSync("/tmp/vapid.json", "utf8")).adminToken : undefined);

if (!BASE) {
  console.error("no base url: set AGENT_PUSH_URL or run `agent-push init`");
  process.exit(1);
}

const results = [];
const record = (name, pass, detail) => results.push({ drill: name, detail, pass });

async function call(path, { method = "GET", body, key = KEY, admin = false } = {}) {
  // `key: null` explicitly means "send no Authorization header".
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(key && !admin ? { authorization: `Bearer ${key}` } : {}),
      ...(admin && ADMIN ? { authorization: `Bearer ${ADMIN}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, code: data?.error?.code, data };
}

const b64u = (buf) => Buffer.from(buf).toString("base64url");

async function makeSubscription(endpoint) {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { endpoint, keys: { p256dh: b64u(raw), auth: b64u(randomBytes(16)) } };
}

// ── Drill 1-3: authentication and authorisation boundaries ────────────────────
{
  const anon = await call("/api/devices?handle=your-handle", { key: null });
  record("1 no key → 401", anon.status === 401 && anon.code === "E4003", `HTTP ${anon.status} ${anon.code}`);

  const forged = await call("/api/devices?handle=your-handle", { key: "ap_forged_key_000000" });
  record("2 forged key → 401", forged.status === 401 && forged.code === "E4003", `HTTP ${forged.status} ${forged.code}`);

  const unknown = await call("/api/devices?handle=no-such-handle");
  record("3 unknown handle → 404", unknown.status === 404, `HTTP ${unknown.status} ${unknown.code}`);
}

// ── Drill 4-5: input validation ───────────────────────────────────────────────
{
  const long = await call("/api/send", { method: "POST", body: { handle: "your-handle", title: "x".repeat(300) } });
  record("4 oversized title → 400", long.status === 400, `HTTP ${long.status} ${long.code}`);

  const badSub = await call("/api/subscribe", {
    method: "POST",
    body: { pair_code: "ZZZZZZZZ", subscription: { endpoint: "http://insecure.example/x", keys: {} } },
  });
  record("5 insecure endpoint → 400", badSub.status === 400, `HTTP ${badSub.status} ${badSub.code}`);
}

// ── Drill 6-7: device token + one-time pair code replay ───────────────────────
let drillDevice = null;
{
  const pair = await call("/api/pair", { method: "POST", body: { handle: "your-handle", ttl_seconds: 120 } });
  const code = pair.data.pair_code;
  const sub = await makeSubscription(`https://example.com/drill/${b64u(randomBytes(8))}`);
  const first = await call("/api/subscribe", { method: "POST", body: { pair_code: code, subscription: sub, label: "drill", ua: "abuse-drill" } });
  drillDevice = first.data?.device?.id ?? null;
  record("6a drill subscribe accepted", first.status === 201 && Boolean(drillDevice), `HTTP ${first.status}`);

  const replay = await call("/api/subscribe", { method: "POST", body: { pair_code: code, subscription: sub } });
  record("6b pair-code replay → 410", replay.status === 410, `HTTP ${replay.status} ${replay.code}`);

  const wrongToken = await call("/api/unsubscribe", {
    method: "POST",
    body: { device_id: drillDevice, device_token: "not-the-token" },
  });
  record("7 wrong device token → 403", wrongToken.status === 403, `HTTP ${wrongToken.status} ${wrongToken.code}`);
}

// ── Drill 8: no fan-out to a non-existent user ────────────────────────────────
{
  const ghost = await call("/api/send", { method: "POST", body: { handle: "no-such-handle", title: "hi" } });
  record("8 send unknown handle → 404", ghost.status === 404, `HTTP ${ghost.status} ${ghost.code}`);
}

// ── Drill 9: admin surface without ADMIN_TOKEN ────────────────────────────────
{
  const noAdmin = await call("/api/admin/keys", { method: "POST", body: { name: "drill" }, key: "anything" });
  record("9 admin without token → 401/403", [401, 403].includes(noAdmin.status), `HTTP ${noAdmin.status}`);
}

// ── Drill 10: rate limiting on pair-code minting ──────────────────────────────
{
  const statuses = [];
  for (let i = 0; i < 13; i++) {
    const r = await call("/api/pair", { method: "POST", body: { handle: "drill-ratelimit" } });
    statuses.push(r.status);
    if (r.status === 429) break;
  }
  const limited = statuses.at(-1) === 429;
  record("10 pair minting rate limited → 429", limited, `statuses ${statuses.join(",")}`);
}

// ── Drill 11: key rotation invalidates the old secret, revoke kills the new one ─
if (ADMIN) {
  const created = await call("/api/admin/keys", { method: "POST", body: { name: "drill" }, admin: true });
  const rotated = await call("/api/admin/keys/rotate", { method: "POST", body: { id: created.data.id }, admin: true });
  const oldKey = await call("/api/devices?handle=your-handle", { key: created.data.api_key });
  const newKey = await call("/api/devices?handle=your-handle", { key: rotated.data.api_key });
  await call("/api/admin/keys/revoke", { method: "POST", body: { id: rotated.data.id }, admin: true });
  const afterRevoke = await call("/api/devices?handle=your-handle", { key: rotated.data.api_key });
  record(
    "11 rotate → old 401, new 200, revoked 401",
    oldKey.status === 401 && newKey.status === 200 && afterRevoke.status === 401,
    `${oldKey.status}/${newKey.status}/${afterRevoke.status}`,
  );
} else {
  record("11 key rotation drill", false, "ADMIN_TOKEN not supplied");
}

// ── Cleanup: revoke the drill device so it can never be a live target ─────────
if (ADMIN && drillDevice) {
  await call("/api/admin/devices/revoke", { method: "POST", body: { device_id: drillDevice }, admin: true });
}

// ── Report ───────────────────────────────────────────────────────────────────
const width = Math.max(...results.map((r) => r.drill.length), 5);
console.log("drill".padEnd(width), "detail".padEnd(34), "result");
console.log("─".repeat(width), "─".repeat(34), "──────");
for (const r of results) {
  console.log(r.drill.padEnd(width), String(r.detail).padEnd(34), r.pass ? "\x1b[32mpass\x1b[0m" : "\x1b[31mFAIL\x1b[0m");
}
const failed = results.filter((r) => !r.pass).length;
console.log(failed ? `\n\x1b[31m${failed} drill(s) failed\x1b[0m` : `\n\x1b[32mall ${results.length} drills passed\x1b[0m`);
process.exitCode = failed ? 1 : 0;
