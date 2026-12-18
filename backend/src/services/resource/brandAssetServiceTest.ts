import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
    BrandAssetError,
    buildParenEncodedFileName,
    inspectDisclaimerContent,
    normalizeBrandAssetInput,
    parseParenEncodedFileName,
    planDisclaimerInsertion,
    renderDisclaimerTemplate,
    validateDisclaimerTemplatePlaceholders,
} from './brandAssetService.js';

/**
 * M4 品牌资产库纯函数单元测试：免责声明红线与植入落点规划。
 */

const CONTEXT = {
    siteName: '示例站点',
    contactChannel: 'contact@example.com',
    sourceKinds: ['telegram'],
    templateVersion: 3,
    generatedAt: '2026-12-18T00:00:00.000Z',
};

test('免责声明渲染：受控占位符替换并产出稳定指纹', () => {
    const rendered = renderDisclaimerTemplate(
        '站点 {site_name}；来源 {source_kinds}；渠道 {contact_channel}；版本 {template_version}；生成 {generated_at}。',
        CONTEXT,
    );
    assert.equal(rendered.content,
        '站点 示例站点；来源 telegram；渠道 contact@example.com；版本 3；生成 2026-12-18T00:00:00.000Z。');
    assert.equal(rendered.generatedAt, CONTEXT.generatedAt);
    assert.equal(rendered.sizeBytes, Buffer.byteLength(rendered.content, 'utf8'));
    assert.equal(rendered.sha256, createHash('sha256').update(Buffer.from(rendered.content, 'utf8')).digest('hex'));
    assert.deepEqual(rendered.placeholders, ['contact_channel', 'generated_at', 'site_name', 'source_kinds', 'template_version']);
    // 同一模板与上下文必须产出同一结果。
    assert.equal(renderDisclaimerTemplate(
        '站点 {site_name}；来源 {source_kinds}；渠道 {contact_channel}；版本 {template_version}；生成 {generated_at}。',
        CONTEXT,
    ).sha256, rendered.sha256);
});

test('免责声明红线：占位符、授权断言与注入形态一律明确失败', () => {
    const cases: Array<{ template: string; code: string }> = [
        { template: '{unknown}', code: 'DISCLAIMER_PLACEHOLDER_NOT_ALLOWED' },
        { template: '{site_name', code: 'DISCLAIMER_PLACEHOLDER_MALFORMED' },
        { template: '本站内容已获授权分发。', code: 'DISCLAIMER_CLAIMS_AUTHORIZATION' },
        { template: '本站内容为官方授权版本。', code: 'DISCLAIMER_CLAIMS_AUTHORIZATION' },
        { template: '<script>x</script>', code: 'DISCLAIMER_INJECTION_PATTERN' },
        { template: 'javascript:alert(1)', code: 'DISCLAIMER_INJECTION_PATTERN' },
        { template: '`whoami`', code: 'DISCLAIMER_INJECTION_PATTERN' },
        { template: '{{site_name}}', code: 'DISCLAIMER_PLACEHOLDER_MALFORMED' },
    ];
    for (const item of cases) {
        assert.throws(() => renderDisclaimerTemplate(item.template, CONTEXT),
            (error: unknown) => error instanceof BrandAssetError && error.code === item.code,
        `模板 ${item.template} 必须以 ${item.code} 失败`);
    }
    // 联系渠道不得携带提取码或口令。
    assert.throws(() => renderDisclaimerTemplate('渠道 {contact_channel}', { ...CONTEXT, contactChannel: '提取码 abcd' }),
        (error: unknown) => error instanceof BrandAssetError && error.code === 'DISCLAIMER_CONTACT_CHANNEL_NOT_PUBLIC');
    // 空模板与超长模板。
    assert.throws(() => renderDisclaimerTemplate('   ', CONTEXT),
        (error: unknown) => error instanceof BrandAssetError && error.code === 'DISCLAIMER_TEMPLATE_REQUIRED');
    assert.throws(() => renderDisclaimerTemplate('x'.repeat(20001), CONTEXT),
        (error: unknown) => error instanceof BrandAssetError && error.code === 'DISCLAIMER_TEMPLATE_TOO_LONG');
});

test('模板占位符校验可独立于渲染上下文执行', () => {
    assert.deepEqual(validateDisclaimerTemplatePlaceholders('{site_name} 与 {contact_channel}'),
        ['contact_channel', 'site_name']);
    assert.throws(() => validateDisclaimerTemplatePlaceholders('{oops}'),
        (error: unknown) => error instanceof BrandAssetError && error.code === 'DISCLAIMER_PLACEHOLDER_NOT_ALLOWED');
});

test('声明文件内容检查：敏感凭据必须被识别', () => {
    assert.equal(inspectDisclaimerContent('正常声明正文').readable, true);
    assert.equal(inspectDisclaimerContent('提取码: abcd1234').reason, 'DISCLAIMER_CONTAINS_CREDENTIAL');
    assert.equal(inspectDisclaimerContent('内容已获授权').reason, 'DISCLAIMER_CLAIMS_AUTHORIZATION');
    assert.equal(inspectDisclaimerContent('   ').reason, 'DISCLAIMER_CONTENT_EMPTY');
});

test('括号编码文件名解析与构造', () => {
    assert.deepEqual(parseParenEncodedFileName('声明 (2).txt'), { base: '声明', extension: '.txt', index: 2 });
    assert.deepEqual(parseParenEncodedFileName('声明.txt'), { base: '声明', extension: '.txt', index: null });
    assert.deepEqual(parseParenEncodedFileName('声明 (1).txt'), { base: '声明 (1)', extension: '.txt', index: null });
    assert.equal(buildParenEncodedFileName('声明', '.txt', 2), '声明 (2).txt');
    assert.equal(buildParenEncodedFileName('声明', '.txt', null), '声明.txt');
});

test('免责声明落点规划：每个目标目录一个文件，冲突时括号编码改名', () => {
    const decisions = planDisclaimerInsertion({
        files: [{ relativePath: 'movie.mkv' }, { relativePath: 'sub/other.mkv' }],
        targetDirectory: '', maxDepth: 1,
    });
    assert.deepEqual(decisions.map(item => item.relativePath), ['免责声明.txt', 'sub/免责声明.txt']);
    assert.equal(decisions[0].renamed, false);

    // 目标路径已被占用时改名为括号编码。
    const renamed = planDisclaimerInsertion({
        files: [{ relativePath: 'movie.mkv' }, { relativePath: '免责声明.txt' }],
        targetDirectory: '', maxDepth: 0,
    });
    assert.deepEqual(renamed.map(item => [item.relativePath, item.renamed, item.index]), [['免责声明 (2).txt', true, 2]]);
    assert.equal(renamed[0].conflictPath, '免责声明.txt');
});

test('品牌资产草稿归一化：角色与素材形态必须一致', () => {
    const text = normalizeBrandAssetInput({ assetKey: 'site.disclaimer', role: 'DISCLAIMER', contentTemplate: 'x' });
    assert.equal(text.assetKey, 'site.disclaimer');
    assert.equal(text.language, 'zh-CN');
    assert.equal(text.enabled, false);
    assert.deepEqual(text.scope, {});

    assert.throws(() => normalizeBrandAssetInput({ assetKey: 'site.disclaimer', role: 'DISCLAIMER' }),
        (error: unknown) => error instanceof BrandAssetError && error.code === 'BRAND_ASSET_TEMPLATE_REQUIRED');
    assert.throws(() => normalizeBrandAssetInput({
        assetKey: 'site.disclaimer', role: 'DISCLAIMER', contentTemplate: 'x', fileId: '11111111-1111-4111-8111-111111111111',
    }), (error: unknown) => error instanceof BrandAssetError && error.code === 'BRAND_ASSET_FILE_NOT_ALLOWED');
    assert.throws(() => normalizeBrandAssetInput({ assetKey: 'site.logo', role: 'LOGO' }),
        (error: unknown) => error instanceof BrandAssetError && error.code === 'BRAND_ASSET_FILE_REQUIRED');
    assert.throws(() => normalizeBrandAssetInput({ assetKey: 'Bad Key', role: 'LOGO', fileId: '11111111-1111-4111-8111-111111111111' }),
        (error: unknown) => error instanceof BrandAssetError && error.code === 'BRAND_ASSET_KEY_INVALID');
    assert.throws(() => normalizeBrandAssetInput({ assetKey: 'ok.key', role: 'UNKNOWN' }),
        (error: unknown) => error instanceof BrandAssetError && error.code === 'BRAND_ASSET_ROLE_INVALID');
    assert.throws(() => normalizeBrandAssetInput({ assetKey: 'ok.key', role: 'LOGO', fileId: '11111111-1111-4111-8111-111111111111', scope: { unknown: [] } }),
        (error: unknown) => error instanceof BrandAssetError && error.code === 'BRAND_ASSET_SCOPE_INVALID');
});
