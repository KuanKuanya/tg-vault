-- P0-03 统一紧急下架协议（总方案 §11.3 冻结与投诉、§12 投诉下架闭环）。
--
-- 背景：结果未知的下架动作（state='unknown'）会让工单永远无法闭环，
-- 运营在紧急场景下没有合法的关闭通道，只能改库或弃置工单。
--
-- 本迁移提供：
--   1) 下架工单新增终态 'emergency_closed'：紧急关闭后工单终结，但未确认的远端写入另行留痕；
--   2) 新表 resource_takedown_emergency_items：逐条记录「结果未知、待对账」的下架动作，
--      紧急关闭不会把它们丢掉，运营台账可以直接查询与逐条处置。
--
-- 不变式：
--   1) 全部语句在单一事务内执行；
--   2) CHECK 约束显式命名；
--   3) 时间戳统一 timestamptz NOT NULL DEFAULT now()；
--   4) 不修改既有迁移、不删除历史数据。

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint
        WHERE conrelid = 'resource_takedown_requests'::regclass
          AND conname = 'resource_takedown_requests_state_check') THEN
        ALTER TABLE resource_takedown_requests
            DROP CONSTRAINT resource_takedown_requests_state_check;
    END IF;
END $$;

ALTER TABLE resource_takedown_requests
    ADD CONSTRAINT resource_takedown_requests_state_check
    CHECK (state IN ('open','verified','frozen','takedown_in_progress','taken_down',
        'rejected','emergency_closed','closed'));

-- 紧急关闭时仍未确认的下架动作：逐条留痕，状态可流转（对账完成或运营接受）。
CREATE TABLE IF NOT EXISTS resource_takedown_emergency_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    takedown_request_id uuid NOT NULL REFERENCES resource_takedown_requests(id) ON DELETE CASCADE,
    action_id uuid NOT NULL REFERENCES resource_takedown_actions(id) ON DELETE CASCADE,
    action_type text NOT NULL,
    target_type text NOT NULL,
    target_id uuid,
    state text NOT NULL DEFAULT 'open' CONSTRAINT resource_takedown_emergency_items_state_check
        CHECK (state IN ('open','reconciled','accepted')),
    reason_code text,
    closed_by text,
    closed_at timestamptz,
    resolution_note text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_takedown_emergency_items_action_id_key UNIQUE (action_id)
);

CREATE INDEX IF NOT EXISTS resource_takedown_emergency_items_state_idx
    ON resource_takedown_emergency_items (state, created_at DESC);

CREATE INDEX IF NOT EXISTS resource_takedown_emergency_items_request_idx
    ON resource_takedown_emergency_items (takedown_request_id, state);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'resource_takedown_emergency_items'::regclass
          AND tgname = 'resource_takedown_emergency_items_updated_at') THEN
        CREATE TRIGGER resource_takedown_emergency_items_updated_at
            BEFORE UPDATE ON resource_takedown_emergency_items
            FOR EACH ROW
            EXECUTE FUNCTION update_updated_at();
    END IF;
END $$;
