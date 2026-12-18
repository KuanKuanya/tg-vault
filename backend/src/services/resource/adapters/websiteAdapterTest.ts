import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildWebsiteExternalKey,
    extractListingLinks,
    extractWebsiteItem,
    websiteAdapter,
    type WebsiteAdapterConfig,
} from './websiteAdapter.js';
import { stripScripts } from './htmlUtil.js';
import type { CollectorContext, SourceFetchResult } from './collectorTypes.js';

/**
 * M6 网站适配器单元验收。
 *
 * 覆盖：字段抽取、脚本剥离、必填字段缺失必须显式报错（不得产出空条目）。
 */

const SOURCE_ID = '33333333-3333-4333-8333-333333333333';

const DETAIL_HTML = `<!doctype html>
<html><head><title>详情页标题</title>
<script>window.alert('xss')</script>
<style>.a{color:red}</style>
</head>
<body>
  <h1>完整资源标题</h1>
  <time datetime="2024-03-04T05:06:07Z">2024年3月4日</time>
  <article class="content">
    <p>正文第一段</p>
    <script>alert('inner')</script>
    <p>正文第二段</p>
  </article>
</body></html>`;

const LISTING_HTML = `<!doctype html><html><body>
  <ul>
    <li><a href="/item/1">条目一</a></li>
    <li><a href="/item/2">条目二</a></li>
    <li><a href="/about">关于</a></li>
  </ul>
</body></html>`;

const CONFIG: WebsiteAdapterConfig = {
    listingUrl: 'https://example.com/list',
    linkPattern: '/item/\\d+',
    selectors: { title: 'h1', body: 'article.content', publishedAt: 'time' },
};

test('M6 网站：抽取标题、正文与发布时间', () => {
    const item = extractWebsiteItem(DETAIL_HTML, 'https://example.com/item/1', SOURCE_ID, CONFIG);
    assert.equal(item.title, '完整资源标题');
    assert.match(item.body, /正文第一段/);
    assert.match(item.body, /正文第二段/);
    assert.equal(item.publishedAt, '2024-03-04T05:06:07.000Z');
    assert.equal(item.permalink, 'https://example.com/item/1');
});

test('M6 网站：外部键固定为 website:{site_id}:{item_id}', () => {
    const item = extractWebsiteItem(DETAIL_HTML, 'https://example.com/item/1', SOURCE_ID, CONFIG);
    assert.equal(item.externalKey, `website:${SOURCE_ID}:item/1`);
    assert.equal(buildWebsiteExternalKey(SOURCE_ID, 'item/1'), `website:${SOURCE_ID}:item/1`);
});

test('M6 网站：脚本与样式被剥离', () => {
    const item = extractWebsiteItem(DETAIL_HTML, 'https://example.com/item/1', SOURCE_ID, CONFIG);
    assert.doesNotMatch(item.body, /alert\(/);
    assert.doesNotMatch(item.body, /<script/i);
    assert.doesNotMatch(stripScripts(DETAIL_HTML), /<script/i);
});

test('M6 网站：缺少必填字段必须显式报错，不得产出空条目', () => {
    assert.throws(
        () => extractWebsiteItem('<html><body><p>没有标题</p></body></html>', 'https://example.com/item/9', SOURCE_ID, CONFIG),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, 'SOURCE_FIELD_MISSING');
            return true;
        },
    );
});

test('M6 网站：列表页按配置过滤条目链接', () => {
    const links = extractListingLinks(LISTING_HTML, 'https://example.com/list', CONFIG);
    assert.deepEqual(links, ['https://example.com/item/1', 'https://example.com/item/2']);
});

test('M6 网站：配置校验拒绝非法 listingUrl', () => {
    assert.equal(websiteAdapter.validateConfig({ listingUrl: 'https://example.com/list' }).ok, true);
    assert.equal(websiteAdapter.validateConfig({}).ok, false);
    assert.equal(websiteAdapter.validateConfig({ listingUrl: 'https://x', linkPattern: '([' }).ok, false);
});

test('M6 网站：单条详情失败进死信条目，不阻塞整批', async () => {
    const ctx: CollectorContext = {
        sourceId: SOURCE_ID,
        sourceKind: 'website',
        config: { listingUrl: 'https://example.com/list', linkPattern: '/item/\\d+' },
        params: {},
        maxItems: 10,
        maxItemBytes: 1024 * 1024,
        fetchImpl: (async (url: string) => {
            if (url.includes('/list')) {
                return {
                    status: 200,
                    headers: {},
                    body: Buffer.from(LISTING_HTML, 'utf8'),
                    finalUrl: url,
                    notModified: false,
                } as SourceFetchResult;
            }
            if (url.endsWith('/item/1')) {
                return {
                    status: 200,
                    headers: {},
                    body: Buffer.from(DETAIL_HTML, 'utf8'),
                    finalUrl: url,
                    notModified: false,
                } as SourceFetchResult;
            }
            return {
                status: 500,
                headers: {},
                body: Buffer.alloc(0),
                finalUrl: url,
                notModified: false,
            } as SourceFetchResult;
        }) as never,
    };
    const result = await websiteAdapter.collect({}, ctx);
    assert.equal(result.items.length, 1);
    assert.equal(result.failures?.length, 1);
    assert.equal(result.failures?.[0].externalKey, `website:${SOURCE_ID}:item/2`);
    assert.equal(result.failures?.[0].reasonCode, 'SOURCE_HTTP_ERROR');
});
