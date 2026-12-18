import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
    AI_CODE_PLACEHOLDER,
    AI_LINK_PLACEHOLDER,
    AI_TRUNCATION_MARKER,
    buildAiInput,
    findForbiddenContent,
    normalizeAiText,
    redactAiCodes,
    redactAiContacts,
    redactAiLinks,
    selectSafeRuleHints,
} from './aiRedactionService.js';

/**
 * M5 脱敏输入单元测试（总方案 §13.4、§13.8）。
 *
 * 核心断言：URL、提取码、@用户名与联系方式绝不进入模型输入；
 * 脱敏顺序固定；截断保留标题/简介并标记截断点；输入摘要可用于缓存与幂等。
 */

test('M5 脱敏：链接与域名统一替换为占位符', () => {
    const redacted = redactAiLinks([
        '资源 https://pan.quark.cn/s/abcdef 密码 www.example.com/path',
        '备用 www.baidu.com/s/1234 与 test@example.com 还有 pan.quark.cn/s/xyz',
        '跳转 https://t.me/channel/123',
    ].join('\n'));
    assert.ok(!redacted.includes('https://'));
    assert.ok(!redacted.includes('quark.cn'));
    assert.ok(!redacted.includes('example.com'));
    assert.ok(!redacted.includes('@example.com'));
    assert.ok(!redacted.includes('t.me'));
    assert.equal(redacted.split(AI_LINK_PLACEHOLDER).length - 1, 6);
});

test('M5 脱敏：提取码/访问码/密码/解压码统一替换为占位符', () => {
    const redacted = redactAiCodes([
        '提取码: a1b2',
        '访问码：ZZZZ',
        '密码 = hunter2',
        '解压码: 9988',
        'pwd: xy12',
    ].join('\n'));
    assert.ok(!redacted.includes('a1b2'));
    assert.ok(!redacted.includes('ZZZZ'));
    assert.ok(!redacted.includes('hunter2'));
    assert.ok(!redacted.includes('9988'));
    assert.ok(!redacted.includes('xy12'));
    assert.equal(redacted.split(AI_CODE_PLACEHOLDER).length - 1, 5);
});

test('M5 脱敏：@提及、QQ/微信/手机号被移除', () => {
    const redacted = redactAiContacts([
        '作者 @zhangsan 发布',
        'QQ群：123456789',
        '微信：wx_test_001',
        '电话 13800138000',
        '座机 010-88886666',
    ].join('\n'));
    assert.ok(!redacted.includes('@zhangsan'));
    assert.ok(!redacted.includes('123456789'));
    assert.ok(!redacted.includes('wx_test_001'));
    assert.ok(!redacted.includes('13800138000'));
    assert.ok(!redacted.includes('010-88886666'));
});

test('M5 脱敏：推广整行被丢弃，其余正文保留', () => {
    const input = buildAiInput({
        title: '示例剧集',
        summary: '简介内容',
        body: [
            '第一行正文',
            '扫码进群领取资源，QQ群：123456789',
            '第二行正文',
        ].join('\n'),
    });
    assert.ok(input.lines.some(line => line.includes('第一行正文')));
    assert.ok(input.lines.some(line => line.includes('第二行正文')));
    assert.ok(!input.lines.some(line => line.includes('扫码进群')));
    assert.ok(!input.text.includes('123456789'));
});

test('M5 脱敏：标题/简介优先保留，超长按行截断并标记截断点', () => {
    const body = Array.from({ length: 200 }, (_, index) => `正文第 ${index} 行内容，用于撑满长度限制`).join('\n');
    const input = buildAiInput({
        title: '保留标题',
        summary: '保留简介',
        body,
    }, { maxInputChars: 300 });
    assert.equal(input.truncated, true);
    assert.equal(input.lines[0], '标题: 保留标题');
    assert.equal(input.lines[1], '简介: 保留简介');
    assert.ok(input.text.includes(AI_TRUNCATION_MARKER));
    assert.ok(input.text.includes('L1: 标题: 保留标题'));
    assert.ok(input.includedLines < input.totalLines);
    assert.ok(input.text.length <= 300 + AI_TRUNCATION_MARKER.length + 16);
});

test('M5 脱敏：输入摘要是规范化文本的 sha256，且随内容变化', () => {
    const first = buildAiInput({ title: '标题', body: '正文' });
    const second = buildAiInput({ title: '标题', body: '正文' });
    const third = buildAiInput({ title: '标题', body: '正文变了' });
    assert.equal(first.inputHash, second.inputHash);
    assert.notEqual(first.inputHash, third.inputHash);
    assert.equal(first.inputHash, createHash('sha256').update(normalizeAiText(first.text), 'utf8').digest('hex'));
});

test('M5 脱敏：normalized_data 只保留安全规则提示', () => {
    const hints = selectSafeRuleHints({
        resourceType: '影视',
        category: '电影',
        tags: ['短剧', '国语'],
        releaseYear: 2024,
        panType: '夸克',
        shareId: 'share-secret',
        fileId: 'file-secret',
        cookie: 'session=abc',
        token: 'halo-token',
        storagePath: '/data/files/secret.bin',
        accountInfo: 'user@example.com',
    });
    assert.equal(hints.resourceType, '影视');
    assert.equal(hints.category, '电影');
    assert.deepEqual(hints.tags, ['短剧', '国语']);
    assert.equal(hints.releaseYear, 2024);
    assert.equal(hints.panType, '夸克');
    assert.ok(!('shareId' in hints));
    assert.ok(!('fileId' in hints));
    assert.ok(!('cookie' in hints));
    assert.ok(!('token' in hints));
    assert.ok(!('storagePath' in hints));
    assert.ok(!('accountInfo' in hints));
});

test('M5 脱敏：模型输出禁止内容检测覆盖 URL/提取码/@用户名/联系方式', () => {
    assert.deepEqual(findForbiddenContent('看看 https://pan.quark.cn/s/aaa'), ['url']);
    assert.deepEqual(findForbiddenContent('提取码: abcd'), ['extract_code']);
    assert.deepEqual(findForbiddenContent('作者 @someone'), ['at_username']);
    assert.ok(findForbiddenContent('QQ群：123456789').includes('contact'));
    assert.ok(findForbiddenContent('身份证号 110101199001011234').includes('personal_identity'));
    assert.deepEqual(findForbiddenContent('普通剧集标题'), []);
});

test('M5 脱敏：完整输入里不残留任何敏感串', () => {
    const input = buildAiInput({
        title: '短剧合集 https://pan.quark.cn/s/aaa 提取码: abcd',
        summary: '作者 @someone QQ群：123456789',
        body: '正文内容 手机 13800138000 微信 wx_test_001',
        ruleHints: { resourceType: '影视', shareId: 'nope' },
    });
    for (const forbidden of ['pan.quark.cn', 'abcd', '@someone', '123456789', '13800138000', 'wx_test_001', 'nope']) {
        assert.ok(!input.text.includes(forbidden), `模型输入不得包含 ${forbidden}`);
    }
    assert.deepEqual(findForbiddenContent(input.text), []);
});
