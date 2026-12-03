import {
  API_METERING_RELEASE,
  createMeteredFetch,
  type ApiFetch,
  type ApiMeteringContext,
  type ApiMeteringFailure,
  type ApiMeteringSink,
  type MeteredFetch,
} from "./api-metering-core.ts";

export { API_METERING_VERSION } from "./api-metering-core.ts";

declare const Deno: { env: { get(name: string): string | undefined } };
declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;
declare const process: { env: Record<string, string | undefined> };

/** Existing server-only variables, shared by Deno Edge Functions and Node/Nitro. */
export function readApiMeteringEnv(name: string): string | undefined {
  if (typeof Deno !== "undefined") return Deno.env.get(name);
  if (typeof process !== "undefined") return process.env[name];
  return undefined;
}

/** No SDK/global fetch recursion: RPC writes use the captured original transport. */
export function createApiMeteringSink(baseFetch: ApiFetch, readEnv = readApiMeteringEnv): ApiMeteringSink {
  let circuitUntil = 0;
  const rpc = async (name: string, payload: unknown) => {
    if (Date.now() < circuitUntil) throw new Error("api_metering_circuit_open");
    // Nitro/Cloudflare can attach existing secret bindings only after module
    // evaluation. Resolve at each write rather than freezing a missing key.
    const endpoint = readEnv("SUPABASE_URL")?.replace(/\/$/, "");
    const serviceKey = readEnv("SUPABASE_SERVICE_ROLE_KEY");
    if (!endpoint || !serviceKey) throw new Error("api_metering_configuration_missing");
    // Idempotent event IDs make a retry safe if the response was lost after COMMIT.
    for (let attempt = 0; attempt < 2; attempt++) {
      const abort = new AbortController();
      // Flow's legacy Data API needs a wider acknowledgement window. Other projects keep their own timeout.
      const timeout = setTimeout(() => abort.abort(), 5000);
      try {
        const response = await baseFetch(`${endpoint}/rest/v1/rpc/${name}`, {
          method: "POST", headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`,
            "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: abort.signal,
        });
        if (!response.ok) throw new Error("api_metering_write_failed");
        // Drain the tiny RPC result so the underlying connection can be reused.
        await response.arrayBuffer();
        return;
      } catch {
        if (attempt === 1) {
          circuitUntil = Date.now() + 30_000;
          throw new Error("api_metering_write_failed");
        }
      }
      finally { clearTimeout(timeout); }
    }
  };
  const pendingFailures = new Map<string, ApiMeteringFailure>();
  const flushFailures = async () => {
    // At most one health write after a successful event, never one per queued
    // failure on the critical path of a provider response.
    for (const [id, failure] of pendingFailures) {
      try {
        await rpc("api_metering_report_failure", { p_id: id, p_project_id: failure.projectId,
          p_function_name: failure.functionName, p_release_version: failure.releaseVersion,
          p_stage: failure.stage, p_occurred_at: failure.occurredAt });
        pendingFailures.delete(id);
      } catch { return; }
      return;
    }
  };
  return {
    async record(event) {
      await rpc("api_metering_record", { p_event: event });
      await flushFailures();
    },
    async register(context) {
      await rpc("api_metering_register", { p_project_id: context.projectId,
        p_function_name: context.functionName, p_release_version: context.releaseVersion ?? API_METERING_RELEASE });
      await flushFailures();
    },
    async failure(failure) {
      const id = failure.eventId ? `${failure.eventId}:${failure.stage}`
        : `${failure.projectId}:${failure.functionName}:${failure.occurredAt}:${failure.stage}`;
      // Fixed metadata only. Never log thrown errors: their text may contain keys.
      console.error("API_METERING_FAILURE", JSON.stringify({ ...failure, failureId: id }));
      pendingFailures.set(id, failure);
    },
  };
}

let installed: { context: ApiMeteringContext; fetch: MeteredFetch; register: () => Promise<void> } | undefined;

/** Node/Nitro calls this after attaching its existing request-time bindings. */
export function registerInstalledApiMetering(): Promise<void> {
  return installed?.register() ?? Promise.resolve();
}

/** Install once at a function's module entry; per-request source uses withContext. */
export function installApiMetering(context: ApiMeteringContext, readEnv = readApiMeteringEnv): MeteredFetch {
  if (installed) {
    if (installed.context.projectId !== context.projectId || installed.context.functionName !== context.functionName) {
      throw new Error("api_metering_already_installed_for_another_function");
    }
    return installed.fetch;
  }
  const baseFetch = globalThis.fetch.bind(globalThis);
  const stableContext = Object.freeze({ ...context, releaseVersion: context.releaseVersion ?? API_METERING_RELEASE });
  const sink = createApiMeteringSink(baseFetch, readEnv);
  const meteredFetch = createMeteredFetch(baseFetch, sink, stableContext);
  globalThis.fetch = meteredFetch;
  const register = () => sink.register!(stableContext).catch(() => sink.failure?.({
    projectId: stableContext.projectId, functionName: stableContext.functionName,
    releaseVersion: stableContext.releaseVersion, eventId: null,
    stage: "register", occurredAt: new Date().toISOString(),
  }));
  installed = { context: stableContext, fetch: meteredFetch, register };
  const registration = register();
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(registration);
  else void registration;
  return meteredFetch;
}
