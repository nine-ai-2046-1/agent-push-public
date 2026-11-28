/**
 * VAPID (RFC 8292) — ES256 JWT, one token per push endpoint.
 * `aud` MUST be the endpoint's own origin; a token minted for one push service
 * is rejected by another, so it is computed per send rather than cached globally.
 */

import { fromB64url, toB64url, utf8 } from "./b64";
import { ApiError } from "./http";

interface VapidJwk extends JsonWebKey {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  d: string;
}

export interface VapidConfig {
  privateKeyJwk: string;
  publicKey: string;
  subject: string;
}

const TOKEN_TTL_SECONDS = 12 * 60 * 60;

export function vapidConfig(env: {
  VAPID_PRIVATE_KEY?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_SUBJECT?: string;
}): VapidConfig {
  if (!env.VAPID_PRIVATE_KEY || !env.VAPID_PUBLIC_KEY) {
    throw new ApiError(500, "E5002", "VAPID keys are not configured");
  }
  return {
    privateKeyJwk: env.VAPID_PRIVATE_KEY,
    publicKey: env.VAPID_PUBLIC_KEY,
    subject: env.VAPID_SUBJECT ?? "mailto:admin@example.com",
  };
}

function b64urlJson(value: unknown): string {
  return toB64url(utf8(JSON.stringify(value)));
}

export async function signVapidToken(endpoint: string, config: VapidConfig): Promise<string> {
  let origin: string;
  try {
    origin = new URL(endpoint).origin;
  } catch {
    throw new ApiError(400, "E4001", "Subscription endpoint is not a valid URL");
  }

  const jwk = JSON.parse(config.privateKeyJwk) as VapidJwk;
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );

  const header = b64urlJson({ typ: "JWT", alg: "ES256" });
  const payload = b64urlJson({
    aud: origin,
    exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
    sub: config.subject,
  });
  const signingInput = `${header}.${payload}`;

  // WebCrypto ECDSA returns the raw r||s (64 bytes) that JWS ES256 expects.
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    utf8(signingInput),
  );

  return `${signingInput}.${toB64url(signature)}`;
}

export async function vapidAuthorization(endpoint: string, config: VapidConfig): Promise<string> {
  const token = await signVapidToken(endpoint, config);
  return `vapid t=${token}, k=${config.publicKey}`;
}

/** Expose only the public half to clients. */
export function vapidPublicKey(config: VapidConfig): string {
  // Round-trip through base64url to validate the stored value.
  fromB64url(config.publicKey);
  return config.publicKey;
}
