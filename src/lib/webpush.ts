/**
 * Message encryption (RFC 8291 / RFC 8188, `aes128gcm`) + delivery.
 * Pure WebCrypto: no npm dependency, so the Worker bundle stays tiny.
 */

import { concatBytes, fromB64url, randomBytes, toB64url, utf8 } from "./b64";
import { ApiError } from "./http";
import { vapidAuthorization, type VapidConfig } from "./vapid";

const RECORD_SIZE = 4096;

/**
 * @cloudflare/workers-types 5.x does not expose the ECDH / HKDF parameter
 * interfaces we need, so the crypto surface is used through a loose local type.
 * Every call below is standard WebCrypto available in Workers at runtime.
 */
interface LooseSubtle {
  importKey(format: string, keyData: unknown, algorithm: unknown, extractable: boolean, usages: string[]): Promise<CryptoKey>;
  generateKey(algorithm: unknown, extractable: boolean, usages: string[]): Promise<unknown>;
  exportKey(format: string, key: CryptoKey): Promise<ArrayBuffer>;
  deriveBits(algorithm: unknown, baseKey: CryptoKey, length: number): Promise<ArrayBuffer>;
  sign(algorithm: unknown, key: CryptoKey, data: unknown): Promise<ArrayBuffer>;
  encrypt(algorithm: unknown, key: CryptoKey, data: unknown): Promise<ArrayBuffer>;
}

const sc = crypto.subtle as unknown as LooseSubtle;

/** Copy into a plain ArrayBuffer so WebCrypto typings accept it. */
function toBuf(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await sc.importKey("raw", toBuf(keyBytes), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await sc.sign("HMAC", key, toBuf(data));
  return new Uint8Array(signature);
}

/** HKDF-Expand only (HKDF-Extract is a single HMAC). */
async function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const hashLen = 32;
  const blocks = Math.ceil(length / hashLen);
  const parts: Uint8Array[] = [];
  let previous: Uint8Array = new Uint8Array(0);
  for (let i = 1; i <= blocks; i++) {
    const block = await hmacSha256(prk, concatBytes(previous, info, new Uint8Array([i])));
    parts.push(block);
    previous = block;
  }
  const full = concatBytes(...parts);
  return length >= full.length ? full : full.slice(0, length);
}

export interface EncryptedPush {
  body: Uint8Array;
  bytes: number;
}

export async function encryptWebPushPayload(
  plaintext: string,
  p256dhB64: string,
  authB64: string,
): Promise<EncryptedPush> {
  const uaPublic = fromB64url(p256dhB64);
  const authSecret = fromB64url(authB64);
  if (uaPublic.length !== 65) throw new ApiError(400, "E4001", "p256dh is not a P-256 point");
  if (authSecret.length !== 16) throw new ApiError(400, "E4001", "auth must be 16 bytes");

  const uaKey = await sc.importKey("raw", toBuf(uaPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const asKeys = (await sc.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as {
    publicKey: CryptoKey;
    privateKey: CryptoKey;
  };
  const asPublic = new Uint8Array(await sc.exportKey("raw", asKeys.publicKey));

  const shared = new Uint8Array(
    await sc.deriveBits({ name: "ECDH", public: uaKey }, asKeys.privateKey, 256),
  );

  // Stage 1: PRK_key = HKDF-Extract(auth_secret, Z)
  const prkKey = await hmacSha256(authSecret, shared);
  // Stage 2: IKM = HKDF-Expand(PRK_key, "WebPush: info" || 0x00 || ua_public || as_public, 32)
  const ikm = await hkdfExpand(
    prkKey,
    concatBytes(utf8("WebPush: info"), new Uint8Array([0x00]), uaPublic, asPublic),
    32,
  );
  const salt = randomBytes(16);
  const prk = await hmacSha256(salt, ikm);

  // RFC 8188: cek_info = "Content-Encoding: aes128gcm" || 0x00
  const cek = await hkdfExpand(
    prk,
    concatBytes(utf8("Content-Encoding: aes128gcm"), new Uint8Array([0x00])),
    16,
  );
  // RFC 8188: nonce_info = "Content-Encoding: nonce" || 0x00
  const nonce = await hkdfExpand(
    prk,
    concatBytes(utf8("Content-Encoding: nonce"), new Uint8Array([0x00])),
    12,
  );

  const aesKey = await sc.importKey("raw", toBuf(cek), { name: "AES-GCM", length: 128 }, false, ["encrypt"]);
  // Single record: payload || 0x02 (last-record delimiter).
  const ciphertext = new Uint8Array(
    await sc.encrypt(
      { name: "AES-GCM", iv: toBuf(nonce), tagLength: 128 },
      aesKey,
      toBuf(concatBytes(utf8(plaintext), new Uint8Array([0x02]))),
    ),
  );

  const rsBytes = new Uint8Array(4);
  new DataView(rsBytes.buffer).setUint32(0, RECORD_SIZE, false);
  const body = concatBytes(salt, rsBytes, new Uint8Array([asPublic.length]), asPublic, ciphertext);

  return { body, bytes: body.length };
}

export interface PushTarget {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export type PushOutcome = "ok" | "gone" | "retryable" | "error";

export interface PushResult {
  deviceId: string;
  outcome: PushOutcome;
  status: number;
  attempts: number;
  detail?: string;
}

function classify(status: number): PushOutcome {
  if (status >= 200 && status < 300) return "ok";
  if (status === 404 || status === 410) return "gone";
  if (status === 429 || (status >= 500 && status < 600)) return "retryable";
  return "error";
}

/**
 * Derive the `Topic` header from the caller's tag.
 *
 * Measured against the live Apple push service: a 13-character raw tag answers
 * `400 BadWebPushTopic` while 12- and 14-character tags pass, so raw tags cannot be
 * trusted. Hashing gives a constant 22-character base64url value — still stable per
 * tag (so a newer notification replaces the older one), never rejected.
 */
async function topicFor(tag: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8(tag));
  return toB64url(digest).slice(0, 22);
}

export async function deliverPush(
  target: PushTarget,
  payload: unknown,
  vapid: VapidConfig,
  options: { ttlSeconds?: number; urgency?: string; messageId?: string } = {},
): Promise<PushResult> {
  const json = JSON.stringify(payload);
  const { body } = await encryptWebPushPayload(json, target.p256dh, target.auth);
  const authorization = await vapidAuthorization(target.endpoint, vapid);

  const headers: Record<string, string> = {
    authorization,
    "content-encoding": "aes128gcm",
    "content-type": "application/octet-stream",
    ttl: String(options.ttlSeconds ?? 86_400),
    urgency: options.urgency ?? "normal",
  };
  if (options.messageId) headers["topic"] = await topicFor(options.messageId);

  let attempts = 0;
  let status = 0;
  let detail: string | undefined;
  for (let round = 0; round < 2; round++) {
    attempts++;
    try {
      const response = await fetch(target.endpoint, { method: "POST", headers, body });
      status = response.status;
      if (classify(status) !== "retryable") {
        if (status >= 300) detail = (await response.text().catch(() => "")).slice(0, 200);
        return { deviceId: target.id, outcome: classify(status), status, attempts, detail };
      }
      detail = (await response.text().catch(() => "")).slice(0, 200);
    } catch (error) {
      status = 0;
      detail = error instanceof Error ? error.message : String(error);
    }
    if (round === 0) await new Promise((resolve) => setTimeout(resolve, 300));
  }

  return { deviceId: target.id, outcome: "retryable", status, attempts, detail };
}
