/**
 * Live E2E against the deployed Worker (no real browser needed).
 *
 *   BASE=https://<your-worker>.workers.dev API_KEY=ap_xxx node scripts/e2e-live.mjs <handle>
 *
 * Uses httpbin status endpoints as stand-in push services so we can assert the
 * delivery engine's status classification (2xx = ok, 410 = gone + prune) without
 * needing an FCM subscription. Payload content is still RFC 8291 ciphertext.
 */
import crypto from "node:crypto";

const BASE = process.env.BASE;
const API_KEY = process.env.API_KEY;
const HANDLE = process.argv[2];

if (!BASE) {
  console.error("BASE env var required (e.g. BASE=https://<your-worker>.workers.dev)");
  process.exit(1);
}
if (!API_KEY) {
  console.error("API_KEY env var required (create one via POST /api/admin/keys)");
  process.exit(1);
}
if (!HANDLE) {
  console.error("handle argument required: node scripts/e2e-live.mjs <handle>");
  process.exit(1);
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const api = async (path, { method = "GET", body, auth = true } = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(auth ? { authorization: `Bearer ${API_KEY}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};

const makeSubscription = (endpoint) => {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint,
    keys: { p256dh: b64url(ecdh.getPublicKey()), auth: b64url(crypto.randomBytes(16)) },
  };
};

const reply = (label, result) => console.log(`${label}: HTTP ${result.status} ${JSON.stringify(result.data)}`);

console.log(`base=${BASE} handle=${HANDLE}`);

// 1. pair code
const pair = await api("/api/pair", { method: "POST", body: { handle: HANDLE } });
reply("pair", pair);
const pairCode = pair.data.pair_code;

// 2. subscribe a synthetic device whose "push service" answers 201
const okSub = makeSubscription("https://httpbin.org/status/201");
const sub = await api("/api/subscribe", { method: "POST", auth: false, body: { pair_code: pairCode, subscription: okSub, ua: "e2e-live", label: "bin-201" } });
reply("subscribe(201 endpoint)", sub);
const deviceId = sub.data.device?.id;
const deviceToken = sub.data.device_token;

// 3. devices list
const devices = await api(`/api/devices?handle=${HANDLE}`);
reply("devices", devices);
const registered = devices.data.devices?.find((d) => d.id === deviceId);
console.log(`  -> endpoint_host=${registered?.endpoint_host} revoked=${registered?.revoked}`);

// 4. send
const send = await api("/api/send", { method: "POST", body: { handle: HANDLE, title: "E2E 測試", body: "deployed worker delivery" } });
reply("send", send);

// 5. gone path: subscribe a device whose endpoint answers 410, send to it only
const goneSub = makeSubscription("https://httpbin.org/status/410");
const pair2 = await api("/api/pair", { method: "POST", body: { handle: HANDLE } });
const sub2 = await api("/api/subscribe", { method: "POST", auth: false, body: { pair_code: pair2.data.pair_code, subscription: goneSub, ua: "e2e-live", label: "bin-410" } });
const goneDeviceId = sub2.data.device?.id;
const goneSend = await api("/api/send", { method: "POST", body: { handle: HANDLE, title: "gone", body: "should prune", device_id: goneDeviceId } });
reply("send(410 device)", goneSend);
const after = await api(`/api/devices?handle=${HANDLE}`);
const pruned = after.data.devices?.find((d) => d.id === goneDeviceId);
console.log(`  -> 410 device revoked=${pruned?.revoked} (expect true)`);

// 6. unsubscribe with device token
const unsub = await api("/api/unsubscribe", { method: "POST", auth: false, body: { device_id: deviceId, device_token: deviceToken } });
reply("unsubscribe", unsub);

// 7. unsubscribe with a wrong token must be rejected
const badUnsub = await api("/api/unsubscribe", { method: "POST", auth: false, body: { device_id: deviceId, device_token: "wrong" } });
reply("unsubscribe(bad token)", badUnsub);

// 8. auth guard
const noAuth = await api("/api/send", { method: "POST", auth: false, body: { handle: HANDLE, title: "x" } });
reply("send(no key)", noAuth);

const checks = [
  ["subscribe", sub.status === 201],
  ["send ok", send.status === 200 && send.data.ok_count === 1],
  ["410 pruned", pruned?.revoked === true],
  ["unsubscribe", unsub.status === 200],
  ["bad token rejected", badUnsub.status === 403],
  ["no key rejected", noAuth.status === 401],
];
console.log("checks:", checks.map(([k, v]) => `${k}=${v ? "PASS" : "FAIL"}`).join(" "));
if (checks.some(([, v]) => !v)) process.exit(1);
