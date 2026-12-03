/// <reference path="./api-metering-postgres-deps.d.ts" />

export type MeteringTransaction = { unsafe(query: string, parameters?: unknown[]): Promise<Record<string, unknown>[]> };
export type MeteringDatabase = { begin<T>(callback: (transaction: MeteringTransaction) => Promise<T>): Promise<T> };
export type MeteringDatabaseConnect = (databaseUrl: string) => Promise<MeteringDatabase>;
export type MeteringRpc = (name: string, payload: unknown) => Promise<void>;
const connections = new Map<string, Promise<MeteringDatabase>>();

async function connect(databaseUrl: string): Promise<MeteringDatabase> {
  let existing = connections.get(databaseUrl);
  if (!existing) {
    existing = (async () => {
      const { default: postgres } = await import("npm:postgres@3.4.8");
      return postgres(databaseUrl, { max: 1, prepare: false, connect_timeout: 5, idle_timeout: 20, max_lifetime: 60, onnotice() {}, connection: { application_name: "wedo-api-metering", statement_timeout: "5000" } });
    })();
    connections.set(databaseUrl, existing);
    existing.catch(() => { if (connections.get(databaseUrl) === existing) connections.delete(databaseUrl); });
  }
  return existing;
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
    const database = await connectDatabase(databaseUrl);
    await database.begin(async transaction => {
      await transaction.unsafe("SET LOCAL ROLE service_role");
      await transaction.unsafe("SET LOCAL statement_timeout = '5000ms'");
      await transaction.unsafe(query, parameters);
    });
  };
}

/** Same hashed-capability SQL function as REST, under anon and a read-only transaction. */
export function createPostgresMeteringSnapshot(readEnv: (name: string) => string | undefined, connectDatabase: MeteringDatabaseConnect = connect) {
  return async (token: string): Promise<unknown> => {
    const databaseUrl = readEnv("SUPABASE_DB_URL");
    if (!databaseUrl) throw new Error("api_metering_database_missing");
    const database = await connectDatabase(databaseUrl);
    return database.begin(async transaction => {
      await transaction.unsafe("SET TRANSACTION READ ONLY");
      await transaction.unsafe("SET LOCAL ROLE anon");
      await transaction.unsafe("SET LOCAL statement_timeout = '5000ms'");
      await transaction.unsafe("SELECT set_config('request.headers',$1::text,true)", [JSON.stringify({ "x-wedo-metering-token": token })]);
      const rows = await transaction.unsafe("SELECT public.api_metering_dashboard_snapshot() AS snapshot");
      return rows[0]?.snapshot;
    });
  };
}
