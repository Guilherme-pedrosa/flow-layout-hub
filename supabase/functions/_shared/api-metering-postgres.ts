/// <reference path="./api-metering-postgres-deps.d.ts" />

export type MeteringTransaction = { unsafe(query: string, parameters?: unknown[]): Promise<Record<string, unknown>[]> };
export type MeteringDatabase = { begin<T>(callback: (transaction: MeteringTransaction) => Promise<T>): Promise<T> };
export type MeteringDatabaseConnect = (databaseUrl: string) => Promise<MeteringDatabase>;
export type MeteringRpc = (name: string, payload: unknown) => Promise<void>;
let driverConnect: MeteringDatabaseConnect | undefined;
const connections = new Map<string, Promise<MeteringDatabase>>();

/** The Deno-only static driver module installs this before either entrypoint starts. */
export function configureApiMeteringDatabaseConnector(connector: MeteringDatabaseConnect): void {
  if (driverConnect && driverConnect !== connector) throw new Error("api_metering_driver_already_configured");
  driverConnect = connector;
}

async function connect(databaseUrl: string): Promise<MeteringDatabase> {
  if (!driverConnect) throw new Error("api_metering_driver_not_configured");
  let existing = connections.get(databaseUrl);
  if (!existing) {
    existing = driverConnect(databaseUrl);
    connections.set(databaseUrl, existing);
    existing.catch(() => { if (connections.get(databaseUrl) === existing) connections.delete(databaseUrl); });
  }
  return existing;
}

/** Covers driver checkout, connection and SQL, including work before statement_timeout applies. */
async function withinDeadline<T>(operation: (assertActive: () => void) => Promise<T>): Promise<T> {
  let expired = false;
  const timeoutError = () => Object.assign(new Error("api_metering_database_timeout"), { code: "METERING_DB_TIMEOUT" });
  const assertActive = () => { if (expired) throw timeoutError(); };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { expired = true; reject(timeoutError()); }, 5000); });
  try { return await Promise.race([operation(assertActive), timeout]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

/** Fixed RPC names and bound parameters only. No caller can provide SQL or a database destination. */
export function createPostgresMeteringRpc(readEnv: (name: string) => string | undefined, connectDatabase: MeteringDatabaseConnect = connect): MeteringRpc {
  return async (name, input) => {
    const payload = input as Record<string, unknown>;
    let query: string, parameters: unknown[];
    if (name === "api_metering_record") {
      query = "SELECT public.api_metering_record($1::jsonb)"; parameters = [JSON.stringify(payload.p_event)];
    } else if (name === "api_metering_register") {
      query = "SELECT public.api_metering_register($1::text,$2::text,$3::text)"; parameters = [payload.p_project_id, payload.p_function_name, payload.p_release_version];
    } else if (name === "api_metering_report_failure") {
      query = "SELECT public.api_metering_report_failure($1::text,$2::text,$3::text,$4::text,$5::text,$6::timestamptz)"; parameters = [payload.p_id, payload.p_project_id, payload.p_function_name, payload.p_release_version, payload.p_stage, payload.p_occurred_at];
    } else throw new Error("api_metering_rpc_not_allowed");
    const databaseUrl = readEnv("SUPABASE_DB_URL");
    if (!databaseUrl) throw new Error("api_metering_database_missing");
    await withinDeadline(async assertActive => {
      const database = await connectDatabase(databaseUrl);
      assertActive();
      await database.begin(async transaction => {
        assertActive();
        await transaction.unsafe("SET LOCAL ROLE service_role");
        assertActive();
        await transaction.unsafe("SET LOCAL statement_timeout = '5000ms'");
        assertActive();
        await transaction.unsafe(query, parameters);
        assertActive();
      });
    });
  };
}

/** Same hashed-capability SQL function as REST, under anon and a read-only transaction. */
export function createPostgresMeteringSnapshot(readEnv: (name: string) => string | undefined, connectDatabase: MeteringDatabaseConnect = connect) {
  return async (token: string): Promise<unknown> => {
    const databaseUrl = readEnv("SUPABASE_DB_URL");
    if (!databaseUrl) throw new Error("api_metering_database_missing");
    return withinDeadline(async assertActive => {
      const database = await connectDatabase(databaseUrl);
      assertActive();
      return database.begin(async transaction => {
        assertActive();
        await transaction.unsafe("SET TRANSACTION READ ONLY");
        assertActive();
        await transaction.unsafe("SET LOCAL ROLE anon");
        assertActive();
        await transaction.unsafe("SET LOCAL statement_timeout = '5000ms'");
        assertActive();
        await transaction.unsafe("SELECT set_config('request.headers',$1::text,true)", [JSON.stringify({ "x-wedo-metering-token": token })]);
        assertActive();
        const rows = await transaction.unsafe("SELECT public.api_metering_dashboard_snapshot() AS snapshot");
        assertActive();
        return rows[0]?.snapshot;
      });
    });
  };
}
