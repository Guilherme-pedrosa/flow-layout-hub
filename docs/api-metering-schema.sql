-- Outbound HTTP attempts, not business operations or internal broker calls.
-- Pending rows are deliberately visible: a worker can stop between begin/send/end.
CREATE TABLE IF NOT EXISTS public.api_metering_events (
  id uuid PRIMARY KEY,
  project_id text NOT NULL CHECK (project_id ~ '^[a-z0-9._-]{1,80}$'),
  function_name text NOT NULL CHECK (function_name ~ '^[a-z0-9._-]{1,100}$'),
  source text NOT NULL CHECK (source ~ '^[a-z0-9._-]{1,100}$'),
  release_version text NOT NULL CHECK (release_version ~ '^[a-z0-9._-]{1,100}$'),
  provider text NOT NULL CHECK (provider IN ('gc', 'auvo')),
  method text NOT NULL CHECK (method IN ('GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS','CONNECT','TRACE','OTHER')),
  route text NOT NULL CHECK (route ~ '^/(api|v1|v2)/([a-z_]+|:other)$'),
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  outcome text NOT NULL CHECK (outcome IN ('pending','response','network_error')),
  status smallint CHECK (status BETWEEN 100 AND 599),
  duration_ms bigint CHECK (duration_ms >= 0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (outcome = 'pending' AND completed_at IS NULL AND status IS NULL AND duration_ms IS NULL)
    OR (outcome = 'response' AND completed_at IS NOT NULL AND status IS NOT NULL AND duration_ms IS NOT NULL)
    OR (outcome = 'network_error' AND completed_at IS NOT NULL AND status IS NULL AND duration_ms IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS api_metering_events_started_idx ON public.api_metering_events(started_at);
CREATE INDEX IF NOT EXISTS api_metering_events_project_time_idx ON public.api_metering_events(project_id, started_at);
CREATE INDEX IF NOT EXISTS api_metering_events_pending_idx ON public.api_metering_events(started_at) WHERE outcome = 'pending';

CREATE TABLE IF NOT EXISTS public.api_metering_health (
  project_id text NOT NULL,
  function_name text NOT NULL,
  release_version text NOT NULL,
  -- A successful registration confirms this version is running. It is not an
  -- API request or a claim that other functions/time windows were instrumented.
  enabled_at timestamptz,
  first_event_at timestamptz,
  last_seen_at timestamptz,
  last_response_at timestamptz,
  last_failure_at timestamptz,
  write_failures_count bigint NOT NULL DEFAULT 0 CHECK (write_failures_count >= 0),
  PRIMARY KEY(project_id, function_name, release_version)
);

CREATE TABLE IF NOT EXISTS public.api_metering_failures (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 250),
  project_id text NOT NULL,
  function_name text NOT NULL,
  release_version text NOT NULL,
  stage text NOT NULL CHECK (stage IN ('identity','begin','result','register')),
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS api_metering_failures_time_idx ON public.api_metering_failures(occurred_at);

ALTER TABLE public.api_metering_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.api_metering_health ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.api_metering_failures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.api_metering_events, public.api_metering_health, public.api_metering_failures FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.api_metering_events, public.api_metering_health TO service_role;
GRANT SELECT, INSERT ON public.api_metering_failures TO service_role;

CREATE OR REPLACE FUNCTION public.api_metering_record(p_event jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id uuid := (p_event->>'id')::uuid;
  v_existing public.api_metering_events%ROWTYPE;
  v_now timestamptz := clock_timestamp();
BEGIN
  INSERT INTO public.api_metering_events(id, project_id, function_name, source,
    release_version, provider, method, route, started_at, completed_at, outcome, status, duration_ms)
  VALUES(v_id, p_event->>'projectId', p_event->>'functionName', p_event->>'source',
    p_event->>'releaseVersion', p_event->>'provider', p_event->>'method', p_event->>'route',
    (p_event->>'startedAt')::timestamptz, (p_event->>'completedAt')::timestamptz,
    p_event->>'outcome', (p_event->>'status')::smallint, (p_event->>'durationMs')::bigint)
  ON CONFLICT(id) DO NOTHING;

  SELECT * INTO STRICT v_existing FROM public.api_metering_events WHERE id = v_id FOR UPDATE;
  IF v_existing.project_id IS DISTINCT FROM p_event->>'projectId'
    OR v_existing.function_name IS DISTINCT FROM p_event->>'functionName'
    OR v_existing.source IS DISTINCT FROM p_event->>'source'
    OR v_existing.release_version IS DISTINCT FROM p_event->>'releaseVersion'
    OR v_existing.provider IS DISTINCT FROM p_event->>'provider'
    OR v_existing.method IS DISTINCT FROM p_event->>'method'
    OR v_existing.route IS DISTINCT FROM p_event->>'route'
    OR v_existing.started_at IS DISTINCT FROM (p_event->>'startedAt')::timestamptz
  THEN RAISE EXCEPTION 'api_metering_event_identity_conflict'; END IF;

  -- A delayed/retried begin cannot downgrade a completed event. A lost begin
  -- can be recovered by inserting its complete result with the same UUID.
  IF v_existing.outcome = 'pending' AND p_event->>'outcome' <> 'pending' THEN
    UPDATE public.api_metering_events SET completed_at = (p_event->>'completedAt')::timestamptz,
      outcome = p_event->>'outcome', status = (p_event->>'status')::smallint,
      duration_ms = (p_event->>'durationMs')::bigint, recorded_at = v_now WHERE id = v_id;
  ELSIF v_existing.outcome <> 'pending' AND p_event->>'outcome' <> 'pending' AND
    (v_existing.outcome IS DISTINCT FROM p_event->>'outcome'
      OR v_existing.status IS DISTINCT FROM (p_event->>'status')::smallint
      OR v_existing.completed_at IS DISTINCT FROM (p_event->>'completedAt')::timestamptz
      OR v_existing.duration_ms IS DISTINCT FROM (p_event->>'durationMs')::bigint)
  THEN RAISE EXCEPTION 'api_metering_event_result_conflict'; END IF;

  INSERT INTO public.api_metering_health(project_id,function_name,release_version,enabled_at,first_event_at,last_seen_at,last_response_at)
  VALUES(p_event->>'projectId',p_event->>'functionName',p_event->>'releaseVersion',v_now,v_now,v_now,
    CASE WHEN p_event->>'outcome' = 'response' THEN v_now END)
  ON CONFLICT(project_id,function_name,release_version) DO UPDATE SET
    enabled_at = coalesce(api_metering_health.enabled_at,v_now),
    first_event_at = coalesce(api_metering_health.first_event_at,v_now), last_seen_at = v_now,
    last_response_at = coalesce(excluded.last_response_at,api_metering_health.last_response_at);
END;
$$;
REVOKE ALL ON FUNCTION public.api_metering_record(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_metering_record(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.api_metering_report_failure(
  p_id text, p_project_id text, p_function_name text, p_release_version text,
  p_stage text, p_occurred_at timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE v_inserted integer;
BEGIN
  INSERT INTO public.api_metering_failures(id,project_id,function_name,release_version,stage,occurred_at)
    VALUES(p_id,p_project_id,p_function_name,p_release_version,p_stage,p_occurred_at)
    ON CONFLICT(id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN RETURN; END IF;
  INSERT INTO public.api_metering_health(project_id,function_name,release_version,last_failure_at,write_failures_count)
    VALUES(p_project_id,p_function_name,p_release_version,p_occurred_at,1)
  ON CONFLICT(project_id,function_name,release_version) DO UPDATE SET
    last_failure_at = greatest(api_metering_health.last_failure_at,excluded.last_failure_at),
    write_failures_count = api_metering_health.write_failures_count + 1;
END;
$$;
REVOKE ALL ON FUNCTION public.api_metering_report_failure(text,text,text,text,text,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_metering_report_failure(text,text,text,text,text,timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.api_metering_register(p_project_id text,p_function_name text,p_release_version text)
RETURNS void LANGUAGE sql SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  INSERT INTO public.api_metering_health(project_id,function_name,release_version,enabled_at,last_seen_at)
  VALUES(p_project_id,p_function_name,p_release_version,clock_timestamp(),clock_timestamp())
  ON CONFLICT(project_id,function_name,release_version) DO UPDATE SET
    enabled_at = coalesce(api_metering_health.enabled_at,excluded.enabled_at),
    last_seen_at = excluded.last_seen_at;
$$;
REVOKE ALL ON FUNCTION public.api_metering_register(text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.api_metering_register(text,text,text) TO service_role;

CREATE OR REPLACE VIEW public.api_metering_hourly WITH (security_invoker = true) AS
SELECT project_id,function_name,source,provider,release_version,
  date_trunc('hour',started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS hour_start,
  (started_at AT TIME ZONE 'America/Sao_Paulo')::date AS usage_date,
  extract(hour FROM started_at AT TIME ZONE 'America/Sao_Paulo')::smallint AS usage_hour,
  count(*) AS attempts,
  count(*) FILTER (WHERE outcome = 'response') AS responses,
  count(*) FILTER (WHERE outcome = 'network_error') AS network_errors,
  count(*) FILTER (WHERE outcome = 'pending') AS pending,
  count(*) FILTER (WHERE status BETWEEN 200 AND 299) AS responses_2xx,
  count(*) FILTER (WHERE status BETWEEN 300 AND 399) AS responses_3xx,
  count(*) FILTER (WHERE status BETWEEN 400 AND 499) AS responses_4xx,
  count(*) FILTER (WHERE status BETWEEN 500 AND 599) AS responses_5xx,
  count(*) FILTER (WHERE status = 429) AS status_429,
  count(*) FILTER (WHERE status = 403) AS status_403,
  max(coalesce(completed_at,started_at)) AS last_event_at
FROM public.api_metering_events
GROUP BY project_id,function_name,source,provider,release_version,
  date_trunc('hour',started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
  (started_at AT TIME ZONE 'America/Sao_Paulo')::date,
  extract(hour FROM started_at AT TIME ZONE 'America/Sao_Paulo')::smallint;
REVOKE ALL ON public.api_metering_hourly FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.api_metering_hourly TO service_role;
