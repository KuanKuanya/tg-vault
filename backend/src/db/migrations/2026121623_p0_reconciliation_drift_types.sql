-- P0-04 对账真实核验（总方案 §16.2 对账、§10.5 事实核对）。
--
-- 背景：既有对账只核验「远端分享是否还活着」这一个布尔量，从不比对远端版本号与远端内容摘要，
-- 于是「版本漂移 / 摘要漂移 / 发布版本漂移」三类真实漂移被静默吞掉。
--
-- 本迁移只做前向扩展：
--   1) 扩充 resource_reconciliation_findings.drift_type 的取值集合，让真实核验能落库这三类差异；
--   2) 不改既有列语义、不删历史数据、不新增表。
--
-- 不变式：
--   1) 全部语句在单一事务内执行；
--   2) CHECK 约束显式命名；
--   3) 时间戳统一 timestamptz NOT NULL DEFAULT now()。

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint
        WHERE conrelid = 'resource_reconciliation_findings'::regclass
          AND conname = 'resource_reconciliation_findings_drift_type_check') THEN
        ALTER TABLE resource_reconciliation_findings
            DROP CONSTRAINT resource_reconciliation_findings_drift_type_check;
    END IF;
END $$;

ALTER TABLE resource_reconciliation_findings
    ADD CONSTRAINT resource_reconciliation_findings_drift_type_check
    CHECK (drift_type IN (
        'SHARE_MISSING',
        'SHARE_INVALID',
        'TARGET_MISSING',
        'PUBLICATION_MISMATCH',
        'ENTRY_HIDDEN_MISMATCH',
        'STORAGE_ORPHAN',
        -- P0-04：远端版本与本地记录不一致（分享修订号 / 发布版本）。
        'SHARE_REVISION_MISMATCH',
        'PUBLICATION_VERSION_MISMATCH',
        -- P0-04：远端内容摘要与本地清单摘要不一致。
        'TARGET_DIGEST_MISMATCH'
    ));

-- 真实核验需要按远端版本比对：给差异表补一个可检索的远端版本列。
ALTER TABLE resource_reconciliation_findings
    ADD COLUMN IF NOT EXISTS remote_revision text NULL;

-- 真实核验需要按远端摘要比对：给差异表补一个可检索的远端摘要列。
ALTER TABLE resource_reconciliation_findings
    ADD COLUMN IF NOT EXISTS remote_digest text NULL;

CREATE INDEX IF NOT EXISTS resource_reconciliation_findings_drift_type_idx
    ON resource_reconciliation_findings (drift_type, created_at DESC);
