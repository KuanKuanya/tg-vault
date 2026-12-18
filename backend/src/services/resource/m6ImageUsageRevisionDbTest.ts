import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import { loadAiTargetRevision } from './aiJobService.js';
import { registerImageBlob, registerImageUsage, reviewImageUsage } from './imageAssetService.js';

/**
 * M6 图片使用关系修订号数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖（对应 M5 AI 消费 image_usage 目标的真实缺陷）：
 * - 迁移 2026121620 落地后 review_version 列、命名 CHECK 与触发器都存在；
 * - 审核一次 → review_version 由 1 变 2（触发器驱动，不是服务层硬编码 +1）；
 * - 只更新 updated_at / 重复提交相同审核值 → review_version **不变**（不误增）；
 * - 改 authorization_scope → review_version 递增；
 * - loadAiTargetRevision('image_usage', id) 返回非 null，且随审核与源修订变化；
 * - 旧实现那条只读 review_version 的查询不再抛 PostgreSQL 42703；
 * - 目标域未落地（迁移未应用）时返回 null 而不是抛 42703 或伪造版本号。
 */

/** M6 图片三层建表迁移。 */
const M6_MULTISOURCE_VERSION = '2026121614';
/** M6 图片入库迁移（使用关系增加受控媒体引用列，服务层写入路径依赖它）。 */
const M6_IMAGE_INGEST_VERSION = '2026121615';
/** 图片使用关系修订号迁移。 */
const M6_USAGE_REVISION_VERSION = '2026121620';
/** 稳定前缀：M6 迁移依赖的既有表都在这段迁移链里。 */
const STABLE_PREFIX = '2026121613';

/** 建一条来源 + 原始修订（usage 的 source_revision_id 来源）。 */
async function createRawRevision(database: Pool): Promise<string> {
    const source = await database.query<{ id: string }>(
        `INSERT INTO resource_sources (kind, name) VALUES ('manual', $1) RETURNING id`,
        [`修订来源 ${randomUUID()}`]);
    const contentHash = `sha256:${createHash('sha256').update(randomUUID()).digest('hex')}`;
    const snapshot = await database.query<{ id: string }>(
        `INSERT INTO resource_raw_snapshots (content_hash, content_type) VALUES ($1, 'text') RETURNING id`,
        [contentHash]);
    const revision = await database.query<{ id: string }>(
        `INSERT INTO resource_raw_revisions
            (source_id, external_key, revision, snapshot_id, origin, observation_digest, captured_at)
         VALUES ($1::uuid, $2, 1, $3::uuid, 'live', $4, now()) RETURNING id`,
        [source.rows[0].id, `ext-${randomUUID()}`, snapshot.rows[0].id, 'b'.repeat(64)]);
    return String(revision.rows[0].id);
}

/** 直接读审核修订号（绕过服务层，验证数据库真实状态）。 */
async function readReviewVersion(database: Pool, usageId: string): Promise<number> {
    const result = await database.query<{ review_version: number }>(
        'SELECT review_version FROM resource_image_usages WHERE id = $1::uuid', [usageId]);
    assert.equal(result.rows.length, 1, '使用关系必须存在');
    return Number(result.rows[0].review_version);
}

test('M6 图片使用关系修订号：审核递增、无实质变更不递增、授权变更递增、AI 修订号可用', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(
        [M6_MULTISOURCE_VERSION, M6_IMAGE_INGEST_VERSION, M6_USAGE_REVISION_VERSION],
        async database => {
            // --- 1) 迁移产物：列、命名 CHECK、触发器 ----------------------------
            const columns = await database.query(
                `SELECT data_type, is_nullable, column_default FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'resource_image_usages'
                    AND column_name = 'review_version'`);
            assert.equal(columns.rows.length, 1, 'review_version 列必须存在');
            assert.equal(columns.rows[0].data_type, 'integer');
            assert.equal(columns.rows[0].is_nullable, 'NO');
            assert.match(String(columns.rows[0].column_default), /1/);

            const constraints = await database.query<{ conname: string }>(
                `SELECT conname FROM pg_constraint
                  WHERE conrelid = 'public.resource_image_usages'::regclass
                    AND conname = 'resource_image_usages_review_version_check'`);
            assert.equal(constraints.rows.length, 1, '命名 CHECK 约束必须存在');

            const triggers = await database.query<{ tgname: string }>(
                `SELECT tgname FROM pg_trigger
                  WHERE tgrelid = 'public.resource_image_usages'::regclass AND NOT tgisinternal`);
            assert.ok(
                triggers.rows.some(row => row.tgname === 'resource_image_usages_review_version_bump_trg'),
                '修订号递增触发器必须存在',
            );

            // --- 2) 建一条使用关系：初始修订号为 1 -----------------------------
            const blob = await registerImageBlob(database, {
                sha256: createHash('sha256').update(randomUUID()).digest('hex'),
            });
            const rawRevisionId = await createRawRevision(database);
            const usage = await registerImageUsage(database, {
                imageId: blob.id,
                origin: 'manual',
                imageRole: 'COVER',
                sourceRevisionId: rawRevisionId,
            });
            assert.equal(usage.reviewVersion, 1, '新写入的使用关系修订号必须是 1');
            assert.equal(await readReviewVersion(database, usage.id), 1);

            // --- 3) 审核一次 → 修订号递增 --------------------------------------
            const reviewed = await reviewImageUsage(database, usage.id, { reviewState: 'approved' });
            assert.equal(reviewed.reviewState, 'approved');
            assert.equal(reviewed.reviewVersion, 2, '审核一次必须让修订号从 1 变 2');
            assert.equal(await readReviewVersion(database, usage.id), 2);

            // --- 4) 只更新 updated_at → 不得递增 -------------------------------
            await database.query(
                'UPDATE resource_image_usages SET updated_at = now() WHERE id = $1::uuid', [usage.id]);
            assert.equal(await readReviewVersion(database, usage.id), 2, '只改 updated_at 不得递增修订号');

            // --- 5) 重复提交完全相同的审核值 → 不得递增 -----------------------
            await database.query(
                `UPDATE resource_image_usages SET review_state = 'approved', updated_at = now()
                  WHERE id = $1::uuid`, [usage.id]);
            assert.equal(await readReviewVersion(database, usage.id), 2, '相同值重复写入不得递增修订号');

            // --- 6) 改授权范围 → 递增 ------------------------------------------
            await database.query(
                `UPDATE resource_image_usages SET authorization_scope = '{"publicDisplay":true}'::jsonb
                  WHERE id = $1::uuid`, [usage.id]);
            assert.equal(await readReviewVersion(database, usage.id), 3, '授权范围变更必须递增修订号');

            // --- 7) 触发器优先于手工赋值：实质变更时版本 = 旧版本 + 1 ----------
            await database.query(
                `UPDATE resource_image_usages SET review_state = 'rejected', review_version = 99
                  WHERE id = $1::uuid`, [usage.id]);
            assert.equal(await readReviewVersion(database, usage.id), 4, '实质变更时修订号必须自增而非取手工值');

            // --- 8) 命名 CHECK 真实生效（review_version 必须为正） --------------
            await assert.rejects(
                () => database.query(
                    'UPDATE resource_image_usages SET review_version = 0 WHERE id = $1::uuid', [usage.id]),
                (error: unknown) => (error as { code?: string }).code === '23514',
            );

            // --- 9) AI 侧修订号：非 null 且随审核/源修订变化 ---------------------
            const revision = await loadAiTargetRevision('image_usage', usage.id, database);
            assert.ok(revision, 'loadAiTargetRevision 必须返回非 null');
            assert.equal(revision, 'v4:raw:' + rawRevisionId);

            // 审核版本变化 → 修订号变化（旧建议变 stale）。
            await reviewImageUsage(database, usage.id, { reviewState: 'approved' });
            const afterReview = await loadAiTargetRevision('image_usage', usage.id, database);
            assert.ok(afterReview);
            assert.notEqual(afterReview, revision, '审核后修订号必须变化');

            // 源修订变化（内容变更）→ 修订号变化。
            const otherRawRevisionId = await createRawRevision(database);
            await database.query(
                'UPDATE resource_image_usages SET source_revision_id = $2::uuid WHERE id = $1::uuid',
                [usage.id, otherRawRevisionId]);
            const afterSourceChange = await loadAiTargetRevision('image_usage', usage.id, database);
            assert.ok(afterSourceChange);
            assert.notEqual(afterSourceChange, afterReview, '源修订变化必须让修订号变化');

            // 目标不存在 → 不可处理（null），不得放行。
            assert.equal(
                await loadAiTargetRevision('image_usage', randomUUID(), database),
                null,
                '目标不存在必须返回 null',
            );

            // --- 10) 不再抛 42703（column does not exist）----------------------
            // 对照组：缺失列确实报 42703，证明下面的探测有鉴别力。
            let missingColumnCode: string | null = null;
            try {
                await database.query(
                    'SELECT definitely_missing_column FROM resource_image_usages WHERE id = $1::uuid', [usage.id]);
            } catch (error) { missingColumnCode = (error as { code?: string }).code ?? null; }
            assert.equal(missingColumnCode, '42703', '缺失列必须报 42703');

            // 旧实现的那条查询（只读 review_version）现在必须成功。
            const probe = await database.query<{ review_version: number }>(
                'SELECT review_version FROM resource_image_usages WHERE id = $1::uuid', [usage.id]);
            assert.equal(probe.rows.length, 1, 'review_version 查询不得再抛 42703');
            assert.ok(Number(probe.rows[0].review_version) > 0);
        },
        { prefixThrough: STABLE_PREFIX },
    );
});

test('M6 图片使用关系修订号：迁移未落地时返回 null 而不是抛 42703', async () => {
    if (!process.env.DATABASE_URL) return;
    // 只应用 M6 多来源与图片入库迁移（表存在），不应用 2026121620（review_version 列不存在）。
    await withScratchDatabaseVersions(
        [M6_MULTISOURCE_VERSION, M6_IMAGE_INGEST_VERSION],
        async database => {
            const columns = await database.query(
                `SELECT count(*)::int AS count FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'resource_image_usages'
                    AND column_name = 'review_version'`);
            assert.equal(Number(columns.rows[0].count), 0, '未应用修订号迁移时列必须不存在');

            // 旧实现在这里会撞上 42703；现在必须判定为不可处理。
            assert.equal(
                await loadAiTargetRevision('image_usage', randomUUID(), database),
                null,
                '修订号迁移未落地时必须返回 null',
            );
        },
        { prefixThrough: STABLE_PREFIX },
    );
});
