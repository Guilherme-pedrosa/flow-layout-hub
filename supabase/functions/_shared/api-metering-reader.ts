import { createPostgresMeteringSnapshot } from "./api-metering-postgres.ts";

const projectId = "55f81e16-0a64-4ba8-9347-badc42f20650";
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-WeDo-Api-Metering-Reader": "flow-direct-db-v1" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });

/** Fixed project, body and SQL. The database validates the original capability hash. */
export function createApiMeteringReaderHandler(options: { readEnv: (name: string) => string | undefined; snapshot?: (token: string) => Promise<unknown> }) {
  const snapshot = options.snapshot ?? createPostgresMeteringSnapshot(options.readEnv);
  return async (request: Request): Promise<Response> => {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...headers, Allow: "POST, OPTIONS" } });
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const token = request.headers.get("x-wedo-metering-token") ?? "";
    const size = new TextEncoder().encode(token).byteLength;
    if (size < 32 || size > 512 || /\s/.test(token)) return json({ error: "unauthorized" }, 401);
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") ?? "")) return json({ error: "json_required" }, 415);
    if (Number(request.headers.get("Content-Length") ?? 0) > 512) return json({ error: "body_too_large" }, 413);
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > 512) return json({ error: "body_too_large" }, 413);
    try { const body = JSON.parse(raw); if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) return json({ error: "empty_object_required" }, 400); }
    catch { return json({ error: "invalid_json" }, 400); }
    try {
      const value = await snapshot(token) as Record<string, unknown>;
      if (!value || value.schema_version !== 1 || value.project_id !== projectId || !["api_metering_hourly", "api_metering_health", "api_daily", "api_sources"].every(name => Array.isArray(value[name]))) return json({ error: "snapshot_unavailable" }, 503);
      const body = JSON.stringify(value);
      if (new TextEncoder().encode(body).byteLength > 4_000_000) return json({ error: "snapshot_too_large" }, 503);
      return new Response(body, { headers: { ...headers, "Content-Type": "application/json" } });
    } catch (error) {
      return json({ error: String((error as { code?: unknown })?.code) === "PT401" ? "unauthorized" : "snapshot_unavailable" }, String((error as { code?: unknown })?.code) === "PT401" ? 401 : 503);
    }
  };
}
