/** JSON responses + typed API errors (error codes per spec §7) */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const ERR = {
  badRequest: (message: string) => new ApiError(400, "E4001", message),
  unauthorized: (message = "Missing or invalid credentials") => new ApiError(401, "E4003", message),
  forbidden: (message = "Not allowed") => new ApiError(403, "E4004", message),
  notFound: (message = "Not found") => new ApiError(404, "E4004", message),
  methodNotAllowed: (allow: string) => new ApiError(405, "E4005", `Method not allowed, use ${allow}`),
  conflict: (message: string) => new ApiError(409, "E4009", message),
  rateLimited: (message = "Too many requests") => new ApiError(429, "E4290", message),
  gone: (message: string) => new ApiError(410, "E4101", message),
  internal: (message = "Internal error") => new ApiError(500, "E5001", message),
} as const;

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data, null, 2) + "\n", {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "strict-transport-security": "max-age=31536000; includeSubDomains",
      "referrer-policy": "no-referrer",
      ...headers,
    },
  });
}

export function errorResponse(error: unknown): Response {
  if (error instanceof ApiError) {
    return json({ ok: false, error: { code: error.code, message: error.message } }, error.status);
  }
  // Never leak internals to the caller: stack/detail goes to the Worker log only.
  console.error("unhandled_error", error instanceof Error ? error.stack ?? error.message : String(error));
  return json({ ok: false, error: { code: "E5001", message: "Internal error" } }, 500);
}

export async function readJson(request: Request, limit = 16 * 1024): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > limit) throw ERR.badRequest("Body too large");
  if (!text.trim()) throw ERR.badRequest("Body is required");
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw ERR.badRequest("Body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw ERR.badRequest("Invalid JSON");
  }
}

export function requireString(body: Record<string, unknown>, key: string, max = 2048): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim() === "") throw ERR.badRequest(`"${key}" is required`);
  if (value.length > max) throw ERR.badRequest(`"${key}" is too long`);
  return value;
}

export function optionalString(body: Record<string, unknown>, key: string, max = 2048): string | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw ERR.badRequest(`"${key}" must be a string`);
  if (value.length > max) throw ERR.badRequest(`"${key}" is too long`);
  return value;
}

export function bearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1] ?? undefined;
}
