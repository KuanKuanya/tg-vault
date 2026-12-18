import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildFeedExternalKey,
    dedupeFeedItems,
    mapFeedItemsToCollected,
    parseFeedXml,
    rssAdapter,
} from './rssAdapter.js';
import type { CollectorContext, SourceFetchResult } from './collectorTypes.js';

/**
 * M6 RSS 适配器单元验收。
 *
 * 覆盖：外部键格式、304 条件请求（零条目且不推进游标）、同 guid 去重。
 */

const FEED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>示例订阅</title>
  <item>
    <guid>guid-1</guid>
    <title>第一条</title>
    <link>https://example.com/a</link>
    <pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate>
    <description><![CDATA[第一条正文]]></description>
  </item>
  <item>
    <guid>guid-1</guid>
    <title>第一条重复</title>
    <link>https://example.com/a</link>
    <pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate>
    <description>重复条目</description>
  </item>
  <item>
    <guid>guid-2</guid>
    <title>第二条</title>
    <link>https://example.com/b</link>
    <pubDate>Tue, 02 Jan 2024 00:00:00 GMT</pubDate>
    <description>第二条正文</description>
  </item>
</channel></rss>`;

function context(fetchImpl?: (url: string, options: unknown) => Promise<SourceFetchResult>): CollectorContext {
    return {
        sourceId: '11111111-1111-4111-8111-111111111111',
        sourceKind: 'rss',
        config: { feedUrl: 'https://example.com/feed.xml' },
        params: {},
        maxItems: 50,
        maxItemBytes: 1024 * 1024,
        fetchImpl: fetchImpl as never,
    };
}

function fetchResult(overrides: Partial<SourceFetchResult> = {}): SourceFetchResult {
    return {
        status: 200,
        headers: { etag: 'W/"v1"', 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT' },
        body: Buffer.from(FEED_XML, 'utf8'),
        finalUrl: 'https://example.com/feed.xml',
        notModified: false,
        ...overrides,
    };
}

test('M6 RSS：外部键固定为 feed:{source_id}:{guid}', () => {
    const sourceId = '22222222-2222-4222-8222-222222222222';
    assert.equal(buildFeedExternalKey(sourceId, 'guid-1'), `feed:${sourceId}:guid-1`);
    const parsed = parseFeedXml(FEED_XML);
    const items = mapFeedItemsToCollected(parsed.items, sourceId);
    assert.equal(items[0].externalKey, `feed:${sourceId}:guid-1`);
    assert.equal(items[0].title, '第一条');
    assert.equal(items[0].body, '第一条正文');
    assert.equal(items[0].permalink, 'https://example.com/a');
});

test('M6 RSS：同 guid 在同一批次只产生一条条目', () => {
    const parsed = parseFeedXml(FEED_XML);
    assert.equal(parsed.items.length, 3);
    const deduped = dedupeFeedItems(parsed.items);
    assert.equal(deduped.length, 2);
    assert.deepEqual(deduped.map(item => item.guid), ['guid-1', 'guid-2']);
});

test('M6 RSS：304 条件请求返回零条目且不推进游标', async () => {
    const cursor = { latestPublishedAt: '2024-01-01T00:00:00.000Z', latestGuid: 'guid-1' };
    let observedEtag: string | null | undefined;
    const result = await rssAdapter.collect(
        { cursor, etag: 'W/"v1"', lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
        context(async (_url, options) => {
            observedEtag = (options as { etag?: string }).etag ?? null;
            return fetchResult({ status: 304, notModified: true, body: Buffer.alloc(0), headers: {} });
        }),
    );
    assert.equal(result.items.length, 0);
    assert.equal(result.notModified, true);
    assert.deepEqual(result.cursorAfter, cursor);
    assert.equal(observedEtag, 'W/"v1"');
});

test('M6 RSS：正常响应产出条目并给出下一游标', async () => {
    const result = await rssAdapter.collect({}, context(async () => fetchResult()));
    assert.equal(result.items.length, 2);
    assert.equal(result.etag, 'W/"v1"');
    assert.equal(result.lastModified, 'Mon, 01 Jan 2024 00:00:00 GMT');
    const cursor = result.cursorAfter as { latestPublishedAt: string; latestGuid: string };
    assert.equal(cursor.latestGuid, 'guid-2');
    assert.equal(cursor.latestPublishedAt, '2024-01-02T00:00:00.000Z');
});

test('M6 RSS：配置校验拒绝非法 feedUrl', () => {
    assert.equal(rssAdapter.validateConfig({ feedUrl: 'https://example.com/feed.xml' }).ok, true);
    assert.equal(rssAdapter.validateConfig({}).ok, false);
    assert.equal(rssAdapter.validateConfig({ feedUrl: 'ftp://example.com/feed' }).ok, false);
});
