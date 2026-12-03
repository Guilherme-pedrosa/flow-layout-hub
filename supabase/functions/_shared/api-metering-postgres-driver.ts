/// <reference path="./api-metering-postgres-deps.d.ts" />
import postgres from "npm:postgres@3.4.8";
import { configureApiMeteringDatabaseConnector } from "./api-metering-postgres.ts";

// Static import is part of the Deno deployment graph, never resolved during a request.
configureApiMeteringDatabaseConnector(async databaseUrl => postgres(databaseUrl, {
  max: 1, prepare: false, connect_timeout: 5, idle_timeout: 20, max_lifetime: 60,
  onnotice() {}, connection: { application_name: "wedo-api-metering", statement_timeout: "5000" },
}));
