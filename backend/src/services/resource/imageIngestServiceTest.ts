import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import { AI_PROMPT_VERSION, AI_SCHEMA_VERSION } from './aiSchemas.js';
import { DEFAULT_AI_CONFIG } from './aiConfigService.js';
import {
    IMAGE_ANALYSIS_MODEL_VERSION,
    buildMediaRefKey,
    computeImageAnalysisInputHash,
    computeImageReuseScopeHash,
    ingestImages,
    isImageMediaKind,
    mapMediaRoleToImageRole,
    normalizeMediaEntry,
    resolveDeclaredExtension,
    type ImageIngestDb,
    type ImageIngestRegistry,
    type RegisterImageAnalysisInput,
} from './imageIngestService.js';
import { preprocessImage } from './imagePreprocessService.js';
import { CollectorError } from './adapters/collectorTypes.js';
import type {
    ImageBlobRecord,
    ImageUsageRecord,
    RegisterImageBlobInput,
    RegisterImageUsageInput,
} from './imageAssetService.js';

/**
 * M6 图片入库单元验收（不依赖数据库）。
 *
 * 覆盖：角色映射、受控字节解析、伪造扩展名、超像素预算、损坏图片、非图片魔数、
 * 幂等重复入库、并发唯一约束兜底、失败隔离（一张坏图不影响同批好图）、
 * 视觉分析登记（版本常量取自 M5，摘要覆盖原图/派生图/预处理版本与授权范围）。
 */

const SOURCE_ID = '11111111-1111-4111-8111-111111111111';

async function pngBytes(width: number, height: number): Promise<Buffer> {
    return sharp({
        create: { width, height, channels: 3, background: { r: 12, g: 140, b: 200 } },
    }).png().toBuffer();
}

function sha256(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
}

/** 只回答「来源类型」与「AI 配置」的最小数据库桩。 */
const fakeDb = {
    async query(text: string) {
        if (text.includes('FROM resource_sources')) return { rows: [{ kind: 'manual' }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
    },
} as unknown as ImageIngestDb;

/** 内存登记表：模拟 sha256 复用与 (source_id, media_ref) 唯一约束。 */
class MemoryRegistry implements ImageIngestRegistry {
    readonly blobs = new Map<string, ImageBlobRecord>();
    readonly usages = new Map<string, ImageUsageRecord>();
    readonly analyses: Array<RegisterImageAnalysisInput & { id: string }> = [];
    private readonly analysisKeys = new Map<string, string>();
    private sequence = 0;

    async registerBlob(input: RegisterImageBlobInput): Promise<ImageBlobRecord> {
        const existing = this.blobs.get(input.sha256);
        if (existing) return existing;
        this.sequence += 1;
        const record = {
            id: `00000000-0000-4000-8000-${String(this.sequence).padStart(12, '0')}`,
            sha256: input.sha256,
            width: input.width ?? null,
            height: input.height ?? null,
            format: input.format ?? null,
            mimeType: input.mimeType ?? null,
            sizeBytes: input.sizeBytes ?? null,
            phash: input.phash ?? null,
            phashVersion: input.phashVersion ?? null,
            preprocessVersion: input.preprocessVersion ?? null,
            preprocessState: input.preprocessState ?? 'ready',
            state: input.state ?? 'ready',
            fileId: input.fileId ?? null,
            thumbnailFileId: input.thumbnailFileId ?? null,
            relativePath: input.relativePath ?? null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };
        this.blobs.set(input.sha256, record);
        return record;
    }

    async registerUsage(input: RegisterImageUsageInput): Promise<ImageUsageRecord> {
        const key = `${input.sourceId}|${input.mediaRef ?? ''}`;
        if (input.mediaRef && this.usages.has(key)) {
            const error = new Error('duplicate key value violates unique constraint') as Error & { code?: string };
            error.code = '23505';
            throw error;
        }
        this.sequence += 1;
        const record: ImageUsageRecord = {
            id: `10000000-0000-4000-8000-${String(this.sequence).padStart(12, '0')}`,
            imageId: input.imageId,
            sourceId: input.sourceId ?? null,
            sourceRevisionId: input.sourceRevisionId ?? null,
            candidateId: input.candidateId ?? null,
            editionId: input.editionId ?? null,
            assetId: input.assetId ?? null,
            origin: input.origin,
            imageRole: input.imageRole ?? 'UNKNOWN',
            groupKey: input.groupKey ?? null,
            sortOrder: input.sortOrder ?? null,
            authorizationScope: input.authorizationScope ?? {},
            reviewState: input.reviewState ?? 'pending',
            approvedAnalysisId: null,
            reviewVersion: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };
        this.usages.set(key, record);
        return record;
    }

    async findUsageByMediaRef(sourceId: string, mediaRef: string): Promise<ImageUsageRecord | null> {
        return this.usages.get(`${sourceId}|${mediaRef}`) ?? null;
    }

    async registerAnalysis(input: RegisterImageAnalysisInput): Promise<{ id: string; created: boolean }> {
        const key = [input.imageId, input.model, input.modelVersion, input.inputHash, input.reuseScopeHash,
            input.promptVersion, input.schemaVersion, input.taxonomyVersion, input.analysisVersion].join('|');
        const existing = this.analysisKeys.get(key);
        if (existing) return { id: existing, created: false };
        this.sequence += 1;
        const id = `20000000-0000-4000-8000-${String(this.sequence).padStart(12, '0')}`;
        this.analysisKeys.set(key, id);
        this.analyses.push({ ...input, id });
        return { id, created: true };
    }
}

/** 字节读取器：按引用返回预置字节。 */
function loaderFor(files: Record<string, Buffer>) {
    return async (media: { ref?: string | null }) => {
        const ref = String(media.ref ?? '');
        const buffer = files[ref];
        if (!buffer) {
            throw new CollectorError('受控引用不存在', 404, 'IMAGE_FILE_NOT_FOUND');
        }
        return { buffer, fileId: null, relativePath: null, mediaRef: ref };
    };
}

test('M6 图片入库：媒体角色映射到合法图片角色', () => {
    assert.equal(mapMediaRoleToImageRole('cover'), 'COVER');
    assert.equal(mapMediaRoleToImageRole('POSTER'), 'POSTER');
    assert.equal(mapMediaRoleToImageRole('still'), 'STILL');
    assert.equal(mapMediaRoleToImageRole('screen-shot'), 'SCREENSHOT');
    assert.equal(mapMediaRoleToImageRole('gallery'), 'GALLERY');
    assert.equal(mapMediaRoleToImageRole('wallpaper'), 'WALLPAPER');
    assert.equal(mapMediaRoleToImageRole('material'), 'MATERIAL');
    assert.equal(mapMediaRoleToImageRole('ad'), 'AD');
    assert.equal(mapMediaRoleToImageRole('other'), 'OTHER');
    assert.equal(mapMediaRoleToImageRole('不存在的角色'), 'UNKNOWN');
    assert.equal(mapMediaRoleToImageRole(null), 'UNKNOWN');
    assert.equal(mapMediaRoleToImageRole(undefined), 'UNKNOWN');

    assert.equal(isImageMediaKind('image'), true);
    assert.equal(isImageMediaKind('cover'), true);
    assert.equal(isImageMediaKind(undefined), true);
    assert.equal(isImageMediaKind('video'), false);
    assert.equal(isImageMediaKind('audio'), false);
});

test('M6 图片入库：扩展名只对已知图片扩展名生效，远端引用不落原始地址', () => {
    assert.equal(resolveDeclaredExtension('cover.png'), 'png');
    assert.equal(resolveDeclaredExtension('a/b/photo.JPEG'), 'jpeg');
    assert.equal(resolveDeclaredExtension('payload.bin'), null);
    assert.equal(resolveDeclaredExtension('no-extension'), null);
    assert.equal(resolveDeclaredExtension('https://example.com/a.png'), null);

    assert.equal(buildMediaRefKey({ ref: 'file-1' }), 'file-1');
    assert.match(String(buildMediaRefKey({ ref: 'https://example.com/a.png?token=secret' })), /^url:[0-9a-f]{64}$/);
    assert.equal(buildMediaRefKey({ sha256: 'a'.repeat(64) }), `sha256:${'a'.repeat(64)}`);
    assert.equal(buildMediaRefKey({}), null);
    assert.equal(normalizeMediaEntry('abc.png')?.ref, 'abc.png');
    assert.equal(normalizeMediaEntry({}), null);
});

test('M6 图片入库：伪造扩展名（zip 冒充 png）被拒，且不产生使用关系', async () => {
    const registry = new MemoryRegistry();
    const zip = Buffer.from('PK zip-not-an-image', 'latin1');
    const result = await ingestImages({
        db: fakeDb,
        sourceId: SOURCE_ID,
        registry,
        loadBytes: loaderFor({ 'fake.png': zip }),
        media: [{ ref: 'fake.png', role: 'cover' }],
    });

    assert.equal(result.items.length, 0);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].code, 'IMAGE_FORMAT_MISMATCH');
    assert.equal(result.failures[0].stage, 'preprocess');
    assert.equal(registry.usages.size, 0);
    assert.equal(registry.blobs.size, 0);
});

test('M6 图片入库：超像素预算被拒，且不产生使用关系', async () => {
    const registry = new MemoryRegistry();
    const bytes = await pngBytes(40, 40);
    const result = await ingestImages({
        db: fakeDb,
        sourceId: SOURCE_ID,
        registry,
        loadBytes: loaderFor({ 'big.png': bytes }),
        preprocessOptions: { maxPixels: 100 },
        media: [{ ref: 'big.png' }],
    });

    assert.equal(result.items.length, 0);
    assert.equal(result.failures[0].code, 'IMAGE_PIXEL_BUDGET_EXCEEDED');
    assert.equal(registry.usages.size, 0);
});

test('M6 图片入库：损坏图片进入隔离，绝不登记为 approved', async () => {
    const registry = new MemoryRegistry();
    const broken = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from('这不是有效的 PNG 数据', 'utf8'),
    ]);
    const result = await ingestImages({
        db: fakeDb,
        sourceId: SOURCE_ID,
        registry,
        loadBytes: loaderFor({ 'broken.png': broken }),
        media: [{ ref: 'broken.png' }],
    });

    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].state, 'quarantined');
    assert.equal(result.items[0].reviewState, 'quarantined');
    assert.notEqual(result.items[0].reviewState, 'approved');
    assert.equal(result.failures[0].code, 'IMAGE_QUARANTINED');
    assert.equal(registry.usages.size, 1);
    assert.equal([...registry.usages.values()][0].reviewState, 'quarantined');
    assert.equal(registry.analyses.length, 0, '隔离图片不登记视觉分析');
});

test('M6 图片入库：非图片魔数被拒（无扩展名时给出稳定错误码）', async () => {
    const registry = new MemoryRegistry();
    const text = Buffer.from('just plain text, not an image', 'utf8');
    const result = await ingestImages({
        db: fakeDb,
        sourceId: SOURCE_ID,
        registry,
        loadBytes: loaderFor({ 'note.txt': text }),
        media: [{ ref: 'note.txt' }],
    });

    assert.equal(result.items.length, 0);
    assert.equal(result.failures[0].code, 'IMAGE_FORMAT_UNSUPPORTED');
    assert.equal(registry.usages.size, 0);
});

test('M6 图片入库：同一来源同一媒体引用重复入库只保留一条使用关系', async () => {
    const registry = new MemoryRegistry();
    const bytes = await pngBytes(32, 24);
    const input = {
        db: fakeDb,
        sourceId: SOURCE_ID,
        registry,
        loadBytes: loaderFor({ 'a.png': bytes }),
        media: [{ ref: 'a.png', role: 'gallery' }],
    };

    const first = await ingestImages(input);
    const second = await ingestImages(input);

    assert.equal(first.summary.usagesCreated, 1);
    assert.equal(first.summary.usagesReused, 0);
    assert.equal(second.summary.usagesCreated, 0);
    assert.equal(second.summary.usagesReused, 1);
    assert.equal(second.items[0].reused, true);
    assert.equal(registry.usages.size, 1);
    assert.equal(registry.blobs.size, 1, '同一内容只存一份物理内容');
    assert.equal(registry.analyses.length, 1, '视觉分析按版本键幂等');
    assert.equal(second.summary.analysesCreated, 0);
});

test('M6 图片入库：并发重复入库撞唯一约束时复用既有使用关系', async () => {
    const registry = new MemoryRegistry();
    const bytes = await pngBytes(16, 16);
    // 模拟并发：另一个写入者已经落库，但本进程的先查后写读到陈旧快照。
    await registry.registerUsage({
        imageId: '00000000-0000-4000-8000-999999999999',
        sourceId: SOURCE_ID,
        origin: 'manual',
        imageRole: 'GALLERY',
        mediaRef: 'race.png',
    });
    let staleRead = true;
    registry.findUsageByMediaRef = async (sourceId: string, mediaRef: string) => {
        if (staleRead) {
            staleRead = false;
            return null;
        }
        return registry.usages.get(`${sourceId}|${mediaRef}`) ?? null;
    };

    const result = await ingestImages({
        db: fakeDb,
        sourceId: SOURCE_ID,
        registry,
        loadBytes: loaderFor({ 'race.png': bytes }),
        media: [{ ref: 'race.png' }],
    });

    assert.equal(result.failures.length, 0);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].reused, true);
    assert.equal(registry.usages.size, 1);
});

test('M6 图片入库：失败隔离——一张坏图不影响同批好图', async () => {
    const registry = new MemoryRegistry();
    const good = await pngBytes(24, 24);
    const zip = Buffer.from('PK not-an-image', 'latin1');
    const result = await ingestImages({
        db: fakeDb,
        sourceId: SOURCE_ID,
        registry,
        loadBytes: loaderFor({ 'good-1.png': good, 'bad.png': zip, 'good-2.png': good }),
        media: [{ ref: 'good-1.png', role: 'cover' }, { ref: 'bad.png' }, { ref: 'good-2.png', role: 'gallery' }],
    });

    assert.equal(result.summary.registered, 2);
    assert.equal(result.summary.failed, 1);
    assert.equal(result.items.length, 2);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].mediaRef, 'bad.png');
    assert.equal(registry.usages.size, 2);
    assert.ok([...registry.usages.values()].every(usage => usage.reviewState === 'pending'));
    assert.ok([...registry.usages.values()].every(usage => usage.reviewState !== 'approved'));
});

test('M6 图片入库：视觉分析版本常量取自 M5，摘要覆盖原图/派生图/授权范围', async () => {
    const registry = new MemoryRegistry();
    const bytes = await pngBytes(20, 20);
    const scope = { publicDisplay: false };
    const result = await ingestImages({
        db: fakeDb,
        sourceId: SOURCE_ID,
        registry,
        loadBytes: loaderFor({ 'a.png': bytes }),
        authorizationScope: scope,
        media: [{ ref: 'a.png' }],
    });

    assert.equal(result.items[0].analysisId, registry.analyses[0].id);
    const analysis = registry.analyses[0];
    assert.equal(analysis.model, DEFAULT_AI_CONFIG.visionModel);
    assert.equal(analysis.modelVersion, IMAGE_ANALYSIS_MODEL_VERSION);
    assert.equal(analysis.promptVersion, AI_PROMPT_VERSION);
    assert.equal(analysis.schemaVersion, AI_SCHEMA_VERSION);
    assert.equal(analysis.taxonomyVersion, DEFAULT_AI_CONFIG.taxonomyVersion);
    assert.equal(analysis.analysisVersion, 1);

    // input_hash 覆盖「原图 sha256 + 派生图 sha256 + 预处理版本」。
    const preprocessed = await preprocessImage(bytes);
    assert.equal(
        analysis.inputHash,
        computeImageAnalysisInputHash(preprocessed.sha256, preprocessed.derivative?.sha256 ?? null, preprocessed.preprocessVersion),
    );
    // reuse_scope_hash 覆盖授权范围。
    assert.equal(analysis.reuseScopeHash, computeImageReuseScopeHash(scope));
    assert.notEqual(analysis.reuseScopeHash, computeImageReuseScopeHash({ publicDisplay: true }));
});

test('M6 图片入库：非图片媒体类别被跳过，不算失败', async () => {
    const registry = new MemoryRegistry();
    const result = await ingestImages({
        db: fakeDb,
        sourceId: SOURCE_ID,
        registry,
        loadBytes: loaderFor({ 'clip.mp4': Buffer.from('video') }),
        media: [{ ref: 'clip.mp4', kind: 'video' }],
    });

    assert.equal(result.summary.skipped, 1);
    assert.equal(result.summary.failed, 0);
    assert.equal(result.skipped[0].code, 'IMAGE_MEDIA_NOT_IMAGE');
    assert.equal(registry.usages.size, 0);
});

test('M6 图片入库：受控引用无法解析时明确失败并给出稳定错误码', async () => {
    const registry = new MemoryRegistry();
    const result = await ingestImages({
        db: fakeDb,
        sourceId: SOURCE_ID,
        registry,
        loadBytes: loaderFor({}),
        media: [{ ref: 'missing.png' }],
    });

    assert.equal(result.items.length, 0);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].code, 'IMAGE_FILE_NOT_FOUND');
    assert.equal(result.failures[0].stage, 'resolve');
});
