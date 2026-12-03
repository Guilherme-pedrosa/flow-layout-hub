/** Metadata only: no URL/query, credentials, headers or request/response bodies. */
export type ApiMeteringContext = {
  projectId: string;
  functionName: string;
  source?: string;
  releaseVersion?: string;
};

export type ApiMeteringEvent = {
  id: string;
  projectId: string;
  functionName: string;
  source: string;
  releaseVersion: string;
  provider: "gc" | "auvo";
  method: string;
  route: string;
  startedAt: string;
  completedAt: string | null;
  outcome: "pending" | "response" | "network_error";
  status: number | null;
  durationMs: number | null;
};

export type ApiMeteringFailure = {
  projectId: string;
  functionName: string;
  releaseVersion: string;
  eventId: string | null;
  stage: "identity" | "begin" | "result" | "register";
  occurredAt: string;
};

export type ApiMeteringSink = {
  /** Must be idempotent for event.id, including a result whose begin was lost. */
  record(event: ApiMeteringEvent): Promise<void>;
  register?(context: ApiMeteringContext): Promise<void>;
  /** Only fixed metadata is supplied; never an exception message or URL. */
  failure?(failure: ApiMeteringFailure): void | Promise<void>;
};

export type ApiFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type MeteredFetch = ApiFetch & {
  /** A new immutable wrapper; safe when concurrent requests have different sources. */
  withContext(context: Partial<ApiMeteringContext>): MeteredFetch;
};

export const API_METERING_RELEASE = "api-metering-20261203-v1";
export const API_METERING_VERSION = API_METERING_RELEASE;

const auvoResources = new Set([
  "login", "users", "tasks", "customers", "customergroups", "teams", "tasktypes",
  "segments", "questionnaires", "keywords", "webhooks", "expenses", "expensetypes",
  "gps", "satisfactionsurveys", "equipmentcategories", "equipments", "productcategories",
  "products", "quotations", "tickets", "services", "serviceorders", "invoices",
  "receivables", "financialcategories", "paymentmethods", "additionalcosts",
]);
const gcResources = new Set([
  "clientes", "fornecedores", "transportadoras", "funcionarios", "usuarios", "produtos",
  "servicos", "centros_custos", "formas_pagamentos", "canais_vendas", "planos_contas",
  "pagamentos", "recebimentos", "compras", "atributos", "orcamentos", "orcamentos_produtos",
  "orcamentos_servicos", "vendas", "vendas_produtos", "vendas_servicos", "ordens_servicos",
  "pedidos", "notas_fiscais_produtos", "notas_fiscais_consumidores", "notas_fiscais_servicos",
  "situacoes", "lojas", "contas_bancarias", "grupos_produtos", "grupos_servicos", "marcas",
  "estoques", "interacoes", "agenda", "chamados", "logs", "configuracoes", "relatorios",
]);

const safeLabel = (value: unknown, fallback: string, limit = 100): string => {
  const result = String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, limit);
  return result || fallback;
};

/** Exact host matching excludes internal broker invocations and lookalike domains. */
export function describeApiRequest(input: RequestInfo | URL, init?: RequestInit) {
  let url: URL;
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    url = new URL(raw);
  } catch { return null; }
  const gcApiHost = url.hostname === "api.gestaoclick.com"
    || (url.hostname === "gestaoclick.com" && /^\/(api|v1)(\/|$)/.test(url.pathname));
  const provider = gcApiHost ? "gc"
    : url.hostname === "api.auvo.com.br" ? "auvo" : null;
  if (!provider || !["https:", "http:"].includes(url.protocol)) return null;
  const rawMethod = init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET");
  const method = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"]
    .includes(String(rawMethod).toUpperCase()) ? String(rawMethod).toUpperCase() : "OTHER";
  // Keep only an allowlisted resource. Even an unexpected path containing a key
  // becomes /:other; IDs, nested parameters and login credentials cannot leak.
  const segments = url.pathname.toLowerCase().split("/").filter(Boolean);
  const version = provider === "gc" ? (segments[0] === "v1" ? "v1" : "api") : "v2";
  const offset = ["api", "v1", "v2"].includes(segments[0]) ? 1 : 0;
  const candidate = segments[offset] ?? "";
  const resource = (provider === "gc" ? gcResources : auvoResources).has(candidate) ? candidate : ":other";
  return { provider, method, route: `/${version}/${resource}` } as const;
}

type MeteringOptions = { now?: () => number; uuid?: () => string };

export function createMeteredFetch(
  baseFetch: ApiFetch,
  sink: ApiMeteringSink,
  context: ApiMeteringContext,
  options: MeteringOptions = {},
): MeteredFetch {
  const labels = Object.freeze({
    projectId: safeLabel(context.projectId, "unknown", 80),
    functionName: safeLabel(context.functionName, "unknown"),
    source: safeLabel(context.source ?? context.functionName, "unknown"),
    releaseVersion: safeLabel(context.releaseVersion ?? API_METERING_RELEASE, API_METERING_RELEASE),
  });
  const now = options.now ?? Date.now;
  const uuid = options.uuid ?? (() => crypto.randomUUID());
  const reportFailure = async (stage: ApiMeteringFailure["stage"], eventId: string | null) => {
    try { await sink.failure?.({ ...labels, eventId, stage, occurredAt: new Date(now()).toISOString() }); }
    catch { /* Metering must never replace the business result or exception. */ }
  };
  const record = async (event: ApiMeteringEvent, stage: "begin" | "result") => {
    try { await sink.record(event); } catch { await reportFailure(stage, event.id); }
  };
  const metered = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = describeApiRequest(input, init);
    if (!target) return baseFetch(input, init);
    let event: ApiMeteringEvent;
    let started: number;
    try {
      started = now();
      event = { id: uuid(), ...labels, ...target, startedAt: new Date(started).toISOString(),
        completedAt: null, outcome: "pending", status: null, durationMs: null };
    } catch {
      await reportFailure("identity", null);
      return baseFetch(input, init);
    }
    await record(event, "begin");
    let response: Response;
    try { response = await baseFetch(input, init); }
    catch (error) {
      const ended = now();
      await record({ ...event, completedAt: new Date(ended).toISOString(),
        outcome: "network_error", durationMs: Math.max(0, ended - started), status: null }, "result");
      throw error;
    }
    const ended = now();
    await record({ ...event, completedAt: new Date(ended).toISOString(),
      outcome: "response", status: response.status, durationMs: Math.max(0, ended - started) }, "result");
    return response;
  }) as MeteredFetch;
  metered.withContext = (overrides) => createMeteredFetch(baseFetch, sink, { ...labels, ...overrides }, options);
  return metered;
}
