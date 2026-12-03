import { createApiMeteringSink, readApiMeteringEnv } from "./api-metering.ts";
import type { ApiFetch, ApiMeteringContext } from "./api-metering-core.ts";
import type { MeteringRpc } from "./api-metering-postgres.ts";

const diagnosticHeaders = ["X-WeDo-Api-Metering-Sink", "X-WeDo-Api-Metering-Env", "X-WeDo-Api-Metering-Rpc", "X-WeDo-Api-Metering-Register-Ms", "X-WeDo-Api-Metering-Db", "X-WeDo-Api-Metering-Transport"];

function statusLabel(status: number): string {
  if ([200, 201, 204, 400, 401, 403, 404, 405, 408, 409, 422, 429].includes(status)) return String(status);
  if (status >= 500) return "5xx";
  if (status >= 300 && status < 400) return "3xx";
  return "http_error";
}

function keyClass(value: string): "service_role" | "secret_key" | "other" | "unreadable" {
  if (value.startsWith("sb_secret_")) return "secret_key";
  if (value.startsWith("sb_publishable_")) return "other";
  try {
    const encoded = value.split(".")[1];
    if (!encoded || encoded.length > 8192) return "unreadable";
    const payload = JSON.parse(atob(encoded.replace(/-/g, "+").replace(/_/g, "/")));
    return payload?.role === "service_role" ? "service_role" : "other";
  } catch { return "unreadable"; }
}

/** Safe OPTIONS only: confirm the real sink before replying, never contact a provider. */
export async function apiMeteringPreflight(
  response: Response,
  context: ApiMeteringContext,
  options: { fetchImpl?: ApiFetch; readEnv?: (name: string) => string | undefined; expectedSupabaseHost?: string; postgresRpc?: MeteringRpc } = {},
): Promise<Response> {
  const readEnv = options.readEnv ?? readApiMeteringEnv;
  const baseFetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  let configuredUrl = "", configuredKey = "";
  try { configuredUrl = readEnv("SUPABASE_URL") ?? ""; } catch { /* fixed diagnostic below */ }
  try { configuredKey = readEnv("SUPABASE_SERVICE_ROLE_KEY") ?? ""; } catch { /* fixed diagnostic below */ }
  const urlPresent = Boolean(configuredUrl), keyPresent = Boolean(configuredKey);
  let dbPresent = false;
  try { dbPresent = Boolean(readEnv("SUPABASE_DB_URL")); } catch { /* presence only, never retain or expose its value */ }
  const environment = !urlPresent ? "missing_url" : !keyPresent ? "missing_key" : "url_and_key";
  let sinkState = "failed", rpcState = "not_called", registrationMs = 0, transport = "none";
  if (dbPresent || urlPresent && keyPresent) {
    const diagnosticFetch: ApiFetch = async (input, init) => {
      try {
        const result = await baseFetch(input, init);
        rpcState = statusLabel(result.status);
        return result;
      } catch (error) {
        rpcState = init?.signal?.aborted ? "timeout" : "network_error";
        throw error;
      }
    };
    const registrationStarted = Date.now();
    try {
      await createApiMeteringSink(diagnosticFetch, readEnv, { postgresRpc: options.postgresRpc, onRpc: state => { transport = state.transport; if (state.status) rpcState = state.status; } }).register!(context);
      sinkState = "ready";
    } catch { /* Never expose thrown errors, keys, URLs, or RPC response contents. */ }
    finally { registrationMs = Math.max(0, Date.now() - registrationStarted); }
  }
  const headers = new Headers(response.headers);
  headers.set(diagnosticHeaders[0], sinkState);
  headers.set(diagnosticHeaders[1], environment);
  headers.set(diagnosticHeaders[2], rpcState);
  headers.set(diagnosticHeaders[3], String(registrationMs));
  headers.set(diagnosticHeaders[4], dbPresent ? "present" : "missing");
  headers.set(diagnosticHeaders[5], transport);
  const extraHeaders: string[] = [];
  if (options.expectedSupabaseHost) {
    let backendHost: string | null = null;
    try { backendHost = new URL(configuredUrl).hostname; } catch { /* host is never taken from an exception */ }
    const hostMatch = backendHost === options.expectedSupabaseHost ? "matches_project" : "other_host";
    const credentialClass = keyClass(configuredKey);
    headers.set("X-WeDo-Api-Metering-Backend", hostMatch);
    headers.set("X-WeDo-Api-Metering-Key-Class", credentialClass);
    extraHeaders.push("X-WeDo-Api-Metering-Backend", "X-WeDo-Api-Metering-Key-Class");
    // The private runtime log contains only a hostname and fixed classifications.
    // Never log a URL, key, JWT payload, identity claim, or thrown error.
    console.info("API_METERING_BACKEND_DIAGNOSTIC", JSON.stringify({ projectId: context.projectId, functionName: context.functionName, backendHost, hostMatch, credentialClass }));
  }
  const exposed = new Set((headers.get("Access-Control-Expose-Headers") ?? "").split(",").map(value => value.trim()).filter(Boolean));
  for (const name of diagnosticHeaders) exposed.add(name);
  for (const name of extraHeaders) exposed.add(name);
  headers.set("Access-Control-Expose-Headers", [...exposed].join(", "));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
