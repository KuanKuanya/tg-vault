import assert from 'node:assert/strict';
import test from 'node:test';
import {
    assertRestorable,
    classifyExecutorFailure,
    deriveExpectedActionTypes,
    redactRestricted,
    redactText,
    TakedownClosureError,
} from './takedownClosureService.js';

/**
 * M3 冻结与投诉下架闭环纯逻辑单元测试。
 *
 * 只覆盖不依赖数据库的函数：动作类型推导、执行器失败分类、重新上线资格判定与脱敏。
 * 数据库路径（核实冻结、逐项处置台账、指标、工单闭环、读模型）由集成环境验证。
 */

test('按范围推导下架动作类型：没有任何关联对象时只冻结范围对象', () => {
    const types = deriveExpectedActionTypes('master', false, false, false, false);
    assert.deepEqual(types, ['FREEZE']);
});

test('按范围推导下架动作类型：有发布绑定时隐藏文章，有下载入口时同时撤回入口并关闭下载', () => {
    const withSources = deriveExpectedActionTypes('master', true, false, false, false, { hasSources: true });
    assert.deepEqual(withSources, ['FREEZE', 'HIDE_HALO_ARTICLE', 'WITHDRAW_HALO_SOURCE', 'DISABLE_DOWNLOAD']);

    const withoutSources = deriveExpectedActionTypes('master', true, false, false, false);
    assert.deepEqual(withoutSources, ['FREEZE', 'HIDE_HALO_ARTICLE']);
    assert.ok(!withoutSources.includes('WITHDRAW_HALO_SOURCE'));
    assert.ok(!withoutSources.includes('DISABLE_DOWNLOAD'));
});

test('按范围推导下架动作类型：分享、副本、资产与公开预览各自成动作', () => {
    const types = deriveExpectedActionTypes('candidate', true, true, true, true, { hasSources: true, hasPreview: true });
    assert.deepEqual(types, [
        'FREEZE',
        'HIDE_HALO_ARTICLE',
        'WITHDRAW_HALO_SOURCE',
        'DISABLE_DOWNLOAD',
        'REVOKE_SHARE',
        'DELETE_PAN_COPY',
        'QUARANTINE_ASSET',
        'CLEAR_PUBLIC_PREVIEW',
    ]);
});

test('执行器失败分类：明确失败落 failed', () => {
    const failure = classifyExecutorFailure(Object.assign(new Error('远端拒绝下线'), { code: 'E_REMOTE_REJECT' }));
    assert.equal(failure.state, 'failed');
    assert.equal(failure.errorCode, 'E_REMOTE_REJECT');
    assert.match(failure.errorMessage, /远端拒绝下线/);
});

test('执行器失败分类：超时与连接中断属于结果未知，不得算成功', () => {
    const timedOut = classifyExecutorFailure(Object.assign(new Error('请求超时'), { code: 'ETIMEDOUT' }));
    assert.equal(timedOut.state, 'unknown');

    const reset = classifyExecutorFailure(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
    assert.equal(reset.state, 'unknown');

    const marked = classifyExecutorFailure(Object.assign(new Error('写请求已发出但没有回执'), { unknown: true }));
    assert.equal(marked.state, 'unknown');

    const byText = classifyExecutorFailure(new Error('连接中断，远端状态未知'));
    assert.equal(byText.state, 'unknown');
});

test('执行器失败分类：错误消息脱敏，不泄露分享链接与提取码', () => {
    const failure = classifyExecutorFailure(new Error('撤销 https://pan.baidu.com/s/abcdef 失败，提取码 abcd'));
    assert.ok(!failure.errorMessage.includes('pan.baidu.com'));
    assert.match(failure.errorMessage, /restricted/);
});

test('执行器失败分类：没有错误码时给出稳定兜底码', () => {
    const failure = classifyExecutorFailure(new Error('未知故障'));
    assert.equal(failure.errorCode, 'EXECUTOR_ERROR');
    assert.equal(failure.state, 'failed');
});

test('重新上线资格：未显式解冻不得重新上线', () => {
    assert.throws(
        () => assertRestorable({ released: false, currentPublishRevision: 3, nextPublishRevision: 4 }),
        (error: unknown) => error instanceof TakedownClosureError && error.code === 'FREEZE_NOT_RELEASED',
    );
});

test('重新上线资格：解冻后仍必须使用更高发布版本', () => {
    assert.throws(
        () => assertRestorable({ released: true, currentPublishRevision: 4, nextPublishRevision: 4 }),
        (error: unknown) => error instanceof TakedownClosureError && error.code === 'RESTORATION_REQUIRES_HIGHER_REVISION',
    );
    assert.throws(
        () => assertRestorable({ released: true, currentPublishRevision: 4, nextPublishRevision: 3 }),
        (error: unknown) => error instanceof TakedownClosureError && error.code === 'RESTORATION_REQUIRES_HIGHER_REVISION',
    );
    assert.doesNotThrow(() => assertRestorable({ released: true, currentPublishRevision: 4, nextPublishRevision: 5 }));
});

test('脱敏：联系方式、凭据与完整分享链接不进入读模型', () => {
    const redacted = redactRestricted({
        contact_ciphertext: 'cipher',
        email: 'someone@example.com',
        evidence: { note: '摘要', extraction_code: 'abcd', share_url: 'https://pan.quark.cn/s/abcdef' },
        list: [{ shareLink: 'https://pan.baidu.com/s/xyz123' }],
    }) as Record<string, unknown>;

    assert.equal(redacted.contact_ciphertext, '[restricted]');
    assert.equal(redacted.email, '[restricted]');
    const evidence = redacted.evidence as Record<string, unknown>;
    assert.equal(evidence.note, '摘要');
    assert.equal(evidence.extraction_code, '[restricted]');
    assert.equal(evidence.share_url, '[restricted]');
    const list = redacted.list as Array<Record<string, unknown>>;
    assert.equal(list[0].shareLink, '[restricted]');
});

test('脱敏：受限链接形态即使没有受限键名也会被替换', () => {
    assert.equal(redactRestricted('见 https://pan.baidu.com/s/1abcdef'), '[restricted-share-link]');
    assert.equal(redactText('见 https://pan.baidu.com/s/1abcdef'), '[restricted-share-link]');
    assert.equal(redactText('普通说明'), '普通说明');
});

test('脱敏：长文本被截断，避免把大段原文写进日志与错误消息', () => {
    const long = 'x'.repeat(600);
    const text = redactText(long, 100);
    assert.ok(text.length <= 101);
});
