import assert from 'node:assert/strict';
import test from 'node:test';
import {
    AI_ALLOWED_HOSTS,
    AiHostPolicyError,
    assertAllowedAiBaseUrl,
    isAllowedAiHost,
    normalizeAiHostname,
} from './aiHostPolicy.js';

/**
 * M5 Ollama 主机白名单单元测试（总方案 §13.2、§13.8）。
 *
 * 核心断言：**HTTP 与 HTTPS 适用同一份白名单**；使用 https 不得成为放行任意公网域名的后门；
 * 禁止 URL 内嵌凭据、query、hash 与非根路径。
 */

test('M5 主机白名单：内置主机全部允许（HTTP 与 HTTPS 一致）', () => {
    for (const host of AI_ALLOWED_HOSTS) {
        assert.equal(isAllowedAiHost(host), true, `${host} 必须在允许列表内`);
        const url = host.includes(':') && !host.includes('[') ? `http://[${host}]:11434` : `http://${host}:11434`;
        assert.equal(assertAllowedAiBaseUrl(url), url.replace(/\/$/, ''));
        const secure = url.replace('http://', 'https://');
        assert.equal(assertAllowedAiBaseUrl(secure), secure.replace(/\/$/, ''));
    }
});

test('M5 主机白名单：公网域名在 http 与 https 下都被拒绝', () => {
    for (const url of ['http://api.openai.com', 'https://api.openai.com/v1', 'https://example.com', 'http://8.8.8.8']) {
        assert.throws(() => assertAllowedAiBaseUrl(url), (error: unknown) => {
            assert.ok(error instanceof AiHostPolicyError);
            assert.equal(error.code, 'AI_BASE_URL_HOST_NOT_ALLOWED');
            return true;
        }, `${url} 必须被拒绝`);
    }
});

test('M5 主机白名单：内嵌凭据、query、hash 与非根路径都被拒绝', () => {
    const cases: Array<[string, string]> = [
        ['http://user:pass@localhost:11434', 'AI_BASE_URL_CREDENTIALS_NOT_ALLOWED'],
        ['http://localhost:11434?a=1', 'AI_BASE_URL_QUERY_NOT_ALLOWED'],
        ['http://localhost:11434#x', 'AI_BASE_URL_HASH_NOT_ALLOWED'],
        ['http://localhost:11434/api', 'AI_BASE_URL_PATH_NOT_ALLOWED'],
        ['ftp://localhost:11434', 'AI_BASE_URL_PROTOCOL_NOT_ALLOWED'],
        ['not-a-url', 'AI_BASE_URL_INVALID'],
    ];
    for (const [url, code] of cases) {
        assert.throws(() => assertAllowedAiBaseUrl(url), (error: unknown) => {
            assert.ok(error instanceof AiHostPolicyError);
            assert.equal(error.code, code);
            return true;
        }, `${url} 必须以 ${code} 拒绝`);
    }
});

test('M5 主机白名单：额外允许列表可用但同样受 URL 形态约束', () => {
    assert.equal(assertAllowedAiBaseUrl('http://ollama.internal:11434', ['ollama.internal']), 'http://ollama.internal:11434');
    assert.equal(assertAllowedAiBaseUrl('https://ollama.internal:11434', ['ollama.internal']), 'https://ollama.internal:11434');
    assert.throws(() => assertAllowedAiBaseUrl('http://ollama.internal:11434/api', ['ollama.internal']));
    assert.equal(isAllowedAiHost('ollama.internal', ['ollama.internal']), true);
    assert.equal(isAllowedAiHost('evil.internal', ['ollama.internal']), false);
});

test('M5 主机白名单：IPv6 字面量归一化', () => {
    assert.equal(normalizeAiHostname('[::1]'), '::1');
    assert.equal(normalizeAiHostname('LOCALHOST'), 'localhost');
    assert.equal(assertAllowedAiBaseUrl('http://[::1]:11434'), 'http://[::1]:11434');
});
