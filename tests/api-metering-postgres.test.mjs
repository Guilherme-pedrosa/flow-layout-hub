import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPostgresMeteringRpc, createPostgresMeteringSnapshot } from "../supabase/functions/_shared/api-metering-postgres.ts";
import { createApiMeteringSink } from "../supabase/functions/_shared/api-metering.ts";
import { createApiMeteringReaderHandler } from "../supabase/functions/_shared/api-metering-reader.ts";
import { apiMeteringPreflight } from "../supabase/functions/_shared/api-metering-preflight.ts";

const projectId = "55f81e16-0a64-4ba8-9347-badc42f20650";
const context = { projectId, functionName: "migrate-gestaoclick", releaseVersion: "api-metering-20261203-v1" };
const databaseUrl = "postgresql://fixture:synthetic-db-password@database.invalid/postgres";
const readEnv = name => name === "SUPABASE_DB_URL" ? databaseUrl : undefined;
const snapshot = { schema_version: 1, project_id: projectId, captured_at: "2026-12-03T20:00:00Z", window_start_date: "2026-12-01", api_metering_hourly: [], api_metering_health: [], api_daily: [], api_sources: [] };

test("Postgres writer uses only existing RPCs with service_role and bound values", async () => {
  const statements = [], connections = [];
  const rpc = createPostgresMeteringRpc(readEnv, async url => {
    connections.push(url);
    return { begin: async callback => callback({ unsafe: async (query, parameters = []) => { statements.push({ query, parameters }); return []; } }) };
  });
  const identity = "source'); DROP TABLE public.api_metering_events;--";
  await rpc("api_metering_register", { p_project_id: projectId, p_function_name: context.functionName, p_release_version: context.releaseVersion });
  await rpc("api_metering_record", { p_event: { id: "same-event", source: identity } });
  await rpc("api_metering_report_failure", { p_id: "failure-fixture", p_project_id: projectId, p_function_name: context.functionName, p_release_version: context.releaseVersion, p_stage: "begin", p_occurred_at: snapshot.captured_at });
  assert.equal(connections.length, 3); assert.ok(connections.every(url => url === databaseUrl));
  assert.equal(statements.filter(row => row.query === "SET LOCAL ROLE service_role").length, 3);
  assert.equal(statements.filter(row => row.query === "SET LOCAL statement_timeout = '5000ms'").length, 3);
  const calls = statements.filter(row => row.query.startsWith("SELECT public."));
  assert.equal(calls.length, 3); assert.ok(calls.every(row => /\$1/.test(row.query)));
  assert.equal(JSON.parse(calls[1].parameters[0]).source, identity);
  assert.ok(!statements.some(row => row.query.includes(identity) || row.query.includes(databaseUrl)));
  await assert.rejects(rpc("DROP TABLE anything", {}), /rpc_not_allowed/);
  assert.equal(connections.length, 3);
});

test("database binding selects Postgres for records and registration without touching HTTP or requiring another key", async () => {
  const calls = [], observed = [];
  const sink = createApiMeteringSink(async () => assert.fail("Data API must not be called"), readEnv, { postgresRpc: async (name, payload) => { calls.push({ name, payload }); }, onRpc: value => observed.push(value) });
  await sink.register(context);
  await sink.record({ id: "idempotent-fixture", ...context, source: "fixture", provider: "gc", method: "GET", route: "/api/produtos", startedAt: snapshot.captured_at, completedAt: null, outcome: "pending", status: null, durationMs: null });
  assert.deepEqual(calls.map(row => row.name), ["api_metering_register", "api_metering_record"]);
  assert.equal(calls[1].payload.p_event.id, "idempotent-fixture");
  assert.ok(observed.every(row => row.transport === "postgres" && row.status === "db_ready"));
});

test("Postgres retry keeps event identity and circuit/failure recovery never erases failures", async t => {
  let now = 0, failing = true, attempts = 0;
  const calls = [], logs = [], observed = [];
  t.mock.method(Date, "now", () => now); t.mock.method(console, "error", (...args) => logs.push(args));
  const sink = createApiMeteringSink(async () => assert.fail("No HTTP fallback for this binding"), readEnv, { postgresRpc: async (name, payload) => {
    calls.push({ name, payload }); attempts++;
    if (failing) throw Object.assign(new Error(databaseUrl), { code: "CONNECT_TIMEOUT" });
  }, onRpc: value => observed.push(value) });
  const event = { id: "same-id-both-attempts", ...context, source: "fixture", provider: "gc", method: "GET", route: "/api/produtos", startedAt: snapshot.captured_at, completedAt: null, outcome: "pending", status: null, durationMs: null };
  await assert.rejects(sink.record(event), /api_metering_write_failed/);
  assert.equal(attempts, 2); assert.equal(calls[0].payload.p_event.id, calls[1].payload.p_event.id);
  await sink.failure({ ...context, eventId: event.id, stage: "begin", occurredAt: snapshot.captured_at });
  await assert.rejects(sink.register(context), /circuit_open/); assert.equal(attempts, 2);
  now = 30_001; failing = false; await sink.register(context);
  assert.deepEqual(calls.slice(2).map(row => row.name), ["api_metering_register", "api_metering_report_failure"]);
  assert.ok(observed.some(row => row.status === "db_timeout"));
  assert.ok(!JSON.stringify(logs).includes("synthetic-db-password"));
});

test("reader transaction is read-only, anon and uses the same database capability verifier", async () => {
  const transactions = [];
  const read = createPostgresMeteringSnapshot(readEnv, async () => ({ begin: async callback => {
    const statements = []; transactions.push(statements);
    return callback({ unsafe: async (query, parameters = []) => { statements.push({ query, parameters }); return query.includes("dashboard_snapshot") ? [{ snapshot }] : []; } });
  } }));
  const tokens = ["a".repeat(40), "b".repeat(40)];
  assert.deepEqual(await Promise.all(tokens.map(token => read(token))), [snapshot, snapshot]);
  for (let i = 0; i < transactions.length; i++) {
    const rows = transactions[i];
    assert.deepEqual(rows.slice(0, 3).map(row => row.query), ["SET TRANSACTION READ ONLY", "SET LOCAL ROLE anon", "SET LOCAL statement_timeout = '5000ms'"]);
    assert.equal(rows[3].query, "SELECT set_config('request.headers',$1::text,true)");
    assert.equal(JSON.parse(rows[3].parameters[0])["x-wedo-metering-token"], tokens[i]);
    assert.equal(rows[4].query, "SELECT public.api_metering_dashboard_snapshot() AS snapshot");
    assert.ok(!rows.some(row => row.query.includes(tokens[i])));
  }
});

test("Edge reader rejects missing capability, nonempty body and GET without any database access", async () => {
  const handler = createApiMeteringReaderHandler({ readEnv, snapshot: async () => assert.fail("No database access for invalid request") });
  assert.equal((await handler(new Request("https://reader.test", { method: "OPTIONS" }))).status, 204);
  assert.equal((await handler(new Request("https://reader.test"))).status, 405);
  assert.equal((await handler(new Request("https://reader.test", { method: "POST", body: "{}" }))).status, 401);
  assert.equal((await handler(new Request("https://reader.test", { method: "POST", headers: { "x-wedo-metering-token": "a".repeat(40), "Content-Type": "application/json" }, body: JSON.stringify({ sql: "DROP TABLE x", url: databaseUrl }) }))).status, 400);
});

test("Edge reader returns only the fixed snapshot; capability errors and private database errors stay masked", async () => {
  const token = "synthetic-private-capability-" + "a".repeat(40);
  const request = () => new Request("https://reader.test", { method: "POST", headers: { "x-wedo-metering-token": token, "Content-Type": "application/json" }, body: "{}" });
  const handler = createApiMeteringReaderHandler({ readEnv, snapshot: async value => { assert.equal(value, token); return snapshot; } });
  const response = await handler(request()); assert.equal(response.status, 200); assert.deepEqual(await response.json(), snapshot);
  for (const [code, status] of [["PT401", 401], ["CONNECT_TIMEOUT", 503]]) {
    const fail = createApiMeteringReaderHandler({ readEnv, snapshot: async () => { throw Object.assign(new Error(databaseUrl + token), { code }); } });
    const rejected = await fail(request()); assert.equal(rejected.status, status);
    const raw = await rejected.text(); assert.ok(!raw.includes(token) && !raw.includes(databaseUrl) && !raw.includes("synthetic-db-password"));
  }
  const wrongProject = createApiMeteringReaderHandler({ readEnv, snapshot: async () => ({ ...snapshot, project_id: "other-project" }) });
  assert.equal((await wrongProject(request())).status, 503);
});

test("Postgres preflight waits for the actual database acknowledgement and reports its transport", async t => {
  t.mock.method(console, "info", () => {}); let finish, replied = false;
  const pending = apiMeteringPreflight(new Response(null, { status: 200 }), context, { readEnv, postgresRpc: async name => { assert.equal(name, "api_metering_register"); await new Promise(resolve => { finish = resolve; }); } }).then(response => { replied = true; return response; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(replied, false); finish();
  const response = await pending;
  assert.equal(response.headers.get("X-WeDo-Api-Metering-Sink"), "ready");
  assert.equal(response.headers.get("X-WeDo-Api-Metering-Transport"), "postgres");
  assert.equal(response.headers.get("X-WeDo-Api-Metering-Rpc"), "db_ready");
});


test("five-second writer deadline includes connector checkout and never starts SQL after expiry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let releaseConnection, began = 0, settled = false;
  const rpc = createPostgresMeteringRpc(readEnv, () => new Promise(resolve => { releaseConnection = resolve; }));
  const pending = rpc("api_metering_register", { p_project_id: projectId, p_function_name: context.functionName, p_release_version: context.releaseVersion });
  pending.then(() => { settled = true; }, () => { settled = true; });
  const rejected = assert.rejects(pending, error => error.code === "METERING_DB_TIMEOUT");
  t.mock.timers.tick(4999); await Promise.resolve(); assert.equal(settled, false);
  t.mock.timers.tick(1); await rejected;
  releaseConnection({ begin: async () => { began++; assert.fail("Expired operation must not begin SQL"); } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(began, 0);
});

test("reader deadline includes an unacknowledged SQL query and returns a fixed unavailable response", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let releaseQuery, enteredQuery;
  const entered = new Promise(resolve => { enteredQuery = resolve; });
  const read = createPostgresMeteringSnapshot(readEnv, async () => ({ begin: async callback => callback({ unsafe: async query => {
    if (query.includes("dashboard_snapshot")) { enteredQuery(); return new Promise(resolve => { releaseQuery = resolve; }); }
    return [];
  } }) }));
  const handler = createApiMeteringReaderHandler({ readEnv, snapshot: read });
  let replied = false;
  const pending = handler(new Request("https://reader.test", { method: "POST", headers: { "Content-Type": "application/json", "x-wedo-metering-token": "a".repeat(40) }, body: "{}" })).then(response => { replied = true; return response; });
  await entered; t.mock.timers.tick(4999); await Promise.resolve(); assert.equal(replied, false);
  t.mock.timers.tick(1); const response = await pending;
  assert.equal(response.status, 503); assert.deepEqual(await response.json(), { error: "snapshot_unavailable" });
  releaseQuery([{ snapshot }]); await new Promise(resolve => setImmediate(resolve));
});

test("published entrypoint graph includes the pinned static driver before metering starts", async () => {
  const read = name => readFile(new URL("../supabase/functions/" + name, import.meta.url), "utf8");
  const [driver, bootstrap, reader, writer, pure] = await Promise.all([
    read("_shared/api-metering-postgres-driver.ts"), read("migrate-gestaoclick/api-metering-bootstrap.ts"),
    read("api-metering-read/index.ts"), read("migrate-gestaoclick/index.ts"), read("_shared/api-metering-postgres.ts"),
  ]);
  assert.match(driver, /import postgres from "npm:postgres@3\.4\.8"/);
  assert.match(bootstrap, /^import "\.\.\/_shared\/api-metering-postgres-driver\.ts";/);
  assert.match(reader, /^import "\.\.\/_shared\/api-metering-postgres-driver\.ts";/);
  assert.match(writer, /^import ['"]\.\/api-metering-bootstrap\.ts['"]/);
  assert.doesNotMatch(pure + driver, /import\s*\(/);
});
