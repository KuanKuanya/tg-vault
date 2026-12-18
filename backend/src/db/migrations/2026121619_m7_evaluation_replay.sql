-- M7 回放门槛：离线回放评测运行台账（总方案 §13.7「评测、抽样与灰度」）。
--
-- 语义：模型或提示词变化后，先用带标注样本集离线回放并判定门槛，再决定是否灰度。
-- 本表记录每一次回放的输入指纹（模型摘要 + 提示词/Schema/分类法/脱敏版本 + 数据集版本）、
-- 实测指标、本次使用的门槛、判定结论（passed / failed / inconclusive）与未达标的门槛明细。
--
-- 兼容性：只新增表，不修改既有表语义；既有灰度分档表与 AI 作业表保持有效。
-- 事务性：全部语句可在单一事务内执行（无 CONCURRENTLY / CREATE DATABASE）。
-- 不变量：verdict='passed' 时不得带 blocker_code；failed / inconclusive 必须带稳定错误码
--         （没有证据不是坏证据：缺证据与不达标都必须显式暴露，绝不静默当作通过）。

CREATE TABLE resource_evaluation_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    run_key text NOT NULL,
    model_digest text NOT NULL,
    model_name text NOT NULL,
    prompt_version text NOT NULL,
    schema_version text NOT NULL,
    taxonomy_version text NOT NULL,
    redaction_version text NOT NULL,
    task text NOT NULL,
    dataset_version text NOT NULL,
    dataset_size integer NOT NULL,
    sample_count integer NOT NULL DEFAULT 0,
    failed_count integer NOT NULL DEFAULT 0,
    metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
    thresholds jsonb NOT NULL DEFAULT '{}'::jsonb,
    verdict text NOT NULL,
    failed_gates jsonb NOT NULL DEFAULT '[]'::jsonb,
    blocker_code text,
    source_scope text,
    evaluated_at timestamptz NOT NULL DEFAULT now(),
    actor text NOT NULL DEFAULT 'system',
    request_id text,
    detail jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_evaluation_runs_run_key_key UNIQUE (run_key),
    CONSTRAINT resource_evaluation_runs_run_key_check CHECK (btrim(run_key) <> ''),
    CONSTRAINT resource_evaluation_runs_model_digest_check CHECK (btrim(model_digest) <> ''),
    CONSTRAINT resource_evaluation_runs_model_name_check CHECK (btrim(model_name) <> ''),
    CONSTRAINT resource_evaluation_runs_prompt_version_check CHECK (btrim(prompt_version) <> ''),
    CONSTRAINT resource_evaluation_runs_schema_version_check CHECK (btrim(schema_version) <> ''),
    CONSTRAINT resource_evaluation_runs_taxonomy_version_check CHECK (btrim(taxonomy_version) <> ''),
    CONSTRAINT resource_evaluation_runs_redaction_version_check CHECK (btrim(redaction_version) <> ''),
    CONSTRAINT resource_evaluation_runs_task_check CHECK (
        task IN ('enrich', 'ad_detect', 'dedup_compare', 'image_analyze', 'embedding', 'qa')
    ),
    CONSTRAINT resource_evaluation_runs_dataset_version_check CHECK (btrim(dataset_version) <> ''),
    CONSTRAINT resource_evaluation_runs_dataset_size_check CHECK (dataset_size > 0),
    CONSTRAINT resource_evaluation_runs_sample_count_check CHECK (sample_count >= 0 AND sample_count <= dataset_size),
    CONSTRAINT resource_evaluation_runs_failed_count_check CHECK (failed_count >= 0 AND failed_count <= sample_count),
    CONSTRAINT resource_evaluation_runs_metrics_check CHECK (jsonb_typeof(metrics) = 'object'),
    CONSTRAINT resource_evaluation_runs_thresholds_check CHECK (jsonb_typeof(thresholds) = 'object'),
    CONSTRAINT resource_evaluation_runs_detail_check CHECK (jsonb_typeof(detail) = 'object'),
    CONSTRAINT resource_evaluation_runs_failed_gates_check CHECK (jsonb_typeof(failed_gates) = 'array'),
    CONSTRAINT resource_evaluation_runs_verdict_check CHECK (verdict IN ('passed', 'failed', 'inconclusive')),
    CONSTRAINT resource_evaluation_runs_blocker_code_check CHECK (
        (verdict = 'passed' AND blocker_code IS NULL)
        OR (verdict <> 'passed' AND blocker_code IS NOT NULL AND btrim(blocker_code) <> '')
    ),
    CONSTRAINT resource_evaluation_runs_actor_check CHECK (btrim(actor) <> '')
);

CREATE INDEX resource_evaluation_runs_task_evaluated_at_idx
    ON resource_evaluation_runs (task, evaluated_at DESC);

CREATE INDEX resource_evaluation_runs_verdict_idx
    ON resource_evaluation_runs (verdict);

CREATE INDEX resource_evaluation_runs_model_prompt_idx
    ON resource_evaluation_runs (task, model_digest, prompt_version);
