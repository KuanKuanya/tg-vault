import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildShareKey,
    classifyShareOutcome,
    computeShareBackoff,
    summarizeEntryAvailability,
    ShareHealthError,
    type ShareHealthState,
} from './shareHealthService.js';

/**
 * M3 分享健康服务纯逻辑单元测试。
 *
 * 只覆盖不依赖数据库的函数：检查结论分类、失败退避节奏、分享内部键与入口可用性统计。
 * 安全红线：内部键与统计结果都不得带出完整分享链接或提取码（总方案 §16.1）。
 */

const TARGET_ID = '99999999-9999-4999-8999-999999999999';
const CANDIDATE_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_CANDIDATE_ID = '44444444-4444-4444-8444-444444444444';

function state(overrides: Partial<ShareHealthState> = {}): ShareHealthState {
    return {
        shareKey: 'dist:quark:' + TARGET_ID,
        shareScope: 'DISTRIBUTION',
        provider: 'quark',
        accountId: '11111111-1111-4111-8111-111111111111',
        targetId: TARGET_ID,
        candidateId: CANDIDATE_ID,
        masterId: null,
        editionId: null,
        state: 'HEALTHY',
        lastResult: 'HEALTHY',
        consecutiveFailures: 0,
        lastCheckedAt: '2026-12-16T06:00:00.000Z',
        nextCheckAt: '2026-12-17T06:00:00.000Z',
        entryHidden: false,
        hiddenAt: null,
        hiddenReason: null,
        rebuildRequired: false,
        version: 1,
        updatedAt: '2026-12-16T06:00:00.000Z',
        ...overrides,
    };
}

test('检查结论分类：健康、链接失效、文件被删、提取码错误、会话失效与临时不可用各自落位', () => {
    assert.deepEqual(classifyShareOutcome({ healthy: true }),
        { result: 'HEALTHY', retryable: false, failureClass: 'NONE' });

    assert.deepEqual(classifyShareOutcome({ healthy: false, errorCode: 'link_expired' }),
        { result: 'LINK_EXPIRED', retryable: false, failureClass: 'FINAL' });
    assert.deepEqual(classifyShareOutcome({ healthy: false, errorCode: 'SHARE_NOT_FOUND' }),
        { result: 'LINK_EXPIRED', retryable: false, failureClass: 'FINAL' });
    assert.deepEqual(classifyShareOutcome({ healthy: false, errorCode: 'http_404' }),
        { result: 'LINK_EXPIRED', retryable: false, failureClass: 'FINAL' });

    assert.deepEqual(classifyShareOutcome({ healthy: false, errorCode: 'file_not_exist' }),
        { result: 'FILE_DELETED', retryable: false, failureClass: 'FINAL' });
    assert.deepEqual(classifyShareOutcome({ healthy: false, errorCode: 'file_deleted' }),
        { result: 'FILE_DELETED', retryable: false, failureClass: 'FINAL' });

    assert.deepEqual(classifyShareOutcome({ healthy: false, errorCode: 'share_code_invalid' }),
        { result: 'CODE_INVALID', retryable: false, failureClass: 'FINAL' });
    assert.deepEqual(classifyShareOutcome({ healthy: false, errorCode: 'password_error' }),
        { result: 'CODE_INVALID', retryable: false, failureClass: 'FINAL' });

    assert.deepEqual(classifyShareOutcome({ healthy: false, errorCode: 'session_expired' }),
        { result: 'SESSION_EXPIRED', retryable: false, failureClass: 'FINAL' });
    assert.deepEqual(classifyShareOutcome({ healthy: false, errorCode: 'unauthorized' }),
        { result: 'SESSION_EXPIRED', retryable: false, failureClass: 'FINAL' });

    assert.deepEqual(classifyShareOutcome({ healthy: false, errorCode: 'rate_limit_429' }),
        { result: 'TEMP_UNAVAILABLE', retryable: true, failureClass: 'RETRYABLE' });
    assert.deepEqual(classifyShareOutcome({ healthy: false, errorCode: 'gateway_503' }),
        { result: 'TEMP_UNAVAILABLE', retryable: true, failureClass: 'RETRYABLE' });
});

test('检查结论分类：错误码大小写不敏感，未知错误码按可重试的结果未知处理', () => {
    assert.equal(classifyShareOutcome({ healthy: false, errorCode: 'LINK_EXPIRED' }).result, 'LINK_EXPIRED');
    assert.equal(classifyShareOutcome({ healthy: false, errorCode: 'File_Not_Exist' }).result, 'FILE_DELETED');
    assert.deepEqual(classifyShareOutcome({ healthy: false, errorCode: 'SOMETHING_WEIRD' }),
        { result: 'UNKNOWN', retryable: true, failureClass: 'RETRYABLE' });
    assert.deepEqual(classifyShareOutcome({ healthy: false }),
        { result: 'UNKNOWN', retryable: true, failureClass: 'RETRYABLE' });
});

test('检查结论分类：缺少错误码时按脱敏文案兜底', () => {
    assert.equal(classifyShareOutcome({ healthy: false, errorMessage: '该链接失效' }).result, 'LINK_EXPIRED');
    assert.equal(classifyShareOutcome({ healthy: false, errorMessage: '分享已失效' }).result, 'LINK_EXPIRED');
    assert.equal(classifyShareOutcome({ healthy: false, errorMessage: '提取码不正确' }).result, 'CODE_INVALID');
    assert.equal(classifyShareOutcome({ healthy: false, errorMessage: '账号登录失效' }).result, 'SESSION_EXPIRED');
    assert.equal(classifyShareOutcome({ healthy: false, errorMessage: '会话已过期' }).result, 'SESSION_EXPIRED');
});

test('退避节奏：健康周期每日一次，失败按指数退避并以七天为上限', () => {
    assert.deepEqual(computeShareBackoff(0), { backoffSeconds: 86400, nextCheckDelayHours: 24 });
    assert.deepEqual(computeShareBackoff(1), { backoffSeconds: 86400, nextCheckDelayHours: 24 });
    assert.deepEqual(computeShareBackoff(2), { backoffSeconds: 172800, nextCheckDelayHours: 48 });
    assert.deepEqual(computeShareBackoff(3), { backoffSeconds: 345600, nextCheckDelayHours: 96 });
    assert.deepEqual(computeShareBackoff(4), { backoffSeconds: 604800, nextCheckDelayHours: 168 });
    assert.deepEqual(computeShareBackoff(9), { backoffSeconds: 604800, nextCheckDelayHours: 168 });
    assert.deepEqual(computeShareBackoff(-3), { backoffSeconds: 86400, nextCheckDelayHours: 24 });
});

test('分享内部键稳定且不含链接或提取码', () => {
    assert.equal(buildShareKey({ scope: 'DISTRIBUTION', provider: 'quark', targetId: TARGET_ID }),
        `dist:quark:${TARGET_ID}`);
    assert.equal(buildShareKey({ scope: 'CLOUD', provider: 'baidu', candidateId: CANDIDATE_ID }),
        `cloud:baidu:${CANDIDATE_ID}`);
    assert.equal(buildShareKey({ scope: 'MANUAL', candidateId: CANDIDATE_ID }),
        `manual:${CANDIDATE_ID}`);

    const key = buildShareKey({
        scope: 'DISTRIBUTION',
        provider: 'quark',
        targetId: TARGET_ID,
        externalRef: 'https://pan.quark.cn/s/abcdef?pwd=A1b2',
    });
    assert.ok(!key.includes('pan.quark.cn'), '内部键不得包含分享域名');
    assert.ok(!key.includes('A1b2'), '内部键不得包含提取码');
    assert.ok(!key.includes('http'), '内部键不得包含链接');
});

test('分享内部键缺少可用标识时拒绝生成，避免把外部引用硬塞进键里', () => {
    assert.throws(() => buildShareKey({ scope: 'DISTRIBUTION', provider: 'quark' }),
        (error: unknown) => error instanceof ShareHealthError && error.code === 'SHARE_KEY_INVALID');
    assert.throws(() => buildShareKey({ scope: 'MANUAL', externalRef: 'A1b2' }),
        (error: unknown) => error instanceof ShareHealthError && error.code === 'SHARE_KEY_INVALID');
    assert.throws(() => buildShareKey({ scope: 'CLOUD', provider: 'quark' }),
        (error: unknown) => error instanceof ShareHealthError && error.code === 'SHARE_KEY_INVALID');
});

test('入口可用性统计：可用入口只算健康且未隐藏的入口，一个网盘失效不影响其他入口', () => {
    const states = [
        state({ shareKey: 'a', state: 'HEALTHY', entryHidden: false }),
        state({ shareKey: 'b', state: 'HEALTHY', entryHidden: true, hiddenAt: '2026-12-16T06:00:00.000Z' }),
        state({ shareKey: 'c', state: 'BROKEN', entryHidden: true, hiddenAt: '2026-12-16T06:00:00.000Z' }),
        state({ shareKey: 'd', state: 'DEGRADED', entryHidden: false }),
        state({ shareKey: 'e', state: 'HEALTHY', entryHidden: false }),
    ];
    const summary = summarizeEntryAvailability(states);
    assert.equal(summary.total, 5);
    assert.equal(summary.healthy, 3);
    assert.equal(summary.degraded, 1);
    assert.equal(summary.broken, 1);
    assert.equal(summary.hidden, 2);
    assert.equal(summary.available, 2, '隐藏入口与失效入口都不计入可用');
});

test('入口可用性统计：空集合不报错', () => {
    assert.deepEqual(summarizeEntryAvailability([]),
        { total: 0, healthy: 0, degraded: 0, broken: 0, hidden: 0, available: 0 });
});
