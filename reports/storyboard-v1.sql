-- Read-only G4 v1. Bind UTC [from,to), tariff array, optional project, logged drops.
WITH bounds AS (
  SELECT $1::timestamptz AS lo, $2::timestamptz AS hi, $4::text AS project
), tariffs AS (
  SELECT * FROM jsonb_to_recordset($3::jsonb) AS t(
    model text, version text, valid_from timestamptz, valid_to timestamptz,
    input_rate numeric, cached_rate numeric, output_rate numeric)
), ledger AS MATERIALIZED (
  SELECT k.operation_id, k.created_at, k.error_code,
         CASE WHEN k.status = 'IN_PROGRESS'
                   AND k.created_at <= statement_timestamp() - interval '2 minutes'
              THEN 'UNKNOWN_EXPIRED' ELSE k.status END AS outcome,
         m.request_id, m.source, m.action, coalesce(m.actual_model,'unknown') AS model,
         m.prompt_version, m.schema_version, m.sdk_ms,
         m.input_tokens, m.output_tokens, m.cached_tokens, m.failure_category
  FROM storyboard_closed_keys k
  LEFT JOIN storyboard_operation_metrics m USING (operation_id)
  CROSS JOIN bounds b
  WHERE k.created_at >= b.lo AND k.created_at < b.hi
    AND (b.project IS NULL OR k.project_id = b.project)
    AND k.error_code IS DISTINCT FROM 'NOT_SENT'
    AND m.failure_category IS DISTINCT FROM 'not_sent'
    AND m.source IS DISTINCT FROM 'demo'
), live AS MATERIALIZED (
  SELECT * FROM ledger WHERE source = 'ai' AND outcome <> 'IN_PROGRESS'
), priced AS (
  -- At most one effective rate per operation, even for a malformed rate card.
  SELECT l.*, t.version AS tariff_version,
         l.cached_tokens > l.input_tokens AS anomalous,
         CASE WHEN l.sdk_ms IS NOT NULL AND l.input_tokens IS NOT NULL
                   AND l.output_tokens IS NOT NULL
                   AND (l.cached_tokens IS NULL OR l.cached_tokens <= l.input_tokens)
              THEN (greatest(l.input_tokens - coalesce(l.cached_tokens,0),0) * t.input_rate
                    + coalesce(l.cached_tokens,0) * t.cached_rate
                    + l.output_tokens * t.output_rate) / 1000000.0
         END AS estimate
  FROM live l
  LEFT JOIN LATERAL (
    SELECT * FROM tariffs WHERE model = l.model AND l.model <> 'unknown'
      AND valid_from <= l.created_at AND (valid_to IS NULL OR l.created_at < valid_to)
    ORDER BY valid_from DESC, version LIMIT 1
  ) t ON true
), totals AS (
  -- Never join a call to the scenes it produced. The empty grouping set always returns a total.
  SELECT grouping(action) AS is_total, action, model, prompt_version, schema_version,
         array_agg(DISTINCT tariff_version ORDER BY tariff_version)
           FILTER (WHERE tariff_version IS NOT NULL) AS tariff_versions,
         count(*) AS operations,
         count(sdk_ms) AS sdk_calls,
         count(*) FILTER (WHERE sdk_ms IS NOT NULL AND input_tokens IS NOT NULL
                           AND output_tokens IS NOT NULL) AS known_usage,
         count(*) FILTER (WHERE outcome = 'UNKNOWN_EXPIRED' AND sdk_ms IS NULL) AS unknown_dispatch,
         sum(input_tokens) FILTER (WHERE sdk_ms IS NOT NULL) AS input_tokens,
         sum(output_tokens) FILTER (WHERE sdk_ms IS NOT NULL) AS output_tokens,
         sum(cached_tokens) FILTER (WHERE sdk_ms IS NOT NULL) AS cached_tokens,
         count(*) FILTER (WHERE anomalous) AS cache_anomalies,
         sum(estimate) AS estimated_cost,
         count(*) FILTER (WHERE estimate IS NOT NULL AND cached_tokens IS NOT NULL) AS fully_priced,
         count(*) FILTER (WHERE outcome = 'SUCCEEDED') AS valid_results,
         count(*) FILTER (WHERE error_code = 'RATE_LIMIT') AS rate_limit,
         count(*) FILTER (WHERE error_code IN ('MODEL_OUTPUT_TRUNCATED','INCOMPLETE')) AS incomplete,
         count(*) FILTER (WHERE error_code = 'MODEL_REFUSAL') AS refusal,
         count(*) FILTER (WHERE outcome = 'UNKNOWN_EXPIRED') AS outcome_unknown
  FROM priced
  GROUP BY GROUPING SETS ((), (action,model,prompt_version,schema_version))
), summary AS (
  SELECT is_total, action, model, prompt_version, schema_version,
    (to_jsonb(t) - 'is_total') || jsonb_build_object(
      'usage_coverage', coalesce(to_jsonb(round(known_usage::numeric/nullif(sdk_calls,0),6)), '"нет данных"'),
      'reliability', coalesce(to_jsonb(round(valid_results::numeric/nullif(operations,0),6)), '"нет данных"'),
      'cost_complete', operations > 0 AND fully_priced = operations
    ) AS metrics
  FROM totals t
), writes AS (
  -- One successful PUT can have 20 audit rows. Failed PUTs exist only in HTTP measurements.
  SELECT DISTINCT a.request_id FROM storyboard_put_audit a CROSS JOIN bounds b
  WHERE a.recorded_at >= b.lo AND a.recorded_at < b.hi
    AND (b.project IS NULL OR a.project_id = b.project)
), puts AS (
  SELECT request_id, status_code, http_ms FROM storyboard_http_measurements h CROSS JOIN bounds b
  WHERE h.recorded_at >= b.lo AND h.recorded_at < b.hi
    AND h.method = 'PUT' AND h.handling_kind = 'save'
    AND (b.project IS NULL OR h.project_id = b.project)
), observations AS (
  SELECT action, model, prompt_version, schema_version, 'sdk' AS layer,
         outcome = 'SUCCEEDED' AS ok, sdk_ms AS ms
  FROM live WHERE sdk_ms IS NOT NULL
  UNION ALL
  SELECT l.action,l.model,l.prompt_version,l.schema_version,'http',
         h.status_code BETWEEN 200 AND 299,h.http_ms
  FROM live l LEFT JOIN storyboard_http_measurements h
    ON h.request_id = l.request_id AND h.operation_id = l.operation_id
    AND h.method = 'POST' AND h.handling_kind = 'new'
  UNION ALL
  SELECT 'PUT', NULL,NULL,NULL,'http',p.status_code BETWEEN 200 AND 299,p.http_ms
  FROM puts p
  UNION ALL
  SELECT 'PUT', NULL,NULL,NULL,'http',NULL,NULL
  FROM writes w WHERE NOT EXISTS (
    SELECT FROM storyboard_http_measurements h WHERE h.request_id = w.request_id
  )
), latencies AS (
  SELECT action,model,prompt_version,schema_version,layer,
         CASE WHEN ok THEN 'success' WHEN NOT ok THEN 'error' ELSE 'missing' END AS result,
         count(ms) AS samples, count(*) FILTER (WHERE ms IS NULL) AS missing_http,
         percentile_cont(0.50) WITHIN GROUP (ORDER BY ms) AS p50_ms,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95_ms
  FROM observations GROUP BY action,model,prompt_version,schema_version,layer,ok
)
SELECT jsonb_build_object(
  'report_version',1,
  'total',(SELECT metrics FROM summary WHERE is_total = 1),
  'without_metrics',(SELECT count(*) FROM ledger WHERE request_id IS NULL),
  'dropped',CASE WHEN $4::text IS NULL THEN $5::bigint END,
  'missing_http',(SELECT coalesce(sum(missing_http),0) FROM latencies),
  'groups',coalesce((SELECT jsonb_agg(metrics ORDER BY action,model,prompt_version,schema_version)
                     FROM summary WHERE is_total = 0),'[]'),
  'latencies',coalesce((SELECT jsonb_agg(to_jsonb(l) ORDER BY action,model,prompt_version,schema_version,layer,result)
                        FROM latencies l),'[]')
) AS report;
