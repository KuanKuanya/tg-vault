import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
    assertAdapterRegistered,
    getCollectorAdapter,
    listCollectorAdapterKinds,
    registerCollectorAdapter,
    tryGetCollectorAdapter,
    unregisterCollectorAdapter,
} from './collectorRegistry.js';
import { CollectorError, type CollectorAdapter } from './collectorTypes.js';
import '../adapters/index.js';

/**
 * M6 采集适配器注册表单元验收。
 *
 * 注册表按**来源类型**索引（不是触发方式）：
 * - 未注册类型必须显式报 `NO_ADAPTER`；
 * - 已注册类型可正常分发；
 * - 注册表清单与来源类型登记表（迁移文件）一致。
 */

const MIGRATION_URL = new URL('../../../db/migrations/2026121614_m6_multisource_images.sql', import.meta.url);

async function seededSourceKinds(): Promise<string[]> {
    const sql = await readFile(MIGRATION_URL, 'utf8');
    const block = /INSERT INTO resource_collector_source_kinds[\s\S]*?ON CONFLICT \(kind\) DO NOTHING;/.exec(sql);
    assert.ok(block, '来源类型注册表的种子数据必须存在');
    const kinds = [...block[0].matchAll(/\('([a-z_]+)',/g)].map(match => match[1]);
    return [...new Set(kinds)].sort();
}

test('M6 注册表：未注册来源类型报 NO_ADAPTER', () => {
    assert.equal(tryGetCollectorAdapter('unknown_kind' as never), null);
    assert.throws(
        () => getCollectorAdapter('unknown_kind' as never),
        (error: unknown) => {
            assert.ok(error instanceof CollectorError);
            assert.equal(error.code, 'NO_ADAPTER');
            assert.equal(error.statusCode, 409);
            return true;
        },
    );
    assert.throws(
        () => assertAdapterRegistered('unknown_kind' as never),
        (error: unknown) => (error as { code?: string }).code === 'NO_ADAPTER',
    );
});

test('M6 注册表：已注册来源类型可正常分发', async () => {
    const adapter = getCollectorAdapter('rss');
    assert.equal(adapter.kind, 'rss');
    assert.equal(typeof adapter.collect, 'function');
    assert.equal(typeof adapter.healthCheck, 'function');
});

test('M6 注册表：尚未实现的来源类型显式失败，不得静默成功', async () => {
    const adapter = getCollectorAdapter('api');
    const health = await adapter.healthCheck({
        sourceId: '44444444-4444-4444-8444-444444444444',
        sourceKind: 'api',
        config: {},
        params: {},
        maxItems: 1,
        maxItemBytes: 1024,
    });
    assert.equal(health.ok, false);
    assert.equal(health.code, 'SOURCE_ADAPTER_NOT_IMPLEMENTED');
    await assert.rejects(
        () => adapter.collect({}, {
            sourceId: '44444444-4444-4444-8444-444444444444',
            sourceKind: 'api',
            config: {},
            params: {},
            maxItems: 1,
            maxItemBytes: 1024,
        }),
        (error: unknown) => (error as { code?: string }).code === 'SOURCE_ADAPTER_NOT_IMPLEMENTED',
    );
});

test('M6 注册表：注册与注销按来源类型生效', async () => {
    const original = getCollectorAdapter('api');
    const stub: CollectorAdapter = {
        kind: 'api',
        validateConfig: () => ({ ok: true, errors: [] }),
        healthCheck: async () => ({ ok: true }),
        collect: async () => ({ items: [] }),
    };
    registerCollectorAdapter('api', stub);
    assert.equal(getCollectorAdapter('api'), stub);
    unregisterCollectorAdapter('api');
    assert.equal(tryGetCollectorAdapter('api'), null);
    // 恢复默认实现，避免影响后续用例。
    registerCollectorAdapter('api', original);
});

test('M6 注册表：注册清单与来源类型登记表一致（Telegram 走既有采集路径，不在注册表内）', async () => {
    const seeded = await seededSourceKinds();
    assert.ok(seeded.includes('telegram'));
    assert.ok(seeded.includes('rss'));
    assert.ok(seeded.includes('website'));
    const registered = listCollectorAdapterKinds().slice().sort();
    const expected = seeded.filter(kind => kind !== 'telegram').sort();
    assert.deepEqual(registered, expected);
});
