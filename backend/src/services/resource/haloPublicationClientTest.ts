import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import {
    buildPublishPayload,
    computePayloadDigest,
} from './haloPublicationBindingService.js';
import {
    assertNoCredentials,
    buildCommandRequestBody,
    classifyPublicationStatus,
    computeRestoreCredential,
    createHaloPublicationClient,
    evaluateCapabilities,
    HaloPublicationClientError,
    mapRemoteStepStatus,
    parseCapabilities,
    type HaloPublicationCapabilities,
} from './haloPublicationClient.js';

/**
 * M2 Halo 发布绑定协议客户端的离线单元测试。
 *
 * 只覆盖不依赖数据库与网络的纯逻辑：错误分类、能力判定、请求体构造与步骤映射；
 * 网络路径用假 fetch 覆盖，不连真实 Halo。
 */

const BINDING_ID = '40000000-0000-4000-8000-000000000001';
const MASTER_ID = '40000000-0000-4000-8000-000000000002';
const TOKEN = 'local-fixture-token';

function samplePayload() {
    return buildPublishPayload({
        siteKey: 'default',
        bindingId: BINDING_ID,
        externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '12',
        operation: 'HIDE_SOURCE',
        expectedRemoteVersion: 'rv-31',
        manualLockVersion: '4',
        removeSourceKeys: ['entry-a'],
        sources: [{ sourceKey: 'entry-b', shareRevision: '3', shareRef: 'verified-share-b-v3' }],
    });
}

const CAPABILITIES: HaloPublicationCapabilities = {
    protocolVersion: 1,
    siteKey: 'default',
    operations: ['PUBLISH', 'UPDATE', 'HIDE_SOURCE', 'DISABLE_DOWNLOAD', 'UNPUBLISH', 'RESTORE'],
    supportsConditionalUpdate: true,
    supportsManualUnpublishedProtection: true,
    supportsDownloadDisable: true,
    supportsReadback: true,
    supportsSourceRemoval: true,
};

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json;charset=utf-8' },
    });
}

/* -------------------------------------------------------------------------- */
/* 请求体构造                                                                  */
/* -------------------------------------------------------------------------- */

test('命令体复现发布契约 §3 联调样例：字段名、顺序无关的形状与摘要一致', () => {
    const payload = samplePayload();
    const digest = computePayloadDigest(payload);
    const body = buildCommandRequestBody(payload, { payloadDigest: digest });

    assert.deepEqual(body, {
        protocolVersion: 1,
        siteKey: 'default',
        bindingId: BINDING_ID,
        externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '12',
        operation: 'HIDE_SOURCE',
        expectedRemoteVersion: 'rv-31',
        manualLockVersion: '4',
        removeSourceKeys: ['entry-a'],
        sources: [{ sourceKey: 'entry-b', shareRevision: '3', shareRef: 'verified-share-b-v3' }],
        payloadDigest: 'sha256:e3afd92d6dd2fd1fa1279b6209990fe1ed6bac653dbcbb36c1fd5e4b314a50bf',
    });
    assert.equal(digest, body.payloadDigest);
});

test('命令体缺失与空数组可区分，且入口按 sourceKey 升序排列', () => {
    const withoutSources = buildPublishPayload({
        siteKey: 'default', bindingId: BINDING_ID, externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '1', operation: 'UPDATE', manualLockVersion: '0',
    });
    const missing = buildCommandRequestBody(withoutSources);
    assert.equal('sources' in missing, false);
    assert.equal('removeSourceKeys' in missing, false);

    const empty = buildPublishPayload({
        siteKey: 'default', bindingId: BINDING_ID, externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '1', operation: 'DISABLE_DOWNLOAD', manualLockVersion: '0', sources: [],
    });
    const withEmpty = buildCommandRequestBody(empty);
    assert.deepEqual(withEmpty.sources, []);
});

test('命令体拒绝凭据类字段：分享链接、提取码与令牌都不得进入摘要输入', () => {
    assert.throws(() => assertNoCredentials({ shareUrl: 'https://pan.quark.cn/s/abc' }), { code: 'CREDENTIAL_NOT_ALLOWED' });
    assert.throws(() => assertNoCredentials({ extractionCode: 'a123' }), { code: 'CREDENTIAL_NOT_ALLOWED' });
    assert.throws(() => assertNoCredentials({ token: 'secret' }), { code: 'CREDENTIAL_NOT_ALLOWED' });
    assert.doesNotThrow(() => assertNoCredentials({ shareRef: 'verified-share-b-v3', shareRevision: '3' }));

    const payload = samplePayload();
    const withCredential = {
        ...payload,
        fields: { title: '标题', shareUrl: 'https://pan.quark.cn/s/secret' },
    };
    assert.throws(() => buildCommandRequestBody(withCredential), { code: 'CREDENTIAL_NOT_ALLOWED' });
});

test('命令体拒绝非法载荷：绑定 ID、操作与摘要都必须合法', () => {
    assert.throws(() => buildCommandRequestBody(null), { code: 'INVALID_PAYLOAD' });
    assert.throws(() => buildCommandRequestBody({ ...samplePayload(), operation: 'NOPE' }), { code: 'INVALID_PAYLOAD' });
    assert.throws(() => buildCommandRequestBody({ ...samplePayload(), bindingId: 'not-a-uuid' }), { code: 'INVALID_PAYLOAD' });
    // 记录的摘要与要下发的命令体不一致时不得下发。
    assert.throws(() => buildCommandRequestBody(samplePayload(), { payloadDigest: 'sha256:short' }),
        { code: 'PAYLOAD_DIGEST_MISMATCH' });
});

/* -------------------------------------------------------------------------- */
/* 能力判定                                                                    */
/* -------------------------------------------------------------------------- */

test('能力缺失时停止自动写入：人工下架保护、条件更新与回读都是必需能力', () => {
    assert.deepEqual(evaluateCapabilities(CAPABILITIES, 'PUBLISH'), { allowed: true, reasonCodes: [] });

    const noManual = evaluateCapabilities({ ...CAPABILITIES, supportsManualUnpublishedProtection: false }, 'PUBLISH');
    assert.equal(noManual.allowed, false);
    assert.ok(noManual.reasonCodes.includes('MANUAL_UNPUBLISHED_PROTECTION_UNSUPPORTED'));

    const noConditional = evaluateCapabilities({ ...CAPABILITIES, supportsConditionalUpdate: false }, 'PUBLISH');
    assert.equal(noConditional.allowed, false);
    assert.ok(noConditional.reasonCodes.includes('CONDITIONAL_UPDATE_UNSUPPORTED'));

    const noReadback = evaluateCapabilities({ ...CAPABILITIES, supportsReadback: false }, 'PUBLISH');
    assert.equal(noReadback.allowed, false);
    assert.ok(noReadback.reasonCodes.includes('READBACK_UNSUPPORTED'));

    assert.deepEqual(evaluateCapabilities(null, 'PUBLISH'), {
        allowed: false, reasonCodes: ['CAPABILITIES_UNAVAILABLE'],
    });
});

test('能力判定按操作追加要求：隐藏来源需要来源移除，关闭下载需要下载禁用', () => {
    const noRemoval = evaluateCapabilities({ ...CAPABILITIES, supportsSourceRemoval: false }, 'HIDE_SOURCE');
    assert.ok(noRemoval.reasonCodes.includes('SOURCE_REMOVAL_UNSUPPORTED'));
    assert.equal(evaluateCapabilities({ ...CAPABILITIES, supportsSourceRemoval: false }, 'PUBLISH').allowed, true);

    const noDisable = evaluateCapabilities({ ...CAPABILITIES, supportsDownloadDisable: false }, 'DISABLE_DOWNLOAD');
    assert.ok(noDisable.reasonCodes.includes('DOWNLOAD_DISABLE_UNSUPPORTED'));
    assert.ok(evaluateCapabilities({ ...CAPABILITIES, supportsDownloadDisable: false }, 'UNPUBLISH')
        .reasonCodes.includes('DOWNLOAD_DISABLE_UNSUPPORTED'));

    const unsupported = evaluateCapabilities({ ...CAPABILITIES, operations: ['UPDATE'] }, 'PUBLISH');
    assert.ok(unsupported.reasonCodes.includes('OPERATION_UNSUPPORTED'));
});

test('能力响应解析：缺失的能力一律按不支持处理', () => {
    const parsed = parseCapabilities({
        protocolVersion: 1,
        siteKey: 'default',
        operations: ['PUBLISH', 'BOGUS'],
    });
    assert.deepEqual(parsed.operations, ['PUBLISH']);
    assert.equal(parsed.supportsConditionalUpdate, false);
    assert.equal(parsed.supportsManualUnpublishedProtection, false);
    assert.equal(parsed.supportsReadback, false);
    assert.throws(() => parseCapabilities({ protocolVersion: 0 }), { code: 'INVALID_RESPONSE', kind: 'unknown' });
    assert.throws(() => parseCapabilities('nope'), { code: 'INVALID_RESPONSE', kind: 'unknown' });
});

test('能力响应解析：人工下架保护能力兼容插件侧拼写，两种拼写都不得被漏读', () => {
    // 插件侧 PublicationProtocol.CapabilitiesResponse 的字段名是 supportsManualUnpublishProtection，
    // 本仓库用 supportsManualUnpublishedProtection；漏读任一拼写都会把具备该能力的站点
    // 永久挡在自动写入之外（能力闸门给出 MANUAL_UNPUBLISHED_PROTECTION_UNSUPPORTED）。
    const pluginSpelling = parseCapabilities({
        protocolVersion: 1,
        siteKey: 'default',
        operations: ['PUBLISH'],
        supportsConditionalUpdate: true,
        supportsManualUnpublishProtection: true,
        supportsDownloadDisable: true,
        supportsReadback: true,
        supportsSourceRemoval: true,
    });
    assert.equal(pluginSpelling.supportsManualUnpublishedProtection, true);
    assert.equal(evaluateCapabilities(pluginSpelling, 'PUBLISH').allowed, true);

    const vaultSpelling = parseCapabilities({
        protocolVersion: 1,
        siteKey: 'default',
        operations: ['PUBLISH'],
        supportsManualUnpublishedProtection: true,
    });
    assert.equal(vaultSpelling.supportsManualUnpublishedProtection, true);

    // 两种拼写都缺失时仍然按不支持处理：缺证据不能当好证据。
    const missing = parseCapabilities({ protocolVersion: 1, siteKey: 'default', operations: ['PUBLISH'] });
    assert.equal(missing.supportsManualUnpublishedProtection, false);
});

/* -------------------------------------------------------------------------- */
/* 错误分类                                                                    */
/* -------------------------------------------------------------------------- */

test('状态分类区分明确未受理、未知、冲突与临时失败', () => {
    assert.deepEqual(classifyPublicationStatus(409, 'command'), { kind: 'conflict', retryable: false });
    assert.deepEqual(classifyPublicationStatus(400, 'command'), { kind: 'rejected', retryable: false });
    assert.deepEqual(classifyPublicationStatus(403, 'command'), { kind: 'rejected', retryable: false });
    assert.deepEqual(classifyPublicationStatus(302, 'command'), { kind: 'rejected', retryable: false });
    assert.deepEqual(classifyPublicationStatus(429, 'command'), { kind: 'temporary', retryable: true });
    assert.deepEqual(classifyPublicationStatus(500, 'command'), { kind: 'unknown', retryable: false });
    assert.deepEqual(classifyPublicationStatus(503, 'command'), { kind: 'unknown', retryable: false });
    assert.deepEqual(classifyPublicationStatus(408, 'command'), { kind: 'unknown', retryable: false });
    // 只读检查的 5xx 可以安全重试
    assert.deepEqual(classifyPublicationStatus(503, 'read'), { kind: 'temporary', retryable: true });
    assert.deepEqual(classifyPublicationStatus(404, 'read'), { kind: 'rejected', retryable: false });
});

test('远端步骤状态映射到本地尝试状态', () => {
    assert.equal(mapRemoteStepStatus('done'), 'succeeded');
    assert.equal(mapRemoteStepStatus('failed'), 'failed');
    assert.equal(mapRemoteStepStatus('skipped'), 'succeeded');
    assert.equal(mapRemoteStepStatus('running'), 'started');
    assert.equal(mapRemoteStepStatus('pending'), 'started');
    assert.equal(mapRemoteStepStatus('bogus'), null);
});

/* -------------------------------------------------------------------------- */
/* 网络路径（假 fetch）                                                        */
/* -------------------------------------------------------------------------- */

test('客户端强制 HTTPS，仅回环主机在显式放行时允许 HTTP', () => {
    assert.throws(() => createHaloPublicationClient({ origin: 'http://halo.example.invalid', readToken: () => TOKEN }),
        { code: 'INVALID_CONFIGURATION' });
    assert.throws(() => createHaloPublicationClient({ origin: 'https://halo.example.invalid/path', readToken: () => TOKEN }),
        { code: 'INVALID_CONFIGURATION' });
    assert.throws(() => createHaloPublicationClient({ origin: 'not-a-url', readToken: () => TOKEN }),
        { code: 'INVALID_CONFIGURATION' });
    assert.throws(() => createHaloPublicationClient({ origin: 'http://127.0.0.1', readToken: () => TOKEN }),
        { code: 'INVALID_CONFIGURATION' });
    assert.doesNotThrow(() => createHaloPublicationClient({
        origin: 'http://127.0.0.1:8090', allowLoopbackHttp: true, readToken: () => TOKEN,
    }));
    assert.throws(() => createHaloPublicationClient({ origin: 'https://halo.example.invalid', readToken: () => TOKEN, timeoutMs: 0 }),
        { code: 'INVALID_CONFIGURATION' });
});

test('提交命令使用冻结的幂等键、请求号与凭据头，并解析命令回执', async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const client = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        fetchImpl: (async (url: string | URL, init: RequestInit) => {
            calls.push({
                url: String(url),
                headers: init.headers as Record<string, string>,
                body: String(init.body),
            });
            return jsonResponse({
                bindingId: BINDING_ID,
                operation: 'HIDE_SOURCE',
                publishRevision: '12',
                payloadDigest: computePayloadDigest(samplePayload()),
                receiptId: 'receipt-1',
                status: 'applied',
                steps: [{ step: 'HIDE_SOURCE', status: 'done', receiptRef: 'ref-1', lastAttemptAt: '2026-12-16T00:00:00Z' }],
                errorCode: null,
                highestAcceptedRevision: '12',
                appliedRevision: '12',
                appliedDigest: computePayloadDigest(samplePayload()),
                remoteVersion: 'rv-32',
                manualLockVersion: '4',
                manualUnpublished: false,
                lockedFields: [],
                articleName: '文章',
                resourceName: '资源',
                slug: 'slug-1',
                canonicalUrl: 'https://halo.example.invalid/s/slug-1',
                visible: 'PUBLIC',
                downloadEnabled: true,
                sourceDigest: 'sha256:abc',
            });
        }) as unknown as typeof fetch,
    });

    const payload = samplePayload();
    const response = await client.submitCommand({ payload, payloadDigest: computePayloadDigest(payload) });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `https://halo.example.invalid/apis/api.resource.halo.run/v1alpha1/publication-bindings/${BINDING_ID}/commands`);
    assert.equal(calls[0].headers['Idempotency-Key'], `halo:default:${BINDING_ID}:12:HIDE_SOURCE`);
    assert.equal(calls[0].headers['X-Resource-Download-Import-Token'], TOKEN);
    assert.match(calls[0].headers['X-Request-Id'], /^[0-9a-f-]{36}$/i);
    assert.equal(calls[0].headers['Content-Type'], 'application/json');
    assert.equal(JSON.parse(calls[0].body).requestId, undefined, '尝试级请求号只走请求头，不进入请求体');

    assert.equal(response.status, 'applied');
    assert.equal(response.httpStatus, 200);
    assert.equal(response.receiptId, 'receipt-1');
    assert.equal(response.steps[0].step, 'HIDE_SOURCE');
    assert.equal(response.steps[0].status, 'done');
    assert.equal(response.remoteVersion, 'rv-32');
    assert.equal(response.downloadEnabled, true);
});

test('站点平台令牌随请求一起下发：Halo 的 /apis 受平台鉴权保护，只带服务凭据会被 302 到登录页', async () => {
    const calls: { headers: Record<string, string> }[] = [];
    const client = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        readPlatformToken: () => 'halo-platform-pat',
        fetchImpl: (async (_url: string | URL, init: RequestInit) => {
            calls.push({ headers: init.headers as Record<string, string> });
            return jsonResponse({
                protocolVersion: 1,
                siteKey: 'default',
                operations: ['PUBLISH'],
                supportsConditionalUpdate: true,
                supportsManualUnpublishProtection: true,
                supportsDownloadDisable: true,
                supportsReadback: true,
                supportsSourceRemoval: true,
            });
        }) as unknown as typeof fetch,
    });

    const capabilities = await client.getCapabilities();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers['X-Resource-Download-Import-Token'], TOKEN);
    assert.equal(calls[0].headers.Authorization, 'Bearer halo-platform-pat');
    assert.equal(capabilities.supportsManualUnpublishedProtection, true);
});

test('未配置平台令牌时不发送 Authorization 头，且登录重定向被识别为鉴权缺失而不是普通拒绝', async () => {
    const calls: { headers: Record<string, string> }[] = [];
    const client = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        fetchImpl: (async (_url: string | URL, init: RequestInit) => {
            calls.push({ headers: init.headers as Record<string, string> });
            return new Response('', { status: 302, headers: { Location: '/login?authentication_required' } });
        }) as unknown as typeof fetch,
    });

    await assert.rejects(client.getCapabilities(), (error: unknown) => {
        assert.ok(error instanceof HaloPublicationClientError);
        assert.equal(error.code, 'AUTH_REQUIRED');
        assert.equal(error.statusCode, 302);
        return true;
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.Authorization, undefined);
});

test('409 冲突保留原因并标记为冲突，4xx 明确未受理不得重发', async () => {
    const conflict = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        fetchImpl: (async () => jsonResponse({
            errorCode: 'REVISION_DIGEST_CONFLICT',
            message: 'https://pan.quark.cn/s/secret 摘要不一致',
        }, 409)) as unknown as typeof fetch,
    });
    await assert.rejects(conflict.submitCommand({ payload: samplePayload() }), (error: unknown) => {
        assert.ok(error instanceof HaloPublicationClientError);
        assert.equal(error.kind, 'conflict');
        assert.equal(error.code, 'REVISION_DIGEST_CONFLICT');
        assert.equal(error.statusCode, 409);
        assert.equal(error.retryable, false);
        assert.equal(error.message.includes('pan.quark.cn'), false, '远端消息不得进入错误消息');
        return true;
    });

    const rejected = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        fetchImpl: (async () => jsonResponse({ errorCode: 'MANUAL_UNPUBLISHED' }, 400)) as unknown as typeof fetch,
    });
    await assert.rejects(rejected.submitCommand({ payload: samplePayload() }), { kind: 'rejected', code: 'MANUAL_UNPUBLISHED' });
});

test('写入后 5xx 与超时都记为未知，读取 5xx 才是临时失败', async () => {
    const writeFailure = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        fetchImpl: (async () => jsonResponse({ errorCode: 'INTERNAL' }, 500)) as unknown as typeof fetch,
    });
    await assert.rejects(writeFailure.submitCommand({ payload: samplePayload() }), {
        kind: 'unknown', retryable: false, statusCode: 500,
    });

    const readFailure = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        fetchImpl: (async () => jsonResponse({ errorCode: 'INTERNAL' }, 503)) as unknown as typeof fetch,
    });
    await assert.rejects(readFailure.getBinding(BINDING_ID), { kind: 'temporary', retryable: true });

    const timeout = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        timeoutMs: 50,
        fetchImpl: ((_url: string | URL, init: RequestInit) => new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })) as unknown as typeof fetch,
    });
    await assert.rejects(timeout.submitCommand({ payload: samplePayload() }), { kind: 'unknown', code: 'TIMEOUT' });
});

test('拒绝重定向、无效响应与超大响应体', async () => {
    const redirect = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        fetchImpl: (async () => new Response('', { status: 307, headers: { Location: '/elsewhere' } })) as unknown as typeof fetch,
    });
    await assert.rejects(redirect.submitCommand({ payload: samplePayload() }), { kind: 'rejected', code: 'REDIRECT_REFUSED' });

    const invalid = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        fetchImpl: (async () => new Response('not json', {
            status: 200, headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
    });
    await assert.rejects(invalid.submitCommand({ payload: samplePayload() }), { kind: 'unknown', code: 'INVALID_RESPONSE' });

    const oversized = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        maxResponseBytes: 1024,
        fetchImpl: (async () => jsonResponse({ padding: 'x'.repeat(4096) })) as unknown as typeof fetch,
    });
    await assert.rejects(oversized.submitCommand({ payload: samplePayload() }), { kind: 'unknown', code: 'INVALID_RESPONSE' });
});

test('能力查询解析成功，绑定视图与命令视图按冻结字段读取', async () => {
    const client = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        fetchImpl: (async (url: string | URL) => {
            const path = String(url);
            if (path.includes('/publication-capabilities')) {
                return jsonResponse({
                    protocolVersion: 1,
                    siteKey: 'default',
                    operations: ['PUBLISH', 'UPDATE', 'HIDE_SOURCE', 'DISABLE_DOWNLOAD', 'UNPUBLISH', 'RESTORE'],
                    supportsConditionalUpdate: true,
                    supportsManualUnpublishedProtection: true,
                    supportsDownloadDisable: true,
                    supportsReadback: true,
                    supportsSourceRemoval: true,
                });
            }
            if (path.endsWith('/commands/12')) {
                return jsonResponse({
                    bindingId: BINDING_ID, operation: 'HIDE_SOURCE', publishRevision: '12',
                    payloadDigest: 'sha256:e3afd92d6dd2fd1fa1279b6209990fe1ed6bac653dbcbb36c1fd5e4b314a50bf',
                    receiptId: 'receipt-9', status: 'applying', steps: [], errorCode: null,
                    highestAcceptedRevision: '12', appliedRevision: '11',
                    appliedDigest: null, remoteVersion: 'rv-31', manualLockVersion: '4', manualUnpublished: false,
                });
            }
            return jsonResponse({
                bindingId: BINDING_ID, siteKey: 'default', externalKey: `tg-vault:master:${MASTER_ID}`,
                publishRevision: '12', appliedRevision: '11', appliedDigest: null,
                remoteVersion: 'rv-31', manualLockVersion: '4', manualUnpublished: false, lockedFields: ['title'],
                articleName: '文章', resourceName: '资源', slug: 'slug-1',
                canonicalUrl: 'https://halo.example.invalid/s/slug-1', visible: 'PUBLIC', downloadEnabled: true,
                sourceDigest: 'sha256:abc',
                sources: [{ sourceKey: 'entry-b', shareRevision: '3', shareRef: 'verified-share-b-v3' }],
            });
        }) as unknown as typeof fetch,
    });

    const capabilities = await client.getCapabilities({ siteKey: 'default' });
    assert.equal(capabilities.supportsManualUnpublishedProtection, true);
    assert.equal(capabilities.operations.length, 6);

    const view = await client.getBinding(BINDING_ID);
    assert.equal(view.bindingId, BINDING_ID);
    assert.deepEqual(view.sources, [{ sourceKey: 'entry-b', shareRevision: '3', shareRef: 'verified-share-b-v3' }]);
    assert.equal(view.downloadEnabled, true);

    const command = await client.getCommand(BINDING_ID, '12');
    assert.equal(command.status, 'applying');
    assert.equal(command.receiptId, 'receipt-9');
});

test('命令视图 404 表示该版本无收据，凭据不可用时不发起请求', async () => {
    let requests = 0;
    const client = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        fetchImpl: (async () => {
            requests += 1;
            return jsonResponse({ errorCode: 'RECEIPT_NOT_FOUND' }, 404);
        }) as unknown as typeof fetch,
    });
    await assert.rejects(client.getCommand(BINDING_ID, '99'), { kind: 'rejected', code: 'RECEIPT_NOT_FOUND' });
    assert.equal(requests, 1);

    const unavailable = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => { throw new Error('private detail'); },
        fetchImpl: (async () => {
            requests += 1;
            return jsonResponse({}, 200);
        }) as unknown as typeof fetch,
    });
    await assert.rejects(unavailable.getBinding(BINDING_ID), { code: 'TOKEN_UNAVAILABLE', kind: 'temporary' });
    assert.equal(requests, 1, '凭据不可用时不得发起请求');
});

/* 显式恢复凭据                                                                */
/* -------------------------------------------------------------------------- */

test('显式恢复凭据绑定站点、绑定、锁代次与版本，口径与 Halo 插件侧一致', () => {
    // 独立按冻结口径计算期望值：`HMAC-SHA256(凭据, site\nbinding\nlock\nRESTORE\nrevision)`。
    const expected = createHmac('sha256', TOKEN)
        .update(`default\n${BINDING_ID}\n4\nRESTORE\n12`, 'utf8')
        .digest('hex');
    assert.equal(computeRestoreCredential({
        serviceCredential: TOKEN,
        siteKey: 'default',
        bindingId: BINDING_ID,
        manualLockVersion: '4',
        publishRevision: '12',
    }), expected);

    // 版本与锁代次按整数比较：前导零不改变凭据。
    assert.equal(computeRestoreCredential({
        serviceCredential: TOKEN,
        siteKey: 'default',
        bindingId: BINDING_ID,
        manualLockVersion: '004',
        publishRevision: '012',
    }), expected);

    // 换一个锁代次就是另一个凭据：凭据一次性失效靠的就是这一点。
    assert.notEqual(computeRestoreCredential({
        serviceCredential: TOKEN,
        siteKey: 'default',
        bindingId: BINDING_ID,
        manualLockVersion: '5',
        publishRevision: '12',
    }), expected);
});

test('提交 RESTORE 时自动携带恢复凭据，其他操作不携带', async () => {
    const bodies: Record<string, unknown>[] = [];
    const client = createHaloPublicationClient({
        origin: 'https://halo.example.invalid',
        readToken: () => TOKEN,
        fetchImpl: (async (_url: unknown, init: RequestInit) => {
            bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
            return jsonResponse({
                bindingId: BINDING_ID, operation: 'RESTORE', publishRevision: '12',
                payloadDigest: `sha256:${'a'.repeat(64)}`, receiptId: 'receipt-1', status: 'accepted',
            });
        }) as unknown as typeof fetch,
    });
    await client.submitCommand({
        payload: {
            ...samplePayload(),
            operation: 'RESTORE',
            publishRevision: '12',
            manualLockVersion: '4',
        },
    });
    assert.equal(bodies.length, 1);
    const restoreBody = bodies[0];
    assert.equal(restoreBody.operation, 'RESTORE');
    assert.equal(typeof restoreBody.restoreCredential, 'string');
    assert.equal(restoreBody.restoreCredential, computeRestoreCredential({
        serviceCredential: TOKEN,
        siteKey: 'default',
        bindingId: BINDING_ID,
        manualLockVersion: '4',
        publishRevision: '12',
    }));

    await client.submitCommand({ payload: samplePayload() });
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1].restoreCredential, undefined, '非恢复操作不得携带恢复凭据');
});