import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { apiMeteringPreflight } from "../supabase/functions/_shared/api-metering-preflight.ts";

const context = { projectId: "55f81e16-0a64-4ba8-9347-badc42f20650", functionName: "migrate-gestaoclick" };
const fakeKey = "synthetic-test-only-secret-never-printed";
const readEnv = name => ({ SUPABASE_URL: "https://metering-db.test", SUPABASE_SERVICE_ROLE_KEY: fakeKey })[name];
const baseResponse = () => new Response("original-options-body", { status: 202, headers: {
  "Access-Control-Allow-Origin": "https://allowed.test", "Access-Control-Expose-Headers": "X-Original", "X-Original": "preserved",
} });

test("preflight waits for the real registration RPC and preserves status, body and CORS", async () => {
  let finishRpc, replied = false;
  const calls = [];
  const pending = apiMeteringPreflight(baseResponse(), context, { readEnv, fetchImpl: async (input, init) => {
    calls.push({ url: String(input), body: JSON.parse(init.body) });
    await new Promise(resolve => { finishRpc = resolve; });
    return Response.json(null);
  } }).then(response => { replied = true; return response; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(replied, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://metering-db.test/rest/v1/rpc/api_metering_register");
  assert.equal(calls[0].body.p_project_id, context.projectId);
  assert.equal(calls[0].body.p_function_name, context.functionName);
  finishRpc();
  const response = await pending;
  assert.equal(response.status, 202);
  assert.equal(await response.text(), "original-options-body");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://allowed.test");
  assert.equal(response.headers.get("X-Original"), "preserved");
  assert.match(response.headers.get("Access-Control-Expose-Headers"), /X-Original/);
  assert.equal(response.headers.get("X-WeDo-Api-Metering-Sink"), "ready");
  assert.equal(response.headers.get("X-WeDo-Api-Metering-Env"), "url_and_key");
  assert.equal(response.headers.get("X-WeDo-Api-Metering-Rpc"), "200");
  assert.match(response.headers.get("X-WeDo-Api-Metering-Register-Ms"), /^\d+$/);
  assert.equal(response.headers.get("X-WeDo-Api-Metering-Db"), "missing");
  assert.ok(!JSON.stringify([...response.headers]).includes(fakeKey));
});

test("missing environment reports only fixed presence labels without a network request", async () => {
  for (const [env, expected] of [[{}, "missing_url"], [{ SUPABASE_URL: "https://metering-db.test" }, "missing_key"]]) {
    const response = await apiMeteringPreflight(baseResponse(), context, { readEnv: name => env[name], fetchImpl: async () => assert.fail("No request without both variables") });
    assert.equal(response.headers.get("X-WeDo-Api-Metering-Sink"), "failed");
    assert.equal(response.headers.get("X-WeDo-Api-Metering-Env"), expected);
    assert.equal(response.headers.get("X-WeDo-Api-Metering-Rpc"), "not_called");
  }
});

test("RPC failures expose a fixed status class and never expose credentials or error contents", async () => {
  for (const status of [401, 403, 404, 429, 503]) {
    let calls = 0;
    const response = await apiMeteringPreflight(baseResponse(), context, { readEnv, fetchImpl: async input => {
      assert.equal(new URL(String(input)).hostname, "metering-db.test");
      calls++;
      return new Response(fakeKey, { status });
    } });
    assert.equal(calls, 2);
    assert.equal(response.headers.get("X-WeDo-Api-Metering-Sink"), "failed");
    assert.equal(response.headers.get("X-WeDo-Api-Metering-Rpc"), status >= 500 ? "5xx" : String(status));
    assert.ok(!JSON.stringify([...response.headers]).includes(fakeKey));
    assert.equal(await response.text(), "original-options-body");
  }
});

test("a real RPC acknowledgement slower than 750ms can complete before the Flow 5s deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0, signal, replied = false;
  const pending = apiMeteringPreflight(baseResponse(), context, { readEnv, fetchImpl: async (_input, init) => {
    calls++; signal = init.signal;
    await new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("test aborted")), { once: true });
      setTimeout(resolve, 1500);
    });
    return Response.json(null);
  } }).then(response => { replied = true; return response; });
  t.mock.timers.tick(1499); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1); assert.equal(signal.aborted, false); assert.equal(replied, false);
  t.mock.timers.tick(1);
  const response = await pending;
  assert.equal(response.headers.get("X-WeDo-Api-Metering-Sink"), "ready");
  assert.equal(response.headers.get("X-WeDo-Api-Metering-Rpc"), "200");
});

test("each of the two RPC attempts has a 5s bound before a fixed timeout result", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0, replied = false;
  const pending = apiMeteringPreflight(baseResponse(), context, { readEnv, fetchImpl: async (_input, init) => {
    attempts++;
    await new Promise(resolve => init.signal.addEventListener("abort", resolve, { once: true }));
    throw new Error(fakeKey);
  } }).then(response => { replied = true; return response; });
  t.mock.timers.tick(4999); await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 1); assert.equal(replied, false);
  t.mock.timers.tick(1); await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2); assert.equal(replied, false);
  t.mock.timers.tick(4999); await new Promise(resolve => setImmediate(resolve));
  assert.equal(replied, false);
  t.mock.timers.tick(1);
  const response = await pending;
  assert.equal(response.status, 202);
  assert.equal(response.headers.get("X-WeDo-Api-Metering-Sink"), "failed");
  assert.equal(response.headers.get("X-WeDo-Api-Metering-Rpc"), "timeout");
  assert.ok(!JSON.stringify([...response.headers]).includes(fakeKey));
});

test("transport errors remain fixed labels without leaking thrown errors", async () => {
  const response = await apiMeteringPreflight(baseResponse(), context, { readEnv, fetchImpl: async () => { throw new Error(fakeKey); } });
  assert.equal(response.status, 202);
  assert.equal(response.headers.get("X-WeDo-Api-Metering-Rpc"), "network_error");
  assert.ok(!JSON.stringify([...response.headers]).includes(fakeKey));
});

test("backend and key diagnostics expose only enums, and runtime logs only the hostname", async t => {
  const logs = [];
  t.mock.method(console, "info", (...args) => logs.push(args));
  const jwt = claims => "test-header." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".test-signature";
  const cases = [
    [jwt({ role: "service_role", sub: "private-subject-never-exposed" }), "service_role"],
    ["sb_secret_synthetic-not-real", "secret_key"],
    [jwt({ role: "anon", sub: "private-subject-never-exposed" }), "other"],
    ["unreadable-synthetic-credential", "unreadable"],
  ];
  for (const [key, expectedClass] of cases) {
    const response = await apiMeteringPreflight(baseResponse(), context, {
      expectedSupabaseHost: "metering-db.test",
      readEnv: name => ({ SUPABASE_URL: "https://user:synthetic-password@metering-db.test/private-path?token=private-query", SUPABASE_SERVICE_ROLE_KEY: key, SUPABASE_DB_URL: "postgresql://test-role:synthetic-db-password@private-database.test/postgres" })[name],
      fetchImpl: async () => Response.json(null),
      postgresRpc: async () => {},
    });
    assert.equal(response.headers.get("X-WeDo-Api-Metering-Backend"), "matches_project");
    assert.equal(response.headers.get("X-WeDo-Api-Metering-Key-Class"), expectedClass);
    assert.equal(response.headers.get("X-WeDo-Api-Metering-Db"), "present");
    const exposed = JSON.stringify([...response.headers]) + JSON.stringify(logs);
    for (const sensitive of [key, "private-subject-never-exposed", "synthetic-password", "private-path", "private-query", "test-signature", "synthetic-db-password", "private-database.test", "postgresql://"])
      assert.ok(!exposed.includes(sensitive));
    const metadata = JSON.parse(logs.at(-1)[1]);
    assert.equal(metadata.backendHost, "metering-db.test");
  }
  const other = await apiMeteringPreflight(baseResponse(), context, { expectedSupabaseHost: "another-project.test", readEnv, fetchImpl: async () => Response.json(null) });
  assert.equal(other.headers.get("X-WeDo-Api-Metering-Backend"), "other_host");
});

test("the actual OPTIONS entrypoint waits for RPC and never creates a business client or calls a provider", async t => {
  t.mock.method(console, "info", () => {});
  const originalFetch = globalThis.fetch, originalDeno = globalThis.Deno;
  let handler, finishRpc, replied = false;
  const hooks = registerHooks({ resolve(specifier, ctx, nextResolve) {
    const source = specifier === "./api-metering-bootstrap.ts" ? "export {};"
      : specifier.startsWith("https://deno.land/") ? "export const serve = handler => globalThis.__captureFlowHandler(handler);"
      : specifier.startsWith("https://esm.sh/") ? "export const createClient = () => { throw Error('Business client must not run during OPTIONS'); };" : null;
    return source === null ? nextResolve(specifier, ctx) : { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
  } });
  globalThis.__captureFlowHandler = value => { handler = value; };
  globalThis.Deno = { env: { get: readEnv } };
  globalThis.fetch = async input => {
    assert.equal(new URL(String(input)).hostname, "metering-db.test");
    await new Promise(resolve => { finishRpc = resolve; });
    return Response.json(null);
  };
  try {
    await import("../supabase/functions/migrate-gestaoclick/index.ts");
    const pending = handler(new Request("https://function.test", { method: "OPTIONS" })).then(response => { replied = true; return response; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(replied, false);
    finishRpc();
    const response = await pending;
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "");
    assert.equal(response.headers.get("X-WeDo-Api-Metering"), "api-metering-20261203-v1");
    assert.equal(response.headers.get("X-WeDo-Api-Metering-Sink"), "ready");
  } finally {
    hooks.deregister(); globalThis.fetch = originalFetch; globalThis.Deno = originalDeno; delete globalThis.__captureFlowHandler;
  }
});
