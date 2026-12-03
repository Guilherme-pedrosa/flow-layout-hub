import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const entry=readFileSync("supabase/functions/migrate-gestaoclick/index.ts",'utf8');
const bootstrap=readFileSync("supabase/functions/migrate-gestaoclick/api-metering-bootstrap.ts",'utf8');
test('meter is installed before fetch snapshots and exposes its deployed version',()=>{
  const firstImport=entry.match(/^import\s+(?:[^;]*?from\s+)?["']([^"']+)["']/m)?.[1];
  assert.equal(firstImport,"./api-metering-bootstrap.ts");
  assert.match(bootstrap,/installApiMetering\(/);
  assert.ok(bootstrap.includes("55f81e16-0a64-4ba8-9347-badc42f20650"));
  assert.ok(bootstrap.includes("migrate-gestaoclick"));
  assert.match(entry,/['"]X-WeDo-Api-Metering['"]:\s*['"]api-metering-20261203-v1['"]/);
});
test('schema snapshot keeps counters private and outside automatic migrations',()=>{
  const sql=readFileSync('docs/api-metering-schema.sql','utf8');
  assert.match(sql,/SECURITY INVOKER/);
  assert.match(sql,/ALTER TABLE public.api_metering_events ENABLE ROW LEVEL SECURITY/);
  assert.match(sql,/FROM PUBLIC,anon,authenticated/);
  assert.match(sql,/security_invoker = true/);
});
