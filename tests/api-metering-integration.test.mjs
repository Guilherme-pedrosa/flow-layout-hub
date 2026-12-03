import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const entry=readFileSync("supabase/functions/migrate-gestaoclick/index.ts",'utf8');
test('cancelled WAI monitor leaves the original manual migration without metering imports or diagnostics',()=>{
  assert.doesNotMatch(entry,/api-metering|X-WeDo-Api-Metering/);
  assert.match(entry,/if \(req\.method === ['"]OPTIONS['"]\) \{\s*return new Response\(null, \{ headers: corsHeaders \}\);/);
  assert.match(entry,/forceGcApiUserInUrl/);
});

test('schema snapshot keeps counters private and outside automatic migrations',()=>{
  const sql=readFileSync('docs/api-metering-schema.sql','utf8');
  assert.match(sql,/SECURITY INVOKER/);
  assert.match(sql,/ALTER TABLE public.api_metering_events ENABLE ROW LEVEL SECURITY/);
  assert.match(sql,/FROM PUBLIC,anon,authenticated/);
  assert.match(sql,/security_invoker = true/);
});
