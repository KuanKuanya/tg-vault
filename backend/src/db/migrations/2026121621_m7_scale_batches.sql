-- M7 多来源历史批次台账（总方案 §15.1「多来源历史批次」、§12.3「按来源统计采集产出与来源质量」、
-- §15.2「批次失败不阻塞新采集」）。
--
-- 语义：批次是**汇总视图**，不是新的状态机：
--   - 来源自身状态仍在 resource_sources.health_state（熔断 / 限频 / 降级 / 暂停）；
--   - 采集任务状态仍在 resource_collection_tasks（queued / running / succeeded / failed / ...）；
--   - 本表只记录「一次批次编排」的窗口、涉及的任务、涉及的来源与聚合计数，供历史回溯与按来源统计。
--
-- 计数口径（服务层 scaleBatchService 保证）：
--   source_count  本批次涉及的来源数（去重，一个来源一次只记一个结论）；
--   task_count    本批次涉及的采集任务数（task_ids 的长度）；
--   success_count 结论为成功的来源数；
--   failure_count 结论为失败的来源数（含任务失败、限频、熔断、适配器异常）；
--   skipped_count 结论为跳过的来源数（来源类型未登记/未启用、来源已停用等未实际采集的情形）；
--   items_total   采集到的条目总数；items_ingested 实际入库（新增修订）的条目数。
--
-- 不变式：
--   1) batch_key 唯一：同一批次键重复触发复用既有批次，不新建、不重复累计；
--   2) 计数不得为负，且 success_count + failure_count + skipped_count = source_count；
--   3) window_start < window_end；
--   4) state='running' 当且仅当 finished_at IS NULL（收口必须同时写结束时间与耗时）；
--   5) failure_summary 只按稳定原因码聚合（如 {"SOURCE_RATE_LIMITED": 3}），
--      不含凭据、完整分享链接或提取码（总方案 §16.1）；
--   6) task_ids / source_ids 只保存标识列表，用于幂等判定与来源维度回溯。
--
-- 事务性：全部语句可在单一事务内执行（不使用 CREATE INDEX CONCURRENTLY / CREATE DATABASE 等事务外语句）。
-- 兼容性：仅新增表，不修改既有表语义、不删除历史数据、不新增触发器。

CREATE TABLE resource_scale_batches (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_key text NOT NULL,
    scope_key text NOT NULL,
    source_kind text,
    window_start timestamptz NOT NULL,
    window_end timestamptz NOT NULL,
    state text NOT NULL DEFAULT 'running',
    source_count integer NOT NULL DEFAULT 0,
    task_count integer NOT NULL DEFAULT 0,
    success_count integer NOT NULL DEFAULT 0,
    failure_count integer NOT NULL DEFAULT 0,
    skipped_count integer NOT NULL DEFAULT 0,
    items_total integer NOT NULL DEFAULT 0,
    items_ingested integer NOT NULL DEFAULT 0,
    duration_ms bigint,
    failure_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
    task_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
    source_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    created_by text NOT NULL DEFAULT 'system',
    request_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_scale_batches_batch_key_uniq UNIQUE (batch_key),
    CONSTRAINT resource_scale_batches_batch_key_check CHECK (btrim(batch_key) <> ''),
    CONSTRAINT resource_scale_batches_scope_key_check CHECK (btrim(scope_key) <> ''),
    CONSTRAINT resource_scale_batches_state_check
        CHECK (state IN ('running','succeeded','partial','failed','cancelled')),
    CONSTRAINT resource_scale_batches_window_check CHECK (window_start < window_end),
    CONSTRAINT resource_scale_batches_source_count_check CHECK (source_count >= 0),
    CONSTRAINT resource_scale_batches_task_count_check CHECK (task_count >= 0),
    CONSTRAINT resource_scale_batches_success_count_check CHECK (success_count >= 0),
    CONSTRAINT resource_scale_batches_failure_count_check CHECK (failure_count >= 0),
    CONSTRAINT resource_scale_batches_skipped_count_check CHECK (skipped_count >= 0),
    CONSTRAINT resource_scale_batches_items_total_check CHECK (items_total >= 0),
    CONSTRAINT resource_scale_batches_items_ingested_check CHECK (items_ingested >= 0),
    CONSTRAINT resource_scale_batches_duration_ms_check CHECK (duration_ms IS NULL OR duration_ms >= 0),
    CONSTRAINT resource_scale_batches_failure_summary_check CHECK (jsonb_typeof(failure_summary) = 'object'),
    CONSTRAINT resource_scale_batches_task_ids_check CHECK (jsonb_typeof(task_ids) = 'array'),
    CONSTRAINT resource_scale_batches_source_ids_check CHECK (jsonb_typeof(source_ids) = 'array'),
    CONSTRAINT resource_scale_batches_created_by_check CHECK (btrim(created_by) <> ''),
    CONSTRAINT resource_scale_batches_counter_consistency_check
        CHECK (success_count + failure_count + skipped_count >= source_count
               AND task_count >= success_count),
    CONSTRAINT resource_scale_batches_state_finished_check
        CHECK ((state = 'running') = (finished_at IS NULL))
);

-- 按 scope 回溯历史批次（运维面板与按来源统计的取数路径）。
CREATE INDEX resource_scale_batches_scope_started_idx
    ON resource_scale_batches (scope_key, started_at DESC);

-- 按状态筛选未收口 / 失败批次（异常定位）。
CREATE INDEX resource_scale_batches_state_idx
    ON resource_scale_batches (state);

-- 按来源类型回溯批次（§12.3 按来源统计采集产出与来源质量）。
CREATE INDEX resource_scale_batches_kind_started_idx
    ON resource_scale_batches (source_kind, started_at DESC)
    WHERE source_kind IS NOT NULL;
