import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import {
    GLOBAL_VIDEO_LIMIT_SCOPE_KEY,
    resolveVideoBrandingLimitsFromDatabase,
    VideoBrandingLimitsError,
} from './videoBrandingLimits.js';

/**
 * M7-S6 视频处理配额的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 库内配额按作用域由近及远生效（account → source → global）；
 * - 过期（effective_until 已过）与未生效（effective_from 在未来）的配额不生效；
 * - UNIQUE (scope_type, scope_key) 与命名 CHECK 约束真实生效；
 * - 读库失败明确失败，不静默回落默认值。
 *
 * 说明：使用 withScratchDatabaseVersions 只应用稳定前缀与本分支迁移。
 */

const VERSIONS = ['2026121622'];
const PREFIX_THROUGH = '2026121621';

function withM7Database(operation: (database: Pool) => Promise<void>): Promise<void> {
    return withScratchDatabaseVersions(VERSIONS, operation, { prefixThrough: PREFIX_THROUGH });
}

/**
 * 取触发约束名。
 *
 * 不用错误消息文本匹配：Postgres 会把超过 63 字节的标识符截断
 * （例如 `..._max_source_duration_seconds_check` 会被截成 `..._ch`），
 * 消息匹配会漏判；`error.constraint` 给出的是数据库里的真实约束名。
 */
function constraintOf(error: unknown): string {
    return (error as { constraint?: string }).constraint ?? '';
}

async function insertLimit(
    database: Pool,
    overrides: Partial<{
        scope_type: string;
        scope_key: string;
        max_video_bytes: number;
        max_source_duration_seconds: number;
        max_ad_duration_seconds: number;
        max_output_duration_seconds: number;
        max_chunk_bytes: number;
        effective_from: string;
        effective_until: string | null;
        reason: string;
    }> = {},
): Promise<void> {
    await database.query(
        `INSERT INTO resource_video_processing_limits
            (scope_type, scope_key, max_video_bytes, max_source_duration_seconds, max_ad_duration_seconds,
             max_output_duration_seconds, max_chunk_bytes, effective_from, effective_until, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, now()), $9::timestamptz, $10)`,
        [
            overrides.scope_type ?? 'global',
            overrides.scope_key ?? GLOBAL_VIDEO_LIMIT_SCOPE_KEY,
            overrides.max_video_bytes ?? 1024,
            overrides.max_source_duration_seconds ?? 60,
            overrides.max_ad_duration_seconds ?? 20,
            overrides.max_output_duration_seconds ?? 90,
            overrides.max_chunk_bytes ?? 4096,
            overrides.effective_from ?? null,
            overrides.effective_until ?? null,
            overrides.reason ?? '验收配额',
        ],
    );
}

test('全局配额生效，来源与账号配额按由近及远覆盖', async () => {
    await withM7Database(async database => {
        await insertLimit(database, { scope_type: 'global', scope_key: GLOBAL_VIDEO_LIMIT_SCOPE_KEY, max_video_bytes: 100 });
        await insertLimit(database, { scope_type: 'source', scope_key: 'src-1', max_video_bytes: 200 });
        await insertLimit(database, { scope_type: 'account', scope_key: 'acc-1', max_video_bytes: 300 });

        const global = await resolveVideoBrandingLimitsFromDatabase(database, { scopeType: 'global' });
        assert.equal(global.limitsSource, 'database');
        assert.equal(global.maxVideoBytes, 100);

        const source = await resolveVideoBrandingLimitsFromDatabase(database, { scopeType: 'source', scopeKey: 'src-1' });
        assert.equal(source.maxVideoBytes, 200);

        const account = await resolveVideoBrandingLimitsFromDatabase(database, { scopeType: 'account', scopeKey: 'acc-1' });
        assert.equal(account.maxVideoBytes, 300);
    });
});

test('来源没有自己的配额时回落到全局配额', async () => {
    await withM7Database(async database => {
        await insertLimit(database, { scope_type: 'global', scope_key: GLOBAL_VIDEO_LIMIT_SCOPE_KEY, max_video_bytes: 100 });
        const limits = await resolveVideoBrandingLimitsFromDatabase(database, { scopeType: 'source', scopeKey: 'src-missing' });
        assert.equal(limits.maxVideoBytes, 100);
        assert.equal(limits.limitsSource, 'database');
    });
});

test('过期与未生效的配额不参与判定', async () => {
    await withM7Database(async database => {
        // 过期行：生效窗口整体在过去（窗口本身必须满足 effective_until > effective_from 的 CHECK）。
        await insertLimit(database, {
            scope_type: 'global', scope_key: GLOBAL_VIDEO_LIMIT_SCOPE_KEY, max_video_bytes: 100,
            effective_from: '2020-01-01T00:00:00Z', effective_until: '2020-02-01T00:00:00Z',
        });
        // 未生效行：生效时间在未来。
        await insertLimit(database, {
            scope_type: 'source', scope_key: 'src-1', max_video_bytes: 200,
            effective_from: '2999-01-01T00:00:00Z',
        });
        const limits = await resolveVideoBrandingLimitsFromDatabase(database, { scopeType: 'source', scopeKey: 'src-1' });
        // 两条都不生效 → 回落默认，且明确标记来源。
        assert.equal(limits.limitsSource, 'default');
    });
});

test('库内没有配额时回落默认值且来源标记为 default', async () => {
    await withM7Database(async database => {
        const limits = await resolveVideoBrandingLimitsFromDatabase(database, { scopeType: 'global' });
        assert.equal(limits.limitsSource, 'default');
        assert.equal(limits.maxVideoBytes, 64 * 1024 * 1024);
        assert.equal(limits.maxSourceDurationSeconds, 120);
    });
});

test('同一作用域不得存在两条配额（UNIQUE 约束真实生效）', async () => {
    await withM7Database(async database => {
        await insertLimit(database, { scope_type: 'global', scope_key: GLOBAL_VIDEO_LIMIT_SCOPE_KEY });
        await assert.rejects(
            () => insertLimit(database, { scope_type: 'global', scope_key: GLOBAL_VIDEO_LIMIT_SCOPE_KEY }),
            (error: unknown) => constraintOf(error) === 'resource_video_processing_limits_scope_uniq',
        );
    });
});

test('上限必须为正数（命名 CHECK 约束真实生效）', async () => {
    await withM7Database(async database => {
        await assert.rejects(
            () => insertLimit(database, { scope_type: 'global', scope_key: 'zero-bytes', max_video_bytes: 0 }),
            (error: unknown) => constraintOf(error) === 'resource_video_processing_limits_max_video_bytes_check',
        );
        await assert.rejects(
            () => insertLimit(database, { scope_type: 'global', scope_key: 'zero-duration', max_source_duration_seconds: 0 }),
            // 约束名超过 63 字节时 Postgres 会截断存储，这里按前缀比对。
            (error: unknown) => constraintOf(error).startsWith('resource_video_processing_limits_max_source_duration_seconds'),
        );
        await assert.rejects(
            () => insertLimit(database, { scope_type: 'global', scope_key: 'zero-chunk', max_chunk_bytes: 0 }),
            (error: unknown) => constraintOf(error) === 'resource_video_processing_limits_max_chunk_bytes_check',
        );
    });
});

test('作用域类型与生效窗口约束真实生效', async () => {
    await withM7Database(async database => {
        await assert.rejects(
            () => insertLimit(database, { scope_type: 'unknown', scope_key: 'x' }),
            (error: unknown) => constraintOf(error) === 'resource_video_processing_limits_scope_type_check',
        );
        await assert.rejects(
            () => insertLimit(database, {
                scope_type: 'global', scope_key: 'bad-window',
                effective_from: '2026-12-18T00:00:00Z', effective_until: '2026-12-17T00:00:00Z',
            }),
            (error: unknown) => constraintOf(error) === 'resource_video_processing_limits_effective_window_check',
        );
    });
});

test('配额变更原因必须留痕（reason 非空约束真实生效）', async () => {
    await withM7Database(async database => {
        await assert.rejects(
            () => insertLimit(database, { scope_type: 'global', scope_key: 'no-reason', reason: '  ' }),
            (error: unknown) => constraintOf(error) === 'resource_video_processing_limits_reason_check',
        );
    });
});

test('库内配额字段非法时明确失败（VIDEO_QUOTA_INVALID_ROW）', async () => {
    await withM7Database(async database => {
        // 绕过 CHECK 直接写入非法值，验证读取侧不会静默采纳。
        await database.query(
            `ALTER TABLE resource_video_processing_limits DROP CONSTRAINT resource_video_processing_limits_max_video_bytes_check`,
        );
        await insertLimit(database, { scope_type: 'global', scope_key: GLOBAL_VIDEO_LIMIT_SCOPE_KEY, max_video_bytes: -5 });
        await assert.rejects(
            () => resolveVideoBrandingLimitsFromDatabase(database, { scopeType: 'global' }),
            (error: unknown) => error instanceof VideoBrandingLimitsError && error.code === 'VIDEO_QUOTA_INVALID_ROW',
        );
    });
});
