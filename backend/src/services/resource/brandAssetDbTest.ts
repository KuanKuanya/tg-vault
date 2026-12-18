import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    BrandAssetPersistenceError,
    createBrandAssetVersion,
    disableBrandAssetVersion,
    enableBrandAssetVersion,
    getBrandAsset,
    listBrandAssets,
    setDisclaimerSiteConfig,
} from './brandAssetPersistenceService.js';
import {
    approvePersistedAdInsertionPlan,
    createPersistedAdInsertionPlan,
    getPersistedAdInsertionPlan,
} from './adInsertionPersistenceService.js';
import { assertBrandedValidationPassed } from './brandedValidationGate.js';
import { createResourceDistributionPlan } from './distributionPlanService.js';
import { buildManifest } from './manifestService.js';

/**
 * M4 品牌资产库 / 通用植入计划 / BRANDED 成品校验的数据库集成测试。
 *
 * 覆盖：
 * 1. 版本只增、启用版本唯一、停用保留历史；
 * 2. 免责声明红线（占位符白名单、授权断言、注入形态）；
 * 3. 通用植入计划三态中的免责声明链路：规划 → 明细 → 确认 → 成品含声明文件 → 校验通过；
 * 4. 未通过成品校验的 BRANDED 成品不得分发；
 * 5. 存储高水位时植入规划被闸门拦截。
 */

const DISCLAIMER_TEMPLATE = [
    '本站（{site_name}）仅收录公开可访问的资源，来自 {source_kinds}。',
    '如需移除内容，请通过公开联系渠道 {contact_channel} 与我们联系。',
    '声明模板版本 {template_version}，生成时间 {generated_at}。',
].join('\n');

async function withUploadDir<T>(operation: (root: string) => Promise<T>): Promise<T> {
    const root = await mkdtemp(join(tmpdir(), 'tgvault-m4-'));
    const previous = process.env.UPLOAD_DIR;
    process.env.UPLOAD_DIR = root;
    try {
        return await operation(root);
    } finally {
        if (previous === undefined) delete process.env.UPLOAD_DIR;
        else process.env.UPLOAD_DIR = previous;
        await rm(root, { recursive: true, force: true });
    }
}

interface Fixture {
    candidateId: string;
    originalId: string;
    cleanId: string;
    adAssetId: string;
    fileId: string;
}

async function createFixture(database: pg.Pool): Promise<Fixture> {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'm4 brand fixture') RETURNING id`)).rows[0].id;
    const candidateId = (await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
        VALUES ($1, 'm4-brand', 'M4 fixture', 'approved') RETURNING id`, [sourceId])).rows[0].id;
    const fileId = (await database.query(`INSERT INTO files (name, stored_name, type, size, path)
        VALUES ('movie.mkv', 'movie.mkv', 'video', 100, 'movie.mkv') RETURNING id`)).rows[0].id;
    const originalAssets = [
        { relativePath: 'movie.mkv', sizeBytes: 100, sha256: 'a'.repeat(64), role: 'FILE' as const },
        { relativePath: 'notice.txt', sizeBytes: 12, sha256: 'b'.repeat(64), role: 'AD_INSERT' as const },
    ];
    const originalManifest = buildManifest(originalAssets);
    const originalId = (await database.query(`INSERT INTO resource_asset_sets
        (candidate_id, kind, version, content_fingerprint, status) VALUES ($1, 'ORIGINAL', 1, $2, 'BUILDING') RETURNING id`,
    [candidateId, originalManifest.contentFingerprint])).rows[0].id;
    await database.query(`INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256, role)
        VALUES ($1, $2, 'movie.mkv', 'movie.mkv', 100, $3, 'FILE'),
               ($1, NULL, 'notice.txt', 'notice.txt', 12, $4, 'AD_INSERT')`,
    [originalId, fileId, 'a'.repeat(64), 'b'.repeat(64)]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [originalId]);

    const cleanAssets = [{ relativePath: 'movie.mkv', sizeBytes: 100, sha256: 'a'.repeat(64), role: 'FILE' as const }];
    const cleanManifest = buildManifest(cleanAssets);
    const cleanId = (await database.query(`INSERT INTO resource_asset_sets
        (candidate_id, parent_set_id, kind, version, content_fingerprint, status)
        VALUES ($1, $2, 'CLEANED', 2, $3, 'BUILDING') RETURNING id`,
    [candidateId, originalId, cleanManifest.contentFingerprint])).rows[0].id;
    await database.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256, role)
        VALUES ($1, 'movie.mkv', 'movie.mkv', 100, $2, 'FILE')`, [cleanId, 'a'.repeat(64)]);
    await database.query('UPDATE resource_asset_sets SET is_current = false WHERE id = $1', [originalId]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [cleanId]);
    const adAssetId = (await database.query(`SELECT id FROM resource_assets WHERE asset_set_id = $1 AND role = 'AD_INSERT'`,
        [originalId])).rows[0].id;
    return { candidateId: String(candidateId), originalId: String(originalId), cleanId: String(cleanId),
        adAssetId: String(adAssetId), fileId: String(fileId) };
}

test('M4 品牌资产库：版本只增、启用版本唯一、停用保留历史', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const first = await createBrandAssetVersion({
            assetKey: 'site.disclaimer', role: 'DISCLAIMER', language: 'zh-CN',
            contentTemplate: DISCLAIMER_TEMPLATE, enabled: true, actor: 'tester',
        }, database);
        assert.equal(first.version, 1);
        assert.equal(first.enabled, true);

        // 同键新版本：版本号只增，历史版本不被覆盖。
        const second = await createBrandAssetVersion({
            assetKey: 'site.disclaimer', role: 'DISCLAIMER', language: 'zh-CN',
            contentTemplate: DISCLAIMER_TEMPLATE, enabled: false, actor: 'tester',
        }, database);
        assert.equal(second.version, 2);
        assert.equal(second.enabled, false);
        const firstAfter = await getBrandAsset(first.id, database);
        assert.equal(firstAfter.version, 1, '历史版本不得被覆盖');
        assert.equal(firstAfter.contentTemplate, DISCLAIMER_TEMPLATE);

        // 启用新版本：同键旧版本自动停用，启用版本唯一。
        const enabled = await enableBrandAssetVersion(second.id, database);
        assert.equal(enabled.enabled, true);
        assert.equal((await getBrandAsset(first.id, database)).enabled, false);
        const actives = (await database.query(`SELECT count(*)::int AS count FROM resource_brand_assets
            WHERE asset_key = 'site.disclaimer' AND enabled = true`)).rows[0].count;
        assert.equal(actives, 1);

        // 停用保留历史版本。
        const disabled = await disableBrandAssetVersion(second.id, database);
        assert.equal(disabled.enabled, false);
        assert.equal((await listBrandAssets({ assetKey: 'site.disclaimer' }, database)).length, 2);

        // 角色与素材形态必须一致：文本类不得带文件，二进制类不得带模板。
        await assert.rejects(createBrandAssetVersion({
            assetKey: 'site.disclaimer', role: 'DISCLAIMER', contentTemplate: DISCLAIMER_TEMPLATE, fileId: randomUUID(),
        }, database), (error: unknown) => error instanceof BrandAssetPersistenceError && error.statusCode === 400);
        await assert.rejects(createBrandAssetVersion({
            assetKey: 'site.logo', role: 'LOGO', contentTemplate: 'x',
        }, database), (error: unknown) => error instanceof BrandAssetPersistenceError && error.statusCode === 400);
    });
});

test('M4 免责声明红线：占位符白名单、授权断言与注入形态一律明确失败', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        await setDisclaimerSiteConfig({
            siteName: '示例站点', contactChannel: 'contact@example.com', siteKey: 'default',
        }, database);
        const cases: Array<{ template: string; code: string }> = [
            { template: '未知占位符 {unknown_placeholder}', code: 'DISCLAIMER_PLACEHOLDER_NOT_ALLOWED' },
            { template: '本站内容已获授权分发。', code: 'DISCLAIMER_CLAIMS_AUTHORIZATION' },
            { template: '声明 <script>alert(1)</script>', code: 'DISCLAIMER_INJECTION_PATTERN' },
        ];
        for (const item of cases) {
            const asset = await createBrandAssetVersion({
                assetKey: 'redline.disclaimer', role: 'DISCLAIMER', contentTemplate: item.template, enabled: true,
            }, database);
            await assert.rejects(createPersistedAdInsertionPlan({
                candidateId: fixture.candidateId,
                assetSetId: fixture.cleanId, brandAssetId: asset.id, planKind: 'DISCLAIMER_INSERT',
                idempotencyKey: `redline-${randomBytes(6).toString('hex')}`,
                targetDirectory: '', maxDepth: 1, selection: 'ALL', conflictPolicy: 'SKIP',
            }, database), (error: unknown) => error instanceof Error
                && (error as { code?: string }).code === item.code,
            `模板 ${item.template} 必须以 ${item.code} 明确失败`);
        }
    });
});

test('M4 通用植入计划：免责声明链路产出可读声明文件并通过成品校验', async () => {
    if (!process.env.DATABASE_URL) return;
    await withUploadDir(async root => {
        await withScratchDatabase(async database => {
            const fixture = await createFixture(database);
            await setDisclaimerSiteConfig({
                siteName: '示例站点', contactChannel: 'contact@example.com', siteKey: 'default',
            }, database);
            const brand = await createBrandAssetVersion({
                assetKey: 'site.disclaimer', role: 'DISCLAIMER', language: 'zh-CN',
                contentTemplate: DISCLAIMER_TEMPLATE, enabled: true, actor: 'tester',
            }, database);

            const plan = await createPersistedAdInsertionPlan({
                candidateId: fixture.candidateId, assetSetId: fixture.cleanId,
                brandAssetId: brand.id, planKind: 'DISCLAIMER_INSERT',
                idempotencyKey: `disclaimer-${randomBytes(6).toString('hex')}`,
                targetDirectory: '', maxDepth: 1, selection: 'ALL', conflictPolicy: 'SKIP',
            }, database);
            assert.equal(plan.planKind, 'DISCLAIMER_INSERT');
            assert.equal(plan.state, 'WAITING_APPROVAL');
            assert.equal((plan.result.disclaimerDecisions ?? []).length, 1);
            assert.equal((plan.result.disclaimerDecisions ?? [])[0].relativePath, '免责声明.txt');

            const stored = await getPersistedAdInsertionPlan(plan.insertionPlanId, database);
            assert.equal(stored.planKind, 'DISCLAIMER_INSERT');
            assert.equal(stored.brandAssetId, brand.id);
            assert.equal(stored.brandAssetVersion, 1);
            assert.match(String(stored.renderedDisclaimerSha256), /^[0-9a-f]{64}$/);

            const items = await database.query(`SELECT insert_role, brand_asset_id, expected_sha256, destination_path
                FROM resource_ad_insertion_items WHERE plan_id = $1`, [plan.insertionPlanId]);
            assert.equal(items.rows.length, 1);
            assert.equal(items.rows[0].insert_role, 'DISCLAIMER');
            assert.equal(String(items.rows[0].brand_asset_id), brand.id);
            assert.match(String(items.rows[0].expected_sha256), /^[0-9a-f]{64}$/);

            const approved = await approvePersistedAdInsertionPlan({
                planId: plan.insertionPlanId, planVersion: plan.planVersion,
            }, database);
            assert.equal(approved.validationState, 'PASSED',
                `成品校验必须通过：${JSON.stringify(approved.validationSummary)}`);

            const branded = await database.query(`SELECT role, relative_path, sha256, size_bytes, file_id
                FROM resource_assets WHERE asset_set_id = $1 ORDER BY relative_path`, [approved.outputAssetSetId]);
            assert.deepEqual(branded.rows.map(row => [row.role, row.relative_path]), [
                ['FILE', 'movie.mkv'], ['DISCLAIMER', '免责声明.txt'],
            ]);
            const disclaimerRow = branded.rows.find(row => row.role === 'DISCLAIMER')!;
            assert.equal(disclaimerRow.sha256, String(items.rows[0].expected_sha256));

            // 声明文件必须真实落盘且可读（不是只存在数据库里）。
            const fileRow = await database.query('SELECT path FROM files WHERE id = $1', [disclaimerRow.file_id]);
            const storedPath = String(fileRow.rows[0].path);
            const content = await readFile(join(root, storedPath), 'utf8');
            assert.match(content, /示例站点/);
            assert.match(content, /声明模板版本 1/);
            assert.doesNotMatch(content, /已获授权/);

            // 成品校验状态写在资产集上，未通过校验的成品不得分发。
            const setRow = await database.query('SELECT validation_state FROM resource_asset_sets WHERE id = $1',
                [approved.outputAssetSetId]);
            assert.equal(setRow.rows[0].validation_state, 'PASSED');
            await assert.doesNotReject(assertBrandedValidationPassed(approved.outputAssetSetId, database));

            await database.query(`UPDATE resource_asset_sets SET validation_state = 'FAILED',
                validation_summary = '{"failureCodes":["BRANDED_PATH_MISSING"]}'::jsonb WHERE id = $1`,
            [approved.outputAssetSetId]);
            await assert.rejects(assertBrandedValidationPassed(approved.outputAssetSetId, database),
                (error: unknown) => (error as { code?: string }).code === 'BRANDED_VALIDATION_FAILED');
        });
    });
});

test('M4 未通过成品校验的 BRANDED 成品不得进入分发', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const manifest = buildManifest([{ relativePath: 'movie.mkv', sizeBytes: 100, sha256: 'a'.repeat(64), role: 'FILE' }]);
        const brandedId = (await database.query(`INSERT INTO resource_asset_sets
            (candidate_id, parent_set_id, kind, version, manifest_version, content_fingerprint, status, is_current, validation_state)
            VALUES ($1, $2, 'BRANDED', 3, $3, $4, 'BUILDING', false, 'FAILED') RETURNING id`,
        [fixture.candidateId, fixture.cleanId, manifest.manifestVersion, manifest.contentFingerprint])).rows[0].id;
        await database.query(`INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256, role)
            VALUES ($1, $2, 'movie.mkv', 'movie.mkv', 100, $3, 'FILE')`,
        [brandedId, fixture.fileId, 'a'.repeat(64)]);
        await database.query('UPDATE resource_asset_sets SET is_current = false WHERE candidate_id = $1', [fixture.candidateId]);
        await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [brandedId]);
        const accountId = (await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
            VALUES ('baidu', 'm4-guard', '{}'::jsonb, true) RETURNING id`)).rows[0].id;

        await assert.rejects(createResourceDistributionPlan({
            candidateId: fixture.candidateId, assetSetId: brandedId, idempotencyKey: `m4-guard-${randomBytes(6).toString('hex')}`,
            targets: [{ provider: 'baidu', storageAccountId: accountId, targetFolder: '/m4', transferMode: 'STAGED_TRANSFER' }],
        }, database), (error: unknown) => (error as { code?: string }).code === 'BRANDED_VALIDATION_FAILED');
    });
});

test('M4 存储高水位时植入规划被闸门拦截', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        await database.query(`INSERT INTO resource_storage_volumes
            (volume_key, total_bytes, used_bytes, available_bytes, usage_ratio, high_watermark, write_paused, paused_reason)
            VALUES ('default', 1000000000, 900000000, 100000000, 0.9, true, true, 'HIGH_WATERMARK')
            ON CONFLICT (volume_key) DO UPDATE SET write_paused = true, paused_reason = 'HIGH_WATERMARK'`);
        await assert.rejects(createPersistedAdInsertionPlan({
            candidateId: fixture.candidateId, assetSetId: fixture.cleanId, adAssetSetId: fixture.originalId,
            idempotencyKey: `paused-${randomBytes(6).toString('hex')}`,
            targetDirectory: '', maxDepth: 1, selection: 'ALL', conflictPolicy: 'SKIP',
        }, database), (error: unknown) => (error as { code?: string }).code === 'STORAGE_HIGH_WATERMARK');
    });
});
