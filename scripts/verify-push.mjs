/**
 * Evidence script (pstack style): cross-check our Worker crypto against an
 * independent implementation instead of trusting self-report.
 *
 *   node scripts/verify-push.mjs
 *
 * Checks:
 *   1. RFC 8291 aes128gcm payload encrypts -> decrypts with `http_ece` (reference impl)
 *   2. VAPID ES256 JWT verifies against the public key, and `aud` equals the endpoint origin
 *
 * Requires: npm i -D http_ece esbuild, then:
 *   npx esbuild src/lib/webpush.ts --bundle --format=esm --platform=neutral --outfile=scripts/build/webpush.mjs
 *   npx esbuild src/lib/vapid.ts    --bundle --format=esm --platform=neutral --outfile=scripts/build/vapid.mjs
 */
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { encryptWebPushPayload } from "./build/webpush.mjs";
import { signVapidToken } from "./build/vapid.mjs";

const require = createRequire(import.meta.url);
const ece = require("http_ece");

const b64url = (buf) => Buffer.from(buf).toString("base64url");

const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT ?? "mailto:admin@example.com";

// --- fake browser subscription, same shape a real browser produces ---
const client = crypto.createECDH("prime256v1");
client.generateKeys();
const authSecret = crypto.randomBytes(16);
const p256dh = b64url(client.getPublicKey());
const auth = b64url(authSecret);

const payloadObject = { title: "驗證訊息", body: "RFC 8291 round-trip", url: "/" };
const plaintext = JSON.stringify(payloadObject);

const { body, bytes } = await encryptWebPushPayload(plaintext, p256dh, auth);
console.log(`1) encrypted body: ${bytes} bytes (86-byte header + ${bytes - 86} ciphertext)`);

const decrypted = ece
  .decrypt(Buffer.from(body), {
    version: "aes128gcm",
    privateKey: client, // http_ece expects a crypto.createECDH() instance
    authSecret: auth,
  })
  .toString("utf8");

const eceMatch = decrypted === plaintext;
console.log(`2) http_ece decrypt: ${eceMatch ? "MATCH" : "MISMATCH"}`);
console.log(`   -> ${decrypted.slice(0, 100)}`);

let jwtOk = "skipped (VAPID_PRIVATE_KEY not set)";
let audOk = "skipped";
if (VAPID_PRIVATE_KEY && VAPID_PUBLIC_KEY) {
  const endpoint = "https://fcm.googleapis.com/wp/demo-endpoint-id";
  const token = await signVapidToken(endpoint, {
    privateKeyJwk: VAPID_PRIVATE_KEY,
    publicKey: VAPID_PUBLIC_KEY,
    subject: VAPID_SUBJECT,
  });
  const [h, p, s] = token.split(".");
  const claims = JSON.parse(Buffer.from(p, "base64url"));
  const sig = Buffer.from(s, "base64url");
  const pubJwk = JSON.parse(VAPID_PRIVATE_KEY);
  delete pubJwk.d;
  const verified = crypto.verify(
    "sha256",
    Buffer.from(`${h}.${p}`),
    { key: crypto.createPublicKey({ key: pubJwk, format: "jwk" }), dsaEncoding: "ieee-p1363" },
    sig,
  );
  jwtOk = verified && sig.length === 64 ? "VALID" : "INVALID";
  audOk = claims.aud === new URL(endpoint).origin ? "matches endpoint origin" : "MISMATCH";
  console.log(`3) VAPID JWT: ${jwtOk} (${sig.length}-byte signature)`);
  console.log(`   aud=${claims.aud} exp-in=${claims.exp - Math.floor(Date.now() / 1000)}s -> ${audOk}`);
}

if (!eceMatch || jwtOk.startsWith("INVALID")) process.exit(1);
