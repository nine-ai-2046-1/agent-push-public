/** D1-backed fixed-window rate limiting (M3). One row per (bucket, window). */

import { ApiError, ERR } from "./http";

export interface LimitRule {
  /** Stable bucket name, e.g. `send:handle:your-handle`. Callers must build it from validated input. */
  bucket: string;
  limit: number;
  windowSeconds: number;
}

function windowStartIso(windowSeconds: number, now = Date.now()): string {
  const size = windowSeconds * 1000;
  return new Date(Math.floor(now / size) * size).toISOString();
}

export interface LimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  retryAfter: number;
}

export async function hitLimit(db: D1Database, rule: LimitRule): Promise<LimitResult> {
  const start = windowStartIso(rule.windowSeconds);
  await db
    .prepare(
      `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?1, ?2, 1)
       ON CONFLICT(bucket, window_start) DO UPDATE SET count = count + 1`,
    )
    .bind(rule.bucket, start)
    .run();
  const row = await db
    .prepare("SELECT count FROM rate_limits WHERE bucket = ?1 AND window_start = ?2")
    .bind(rule.bucket, start)
    .first<{ count: number }>();
  const count = row?.count ?? 1;
  const retryAfter = Math.max(
    1,
    Math.ceil((new Date(start).getTime() + rule.windowSeconds * 1000 - Date.now()) / 1000),
  );
  return { allowed: count <= rule.limit, count, limit: rule.limit, retryAfter };
}

/** Throw 429 E4290 when the bucket is over budget. */
export async function enforceLimit(db: D1Database, rule: LimitRule): Promise<void> {
  const result = await hitLimit(db, rule);
  if (!result.allowed) {
    throw new ApiError(
      429,
      "E4290",
      `Rate limit exceeded (${result.limit}/${rule.windowSeconds}s). Retry in ${result.retryAfter}s.`,
    );
  }
}

/** Best-effort housekeeping; safe to call from a cron trigger. */
export async function purgeRateLimits(db: D1Database, olderThanHours = 48): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanHours * 3600_000).toISOString();
  const res = await db.prepare("DELETE FROM rate_limits WHERE window_start < ?1").bind(cutoff).run();
  return res.meta.changes ?? 0;
}
