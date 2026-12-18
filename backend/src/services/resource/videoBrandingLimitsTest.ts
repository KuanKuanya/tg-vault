import assert from 'node:assert/strict';
import test from 'node:test';
import {
    DEFAULT_VIDEO_BRANDING_LIMITS,
    GLOBAL_VIDEO_LIMIT_SCOPE_KEY,
    resolveVideoBrandingLimitsFromDatabase,
    resolveVideoBrandingLimitsFromEnv,
    videoBrandingScopeChain,
    VideoBrandingLimitsError,
    type VideoBrandingLimitDb,
} from './videoBrandingLimits.js';

/**
 * M7-S6 视频处理配额（总方案 §10.5 配额与成本）。
 *
 * 覆盖：
 * - 默认值与原硬编码一致（64 MiB / 120 秒 / 30 秒 / 151 秒）；
 * - 非法环境变量被忽略并记入 invalidEnvKeys（不静默采纳非法值）；
 * - 作用域链 account → source → global；
 * - 库内配额优先，且读库失败明确失败（VIDEO_QUOTA_LOOKUP_FAILED），不静默回落默认值。
 */

/** 构造一个假的库：按固定行返回查询结果。 */
function fakeDb(rows: Array<Record<string, unknown>>): VideoBrandingLimitDb {
    return { query: async () => ({ rows }) };
}

/** 一条合法的库内配额行。 */
function limitRow(overrides: Record<string, unknown> = {}) {
    return {
        scope_type: 'global',
        scope_key: GLOBAL_VIDEO_LIMIT_SCOPE_KEY,
        max_video_bytes: 1024,
        max_source_duration_seconds: 60,
        max_ad_duration_seconds: 20,
        max_output_duration_seconds: 90,
        max_chunk_bytes: 4096,
        ...overrides,
    };
}

test('默认值与既有硬编码一致', () => {
    const limits = resolveVideoBrandingLimitsFromEnv({});
    assert.equal(limits.maxVideoBytes, 64 * 1024 * 1024);
    assert.equal(limits.maxSourceDurationSeconds, 120);
    assert.equal(limits.maxAdDurationSeconds, 30);
    assert.equal(limits.maxOutputDurationSeconds, 151);
    assert.equal(limits.limitsSource, 'default');
    assert.deepEqual(limits.invalidEnvKeys, []);
    assert.deepEqual(DEFAULT_VIDEO_BRANDING_LIMITS.maxChunkBytes, 8 * 1024 * 1024);
});

test('环境变量覆盖生效并标记来源为 env', () => {
    const limits = resolveVideoBrandingLimitsFromEnv({
        VIDEO_BRANDING_MAX_BYTES: '1048576',
        VIDEO_BRANDING_MAX_SOURCE_SECONDS: '90',
        VIDEO_BRANDING_MAX_AD_SECONDS: '15',
        VIDEO_BRANDING_MAX_OUTPUT_SECONDS: '120',
        VIDEO_BRANDING_MAX_CHUNK_BYTES: '65536',
    });
    assert.equal(limits.maxVideoBytes, 1048576);
    assert.equal(limits.maxSourceDurationSeconds, 90);
    assert.equal(limits.maxAdDurationSeconds, 15);
    assert.equal(limits.maxOutputDurationSeconds, 120);
    assert.equal(limits.maxChunkBytes, 65536);
    assert.equal(limits.limitsSource, 'env');
});

test('非法环境变量被忽略并记入 invalidEnvKeys', () => {
    const limits = resolveVideoBrandingLimitsFromEnv({
        VIDEO_BRANDING_MAX_BYTES: '-1',
        VIDEO_BRANDING_MAX_SOURCE_SECONDS: 'abc',
        VIDEO_BRANDING_MAX_AD_SECONDS: '0',
        VIDEO_BRANDING_MAX_OUTPUT_SECONDS: '120',
    });
    // 非法值一律回落默认，不采纳。
    assert.equal(limits.maxVideoBytes, DEFAULT_VIDEO_BRANDING_LIMITS.maxVideoBytes);
    assert.equal(limits.maxSourceDurationSeconds, DEFAULT_VIDEO_BRANDING_LIMITS.maxSourceDurationSeconds);
    assert.equal(limits.maxAdDurationSeconds, DEFAULT_VIDEO_BRANDING_LIMITS.maxAdDurationSeconds);
    assert.deepEqual(limits.invalidEnvKeys.sort(), [
        'VIDEO_BRANDING_MAX_AD_SECONDS',
        'VIDEO_BRANDING_MAX_BYTES',
        'VIDEO_BRANDING_MAX_SOURCE_SECONDS',
    ]);
    // 合法项仍生效。
    assert.equal(limits.maxOutputDurationSeconds, 120);
    assert.equal(limits.limitsSource, 'env');
});

test('作用域链由近及远：account → source → global', () => {
    assert.deepEqual(videoBrandingScopeChain({ scopeType: 'account', scopeKey: 'acc-1' }), [
        { scopeType: 'account', scopeKey: 'acc-1' },
        { scopeType: 'source', scopeKey: 'acc-1' },
        { scopeType: 'global', scopeKey: GLOBAL_VIDEO_LIMIT_SCOPE_KEY },
    ]);
    assert.deepEqual(videoBrandingScopeChain({ scopeType: 'source', scopeKey: 'src-1' }), [
        { scopeType: 'source', scopeKey: 'src-1' },
        { scopeType: 'global', scopeKey: GLOBAL_VIDEO_LIMIT_SCOPE_KEY },
    ]);
    assert.deepEqual(videoBrandingScopeChain({}), [
        { scopeType: 'global', scopeKey: GLOBAL_VIDEO_LIMIT_SCOPE_KEY },
    ]);
});

test('库内配额优先于环境变量，并取最细作用域', async () => {
    const limits = await resolveVideoBrandingLimitsFromDatabase(
        fakeDb([
            limitRow({ scope_type: 'global', scope_key: GLOBAL_VIDEO_LIMIT_SCOPE_KEY, max_video_bytes: 111 }),
            limitRow({ scope_type: 'source', scope_key: 'src-1', max_video_bytes: 222 }),
            limitRow({ scope_type: 'account', scope_key: 'acc-1', max_video_bytes: 333 }),
        ]),
        { scopeType: 'account', scopeKey: 'acc-1' },
    );
    assert.equal(limits.maxVideoBytes, 333);
    assert.equal(limits.limitsSource, 'database');
});

test('库内只有全局配额时按全局生效', async () => {
    const limits = await resolveVideoBrandingLimitsFromDatabase(
        fakeDb([limitRow({ scope_type: 'global', scope_key: GLOBAL_VIDEO_LIMIT_SCOPE_KEY, max_video_bytes: 111 })]),
        { scopeType: 'source', scopeKey: 'src-1' },
    );
    assert.equal(limits.maxVideoBytes, 111);
    assert.equal(limits.limitsSource, 'database');
});

test('库内无生效配额时回落环境变量/默认值', async () => {
    const limits = await resolveVideoBrandingLimitsFromDatabase(fakeDb([]), { scopeType: 'global' });
    assert.equal(limits.limitsSource, 'default');
    assert.equal(limits.maxVideoBytes, DEFAULT_VIDEO_BRANDING_LIMITS.maxVideoBytes);
});

test('读库失败明确失败，不静默回落默认值', async () => {
    const failing: VideoBrandingLimitDb = {
        query: async () => { throw new Error('connection reset'); },
    };
    await assert.rejects(
        () => resolveVideoBrandingLimitsFromDatabase(failing, { scopeType: 'global' }),
        (error: unknown) => error instanceof VideoBrandingLimitsError && error.code === 'VIDEO_QUOTA_LOOKUP_FAILED',
    );
});

test('库内配额行字段非法时明确失败', async () => {
    await assert.rejects(
        () => resolveVideoBrandingLimitsFromDatabase(fakeDb([limitRow({ max_video_bytes: 0 })]), { scopeType: 'global' }),
        (error: unknown) => error instanceof VideoBrandingLimitsError && error.code === 'VIDEO_QUOTA_INVALID_ROW',
    );
});
