import { createApiMeteringSink, readApiMeteringEnv } from "./api-metering.ts";
import type { ApiFetch, ApiMeteringContext } from "./api-metering-core.ts";

const diagnosticHeaders = ["X-WeDo-Api-Metering-Sink", "X-WeDo-Api-Metering-Env", "X-WeDo-Api-Metering-Rpc", "X-WeDo-Api-Metering-Register-Ms"];

function statusLabel(status: number): string {
  if ([200, 201, 204, 400, 401, 403, 404, 405, 408, 409, 422, 429].includes(status)) return String(status);
  if (status >= 500) return "5xx";
  if (status >= 300 && status < 400) return "3xx";
  return "http_error";
}

/** Safe OPTIONS only: confirm the real sink before replying, never contact a provider. */
export async function apiMeteringPreflight(
  response: Response,
  context: ApiMeteringContext,
  options: { fetchImpl?: ApiFetch; readEnv?: (name: string) => string | undefined } = {},
): Promise<Response> {
  const readEnv = options.readEnv ?? readApiMeteringEnv;
  const baseFetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  let urlPresent = false, keyPresent = false;
  try { urlPresent = Boolean(readEnv("SUPABASE_URL")); } catch { /* fixed diagnostic below */ }
  try { keyPresent = Boolean(readEnv("SUPABASE_SERVICE_ROLE_KEY")); } catch { /* fixed diagnostic below */ }
  const environment = !urlPresent ? "missing_url" : !keyPresent ? "missing_key" : "url_and_key";
  let sinkState = "failed", rpcState = "not_called", registrationMs = 0;
  if (urlPresent && keyPresent) {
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
      await createApiMeteringSink(diagnosticFetch, readEnv).register!(context);
      sinkState = "ready";
    } catch { /* Never expose thrown errors, keys, URLs, or RPC response contents. */ }
    finally { registrationMs = Math.max(0, Date.now() - registrationStarted); }
  }
  const headers = new Headers(response.headers);
  headers.set(diagnosticHeaders[0], sinkState);
  headers.set(diagnosticHeaders[1], environment);
  headers.set(diagnosticHeaders[2], rpcState);
  headers.set(diagnosticHeaders[3], String(registrationMs));
  const exposed = new Set((headers.get("Access-Control-Expose-Headers") ?? "").split(",").map(value => value.trim()).filter(Boolean));
  for (const name of diagnosticHeaders) exposed.add(name);
  headers.set("Access-Control-Expose-Headers", [...exposed].join(", "));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
