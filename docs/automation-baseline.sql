BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15s';

SELECT now() AT TIME ZONE 'UTC' AS snapshot_utc,
       count(*) AS candidates,
       count(DISTINCT source_id) AS source_records,
       count(*) FILTER (WHERE status = 'draft') AS drafts,
       count(*) FILTER (WHERE nullif(btrim(description), '') IS NULL) AS missing_description,
       count(*) FILTER (WHERE ingest_fingerprint IS NULL) AS missing_ingest_fingerprint,
       count(*) FILTER (WHERE confidence = 0.85) AS parser_score_85,
       count(*) FILTER (WHERE confidence >= 0.95) AS parser_score_ge_95
FROM resource_candidates;

WITH links AS (
    SELECT DISTINCT candidate.id, regexp_replace(item->>'url', '[?#].*$', '') AS url
    FROM resource_candidates candidate
    CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(candidate.normalized_data->'sources') = 'array'
             THEN candidate.normalized_data->'sources' ELSE '[]'::jsonb END
    ) item
    WHERE item->>'url' ~* '^https://pan\.(baidu\.com|quark\.cn)/s/'
), reused AS (
    SELECT url, count(*) AS occurrences FROM links GROUP BY url HAVING count(*) > 1
)
SELECT (SELECT count(DISTINCT id) FROM links) AS candidates_with_links,
       count(DISTINCT reused.url) AS reused_paths,
       count(DISTINCT links.id) AS affected_candidates,
       coalesce(max(occurrences), 0) AS max_candidates_per_path
FROM links JOIN reused USING (url);

COMMIT;
