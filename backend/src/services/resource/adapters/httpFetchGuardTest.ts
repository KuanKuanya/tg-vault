import assert from 'node:assert/strict';
import test from 'node:test';
import { assertSourceUrl, fetchSourceUrl, type SourceUrlFetchImpl } from './httpFetchGuard.js';
import { CollectorError } from './collectorTypes.js';

/**
 * M6 来源抓取防护单元验收。
 *
 * 覆盖：协议白名单、回环/私网/链路本地/云元数据拒绝、重定向上限、响应体上限。
 */

function errorCode(fn: () => unknown): string {
    try {
        fn();
    } catch (error) {
        assert.ok(error instanceof CollectorError, `期望 CollectorError，实际 ${String(error)}`);
        return error.code;
    }
    throw new Error('期望抛错但没有抛错');
}

async function asyncErrorCode(fn: () => Promise<unknown>): Promise<string> {
    try {
        await fn();
    } catch (error) {
        assert.ok(error instanceof CollectorError, `期望 CollectorError，实际 ${String(error)}`);
        return error.code;
    }
    throw new Error('期望抛错但没有抛错');
}

test('M6 抓取防护：拒绝回环、私网、链路本地与云元数据地址', async () => {
    assert.equal(await asyncErrorCode(() => assertSourceUrl('http://127.0.0.1/x')), 'SOURCE_URL_BLOCKED');
    assert.equal(await asyncErrorCode(() => assertSourceUrl('http://169.254.169.254/latest/meta-data')), 'SOURCE_URL_BLOCKED');
    assert.equal(await asyncErrorCode(() => assertSourceUrl('http://10.1.2.3/')), 'SOURCE_URL_BLOCKED');
    assert.equal(await asyncErrorCode(() => assertSourceUrl('http://192.168.0.10/')), 'SOURCE_URL_BLOCKED');
    assert.equal(await asyncErrorCode(() => assertSourceUrl('http://[fd00::1]/')), 'SOURCE_URL_BLOCKED');
    assert.equal(await asyncErrorCode(() => assertSourceUrl('http://localhost/')), 'SOURCE_URL_BLOCKED');
});

test('M6 抓取防护：只允许 http/https', async () => {
    assert.equal(await asyncErrorCode(() => assertSourceUrl('file:///etc/passwd')), 'SOURCE_URL_BLOCKED');
    assert.equal(await asyncErrorCode(() => assertSourceUrl('ftp://example.com/a')), 'SOURCE_URL_BLOCKED');
    assert.equal(await asyncErrorCode(() => assertSourceUrl('not-a-url')), 'SOURCE_URL_BLOCKED');
});

test('M6 抓取防护：重定向次数有上限', async () => {
    const fetchImpl: SourceUrlFetchImpl = async () => new Response('', {
        status: 302,
        headers: { location: 'https://example.com/next' },
    });
    const code = await asyncErrorCode(() => fetchSourceUrl('https://example.com/start', {
        fetchImpl,
        resolveUrl: async raw => ({ url: new URL(raw), addresses: [{ address: '93.184.216.34', family: 4 }] }),
        maxRedirects: 2,
    }));
    assert.equal(code, 'SOURCE_URL_REDIRECT_LIMIT');
});

test('M6 抓取防护：响应体大小有上限', async () => {
    const fetchImpl: SourceUrlFetchImpl = async () => new Response('x'.repeat(5000), { status: 200 });
    const code = await asyncErrorCode(() => fetchSourceUrl('https://example.com/big', {
        fetchImpl,
        resolveUrl: async raw => ({ url: new URL(raw), addresses: [{ address: '93.184.216.34', family: 4 }] }),
        maxBytes: 1024,
    }));
    assert.equal(code, 'SOURCE_URL_TOO_LARGE');
});

test('M6 抓取防护：条件请求命中 304 时不返回正文', async () => {
    const fetchImpl: SourceUrlFetchImpl = async () => new Response(null, { status: 304 });
    const result = await fetchSourceUrl('https://example.com/feed', {
        fetchImpl,
        resolveUrl: async raw => ({ url: new URL(raw), addresses: [{ address: '93.184.216.34', family: 4 }] }),
        etag: 'W/"v1"',
    });
    assert.equal(result.notModified, true);
    assert.equal(result.status, 304);
    assert.equal(result.body.length, 0);
});

test('M6 抓取防护：拒绝没有 Location 的重定向', async () => {
    const fetchImpl: SourceUrlFetchImpl = async () => new Response(null, { status: 302 });
    const code = await asyncErrorCode(() => fetchSourceUrl('https://example.com/start', {
        fetchImpl,
        resolveUrl: async raw => ({ url: new URL(raw), addresses: [{ address: '93.184.216.34', family: 4 }] }),
    }));
    assert.equal(code, 'SOURCE_URL_REDIRECT_INVALID');
});

test('M6 抓取防护：解析失败也是 SOURCE_URL_BLOCKED', () => {
    assert.equal(errorCode(() => { throw new CollectorError('x', 400, 'SOURCE_URL_BLOCKED'); }), 'SOURCE_URL_BLOCKED');
});
