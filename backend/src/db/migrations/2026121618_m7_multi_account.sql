-- M7-S2 多账号与多目标（总方案 §15.1 M7 规模化运营、§10.1 多网盘分发、§10.5 配额与预算、§15.2 通用门禁）。
--
-- 复用既有模型，不重复建设状态机：
--   1) storage_accounts 仍是唯一的存储账号表，本迁移只做前向扩列，不改既有列语义；
--   2) resource_distribution_plans / resource_distribution_targets / resource_distribution_files
--      仍是唯一的分发状态机，本迁移不新增任何分发表；
--   3) 每日配额台账 resource_account_quota_ledger 是 append-only 旁路账本：
--      一天一行，历史日期的行只追加不再改写。
--
-- 不变式：
--   1) 全部语句在单一事务内执行（不使用 CREATE INDEX CONCURRENTLY / CREATE DATABASE 等事务外语句）；
--   2) 不修改既有迁移，不删除历史数据；
--   3) 列扩展一律 ADD COLUMN IF NOT EXISTS，约束显式命名并在 DO 块内判存后添加，
--      因此本迁移可以安全应用到已存在的库（重复执行也不会失败）；
--   4) 全部时间戳 timestamptz NOT NULL DEFAULT now()；
--   5) 凭据、分享链接与提取码不得进入本表：storage_accounts.config 里的凭据既不外泄也不复制。

-- ---------------------------------------------------------------------------
-- 1) 存储账号扩列：容量上限、每日转存流量、并发目标数、账号状态与优先级
-- ---------------------------------------------------------------------------
-- quota_bytes            账号容量上限（NULL = 不限）
-- used_bytes             账号已用容量（累计写入）
-- daily_transfer_quota_bytes  每日转存流量上限（NULL = 不限）
-- daily_transfer_used_bytes   当日已用转存流量
-- daily_quota_reset_at  每日配额重置时间（过期即清零当日计数并推进重置时间）
-- max_concurrent_targets 同一账号在一个分发计划里可同时承载的目标数
-- status                 active（接新任务）/ draining（不接新任务但保留在途）/ disabled（完全退出）
-- priority               选账号时的优先级（数值小者优先）
ALTER TABLE storage_accounts
    ADD COLUMN IF NOT EXISTS quota_bytes bigint NULL,
    ADD COLUMN IF NOT EXISTS used_bytes bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS daily_transfer_quota_bytes bigint NULL,
    ADD COLUMN IF NOT EXISTS daily_transfer_used_bytes bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS daily_quota_reset_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS max_concurrent_targets integer NOT NULL DEFAULT 2,
    ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS priority integer NOT NULL DEFAULT 100;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
        WHERE conrelid = 'storage_accounts'::regclass AND conname = 'storage_accounts_quota_bytes_check') THEN
        ALTER TABLE storage_accounts ADD CONSTRAINT storage_accounts_quota_bytes_check
            CHECK (quota_bytes IS NULL OR quota_bytes >= 0);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
        WHERE conrelid = 'storage_accounts'::regclass AND conname = 'storage_accounts_used_bytes_check') THEN
        ALTER TABLE storage_accounts ADD CONSTRAINT storage_accounts_used_bytes_check CHECK (used_bytes >= 0);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
        WHERE conrelid = 'storage_accounts'::regclass AND conname = 'storage_accounts_daily_transfer_quota_bytes_check') THEN
        ALTER TABLE storage_accounts ADD CONSTRAINT storage_accounts_daily_transfer_quota_bytes_check
            CHECK (daily_transfer_quota_bytes IS NULL OR daily_transfer_quota_bytes >= 0);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
        WHERE conrelid = 'storage_accounts'::regclass AND conname = 'storage_accounts_daily_transfer_used_bytes_check') THEN
        ALTER TABLE storage_accounts ADD CONSTRAINT storage_accounts_daily_transfer_used_bytes_check
            CHECK (daily_transfer_used_bytes >= 0);
    END IF;
    -- 容量上限只在设置上限的账号上生效；未设上限（NULL）的账号不受该约束。
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
        WHERE conrelid = 'storage_accounts'::regclass AND conname = 'storage_accounts_used_within_quota_check') THEN
        ALTER TABLE storage_accounts ADD CONSTRAINT storage_accounts_used_within_quota_check
            CHECK (quota_bytes IS NULL OR used_bytes <= quota_bytes);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
        WHERE conrelid = 'storage_accounts'::regclass AND conname = 'storage_accounts_max_concurrent_targets_check') THEN
        ALTER TABLE storage_accounts ADD CONSTRAINT storage_accounts_max_concurrent_targets_check
            CHECK (max_concurrent_targets > 0);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
        WHERE conrelid = 'storage_accounts'::regclass AND conname = 'storage_accounts_status_check') THEN
        ALTER TABLE storage_accounts ADD CONSTRAINT storage_accounts_status_check
            CHECK (status IN ('active', 'draining', 'disabled'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
        WHERE conrelid = 'storage_accounts'::regclass AND conname = 'storage_accounts_priority_check') THEN
        ALTER TABLE storage_accounts ADD CONSTRAINT storage_accounts_priority_check CHECK (priority >= 0);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS storage_accounts_status_priority_idx ON storage_accounts (status, priority);
CREATE INDEX IF NOT EXISTS storage_accounts_type_is_active_idx ON storage_accounts (type, is_active);

-- ---------------------------------------------------------------------------
-- 2) 每日配额消耗台账（append-only：一个账号一天一行，历史行只追加不改写）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS resource_account_quota_ledger (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL REFERENCES storage_accounts(id) ON DELETE CASCADE,
    quota_date date NOT NULL,
    transferred_bytes bigint NOT NULL DEFAULT 0,
    reserved_bytes bigint NOT NULL DEFAULT 0,
    used_bytes bigint NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_account_quota_ledger_account_id_quota_date_key UNIQUE (account_id, quota_date),
    CONSTRAINT resource_account_quota_ledger_transferred_bytes_check CHECK (transferred_bytes >= 0),
    CONSTRAINT resource_account_quota_ledger_reserved_bytes_check CHECK (reserved_bytes >= 0),
    CONSTRAINT resource_account_quota_ledger_used_bytes_check CHECK (used_bytes >= 0)
);

CREATE INDEX IF NOT EXISTS resource_account_quota_ledger_account_date_idx
    ON resource_account_quota_ledger (account_id, quota_date DESC);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'resource_account_quota_ledger'::regclass AND tgname = 'resource_account_quota_ledger_updated_at') THEN
        CREATE TRIGGER resource_account_quota_ledger_updated_at
            BEFORE UPDATE ON resource_account_quota_ledger
            FOR EACH ROW
            EXECUTE FUNCTION update_updated_at();
    END IF;
END $$;
