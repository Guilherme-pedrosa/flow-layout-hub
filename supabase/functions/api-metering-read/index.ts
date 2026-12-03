import "../_shared/api-metering-postgres-driver.ts";
import { createApiMeteringReaderHandler } from "../_shared/api-metering-reader.ts";

// Flow's Data API is unreachable; preserve its exact capability-checked SQL snapshot over Edge HTTPS.
Deno.serve(createApiMeteringReaderHandler({ readEnv: (name) => Deno.env.get(name) }));

// reader db

// static db
