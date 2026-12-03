// WAI monitoring cancelled at the owner's request. No imports, database or provider access.
Deno.serve(
  () =>
    new Response(JSON.stringify({ error: "monitoring_inactive" }), {
      status: 410,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    }),
);

// dormant
