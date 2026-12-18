import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import {
    assertPreviewPublic,
    generatePublicToken,
    issuePublicPreview,
    PREVIEW_VARIANT_MAX_EDGE,
    revokePublicPreview,
} from './imagePublicPreviewService.js';
import { CollectorError } from './adapters/collectorTypes.js';

/**
 * M6 公开预览单元验收。
 *
 * 覆盖：令牌格式、撤销后公开断言失败、未审核通过的使用关系不得签发预览。
 * 用轻量假库驱动（服务只依赖 `db.query`），保持用例无外部依赖。
 */

type Row = Record<string, unknown>;

function fakeDb(handler: (sql: string, params: unknown[]) => Row[]) {
    return {
        query: async (sql: string, params?: unknown[]) => ({ rows: handler(sql, params ?? []) }),
    } as unknown as Pool;
}

const USAGE_ID = '55555555-5555-4555-8555-555555555555';
const IMAGE_ID = '66666666-6666-4666-8666-666666666666';

function usageRow(overrides: Row = {}): Row {
    return {
        id: USAGE_ID,
        image_id: IMAGE_ID,
        source_id: null,
        source_revision_id: null,
        candidate_id: null,
        edition_id: null,
        asset_id: null,
        origin: 'manual',
        image_role: 'COVER',
        group_key: null,
        sort_order: null,
        authorization_scope: { publicDisplay: true },
        review_state: 'approved',
        approved_analysis_id: null,
        created_at: new Date('2026-01-01T00:00:00Z'),
        updated_at: new Date('2026-01-01T00:00:00Z'),
        ...overrides,
    };
}

function previewRow(overrides: Row = {}): Row {
    return {
        id: '77777777-7777-4777-8777-777777777777',
        usage_id: USAGE_ID,
        image_id: IMAGE_ID,
        file_id: null,
        public_token: generatePublicToken(),
        variant: 'thumbnail',
        max_edge: 512,
        state: 'active',
        authorized: true,
        created_at: new Date('2026-01-01T00:00:00Z'),
        activated_at: new Date('2026-01-01T00:00:00Z'),
        revoked_at: null,
        revoked_by: null,
        revocation_reason: null,
        ...overrides,
    };
}

test('M6 公开预览：令牌格式为 resource_ + 24 位十六进制', () => {
    const token = generatePublicToken();
    assert.match(token, /^resource_[0-9a-f]{24}$/);
    assert.notEqual(generatePublicToken(), token);
});

test('M6 公开预览：未审核通过的使用关系不得签发预览', async () => {
    const db = fakeDb(sql => (sql.includes('resource_image_usages') ? [usageRow({ review_state: 'pending' })] : []));
    await assert.rejects(
        () => issuePublicPreview(db, { usageId: USAGE_ID }),
        (error: unknown) => {
            assert.ok(error instanceof CollectorError);
            assert.equal(error.code, 'IMAGE_USAGE_NOT_APPROVED');
            return true;
        },
    );
});

test('M6 公开预览：授权范围不允许公开展示时拒绝签发', async () => {
    const db = fakeDb(sql => (sql.includes('resource_image_usages')
        ? [usageRow({ authorization_scope: { publicDisplay: false } })]
        : []));
    await assert.rejects(
        () => issuePublicPreview(db, { usageId: USAGE_ID }),
        (error: unknown) => (error as { code?: string }).code === 'IMAGE_PUBLIC_DISPLAY_FORBIDDEN',
    );
});

test('M6 公开预览：超出变体尺寸策略时拒绝签发', async () => {
    const db = fakeDb(sql => (sql.includes('resource_image_usages') ? [usageRow()] : []));
    await assert.rejects(
        () => issuePublicPreview(db, { usageId: USAGE_ID, variant: 'thumbnail', maxEdge: 2048 }),
        (error: unknown) => (error as { code?: string }).code === 'IMAGE_PREVIEW_POLICY_DENIED',
    );
    assert.equal(PREVIEW_VARIANT_MAX_EDGE.thumbnail, 512);
});

test('M6 公开预览：撤销后公开断言失败', async () => {
    const revoked = previewRow({ state: 'revoked', authorized: false, revoked_at: new Date() });
    const db = fakeDb(sql => (sql.includes('resource_image_public_previews') ? [revoked] : []));
    await assert.rejects(
        () => assertPreviewPublic(db, String(revoked.public_token)),
        (error: unknown) => {
            assert.ok(error instanceof CollectorError);
            assert.equal(error.code, 'IMAGE_PREVIEW_REVOKED');
            return true;
        },
    );
});

test('M6 公开预览：使用关系被撤销后预览同样失效', async () => {
    const active = previewRow();
    const db = fakeDb(sql => {
        if (sql.includes('resource_image_public_previews')) return [active];
        if (sql.includes('resource_image_usages')) return [usageRow({ review_state: 'revoked' })];
        return [];
    });
    await assert.rejects(
        () => assertPreviewPublic(db, String(active.public_token)),
        (error: unknown) => (error as { code?: string }).code === 'IMAGE_PREVIEW_REVOKED',
    );
});

test('M6 公开预览：撤销动作把预览置为不可公开', async () => {
    const db = fakeDb((sql, params) => {
        if (!sql.includes('resource_image_public_previews')) return [];
        return [previewRow({
            state: 'revoked',
            authorized: false,
            revoked_by: params[1] ?? null,
            revocation_reason: params[2] ?? null,
        })];
    });
    const preview = await revokePublicPreview(db, '77777777-7777-4777-8777-777777777777', { reason: '投诉下架' });
    assert.equal(preview.state, 'revoked');
    assert.equal(preview.authorized, false);
    assert.equal(preview.revocationReason, '投诉下架');
});

test('M6 公开预览：非法令牌直接判不存在', async () => {
    const db = fakeDb(() => []);
    await assert.rejects(
        () => assertPreviewPublic(db, 'not-a-token'),
        (error: unknown) => (error as { code?: string }).code === 'IMAGE_PREVIEW_NOT_FOUND',
    );
});
