import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { Pool } from 'pg';
import { transaction } from '../../db/transaction.js';
import { queueNewTelegramShares } from './cloudSaveQueue.js';
import {
    claimParseJobs,
    commitParseOutcome,
    failParseJob,
    type ClaimedParseJob,
    type ParseOutcome,
    type ParseOutcomePart,
} from './rawRevisionService.js';

/**
 * M1 异步解析 Worker。
 *
 * 对应总方案 §5.2「事务提交后 ParseWorker 消费解析任务」与采集契约 §4.1～§4.3：
 *   领取（SKIP LOCKED + 租约回收） → 事务外计算全部片段 → 提交候选、A1 评估与应用水位。
 *
 * 约束：
 * - 计算阶段不持数据库行锁，网络访问与解析都在事务外完成；
 * - 计算只读取指定快照与受限证据，不以当前候选补造原输入；
 * - 失败按尝试次数退避重试，超过上限进入 dead，原始快照保留；
 * - 候选晋升、片段映射与应用水位推进由 commitParseOutcome 在一个短事务内完成。
 */

export const PARSE_WORKER_PARSER_VERSION = 'm1-resource-parser-v1';

export interface ParseWorkerOptions {
    /** 单轮最多领取的任务数。 */
    limit?: number;
    /** 解析租约时长，默认 60 秒。 */
    leaseDurationMs?: number;
    /** 解析轮询间隔，默认 3 秒。 */
    intervalMs?: number;
    /** 失败重试上限，超过进入 dead。 */
    maxAttempts?: number;
}

interface ParseInputRow {
    source_id: string;
    external_key: string;
    revision: number;
    payload: Record<string, unknown> | null;
    title: string | null;
    body: string | null;
    mapping_version: string | number | null;
    latest_raw_revision_id: string | null;
    subscription_id: string | null;
}

interface ResourceDraft {
    title: string;
    description: string | null;
    resourceType: string;
    category: string | null;
    tags: string[];
    releaseYear: number | null;
    resourceVersion: string | null;
    platform: string | null;
    coverUrl: string | null;
    confidence: number | null;
    sources: unknown[];
    normalizedData: Record<string, unknown>;
}

function text(value: unknown, maxLength = 2_000): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > maxLength) return null;
    return trimmed;
}

function numberOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 年份会写进候选表的 integer 列，越界值按缺失处理，避免整条解析任务失败。 */
function int4OrNull(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isInteger(value)) return null;
    return value >= -2_147_483_648 && value <= 2_147_483_647 ? value : null;
}

function stringList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean).slice(0, 64);
}

function canonical(value: unknown): string {
    if (value === null || value === undefined) return 'null';
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (typeof value === 'object') {
        const source = value as Record<string, unknown>;
        return `{${Object.keys(source).sort().map(key => `${JSON.stringify(key)}:${canonical(source[key])}`).join(',')}}`;
    }
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
    return JSON.stringify(value);
}

function digestOf(value: unknown): string {
    return `sha256:${createHash('sha256').update(canonical(value), 'utf8').digest('hex')}`;
}

/** 从采集负载中读取结构化资源条目；缺失时用标题与正文兜底出一条。 */
function draftResources(payload: Record<string, unknown> | null, title: string | null, body: string | null): ResourceDraft[] {
    const raw = payload?.resources;
    const entries = Array.isArray(raw) ? raw : [];
    if (!entries.length) {
        const fallbackTitle = text(title, 500) ?? text(body, 120) ?? '未命名资源';
        return [{
            title: fallbackTitle,
            description: body && body !== fallbackTitle ? text(body, 2_000_000) : null,
            resourceType: 'generic',
            category: null,
            tags: [],
            releaseYear: null,
            resourceVersion: null,
            platform: null,
            coverUrl: null,
            confidence: null,
            sources: [],
            normalizedData: {},
        }];
    }
    return entries.map(entry => {
        const record = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
        const draftTitle = text(record.title, 500) ?? text(record.name, 500) ?? '未命名资源';
        const normalized = record.normalizedData && typeof record.normalizedData === 'object'
            ? record.normalizedData as Record<string, unknown> : {};
        const sources = Array.isArray(record.sources) ? record.sources : [];
        return {
            title: draftTitle,
            description: text(record.description, 2_000_000),
            resourceType: text(record.resourceType, 100) ?? text(record.resource_type, 100) ?? 'generic',
            category: text(record.category, 200),
            tags: stringList(record.tags),
            releaseYear: int4OrNull(record.releaseYear ?? record.release_year),
            resourceVersion: text(record.resourceVersion ?? record.resource_version, 200),
            platform: text(record.platform, 200),
            coverUrl: text(record.coverUrl ?? record.cover_url, 2_000),
            confidence: numberOrNull(record.confidence),
            sources,
            normalizedData: { ...normalized, ...(sources.length ? { sources } : {}) },
        };
    });
}

/** 读取解析输入：指定修订的不可变快照 + 消息头 + 来源订阅信息。 */
async function loadParseInput(db: Pool, job: ClaimedParseJob): Promise<ParseInputRow> {
    const result = await db.query<ParseInputRow>(
        `SELECT r.source_id, r.external_key, r.revision, s.payload, s.title, s.body,
                h.mapping_version, h.latest_raw_revision_id,
                source.config->>'subscriptionId' AS subscription_id
           FROM resource_raw_revisions r
           JOIN resource_raw_snapshots s ON s.id = r.snapshot_id
           LEFT JOIN resource_raw_heads h ON h.source_id = r.source_id AND h.external_key = r.external_key
           JOIN resource_sources source ON source.id = r.source_id
          WHERE r.id = $1::uuid`,
        [job.rawRevisionId],
    );
    const row = result.rows[0];
    if (!row) throw new Error('解析输入修订不存在');
    return row;
}

interface ExistingCandidate {
    id: string;
    review_version: string | number;
    locked_fields: unknown;
}

/**
 * 计算解析结果：拆条、片段摘要与候选映射。
 * 该函数不写库，可在事务外安全执行。
 */
async function computeOutcome(
    db: Pool,
    job: ClaimedParseJob,
    input: ParseInputRow,
): Promise<{ outcome: ParseOutcome; parts: ParseOutcomePart[] }> {
    const drafts = draftResources(input.payload, input.title, input.body);
    const telegram = (input.payload?.telegram && typeof input.payload.telegram === 'object')
        ? input.payload.telegram as Record<string, unknown> : null;
    const messageId = numberOrNull(telegram?.messageId);
    const parts: ParseOutcomePart[] = [];

    for (const [index, draft] of drafts.entries()) {
        const partKey = `${job.externalKey}:${index}`;
        const partDigest = digestOf({
            title: draft.title,
            description: draft.description,
            resourceType: draft.resourceType,
            category: draft.category,
            tags: draft.tags,
            releaseYear: draft.releaseYear,
            resourceVersion: draft.resourceVersion,
            platform: draft.platform,
            coverUrl: draft.coverUrl,
        });
        const existing = await db.query<ExistingCandidate>(
            `SELECT id, review_version, locked_fields FROM resource_candidates
              WHERE source_id = $1::uuid AND external_key = $2`,
            [job.sourceId, partKey],
        );
        const candidate = existing.rows[0];
        // 归一化数据沿用采集负载中的形状，接管前后候选指纹保持稳定。
        const normalizedData = { ...draft.normalizedData };
        parts.push({
            partKey,
            partIndex: index,
            candidateExternalKey: partKey,
            candidateId: candidate?.id ?? null,
            partDigest,
            mappingState: candidate ? 'matched' : 'created',
            title: draft.title,
            description: draft.description,
            resourceType: draft.resourceType,
            category: draft.category,
            tags: draft.tags,
            releaseYear: draft.releaseYear,
            resourceVersion: draft.resourceVersion,
            platform: draft.platform,
            coverUrl: draft.coverUrl,
            confidence: draft.confidence,
            normalizedData,
            reviewVersion: candidate ? Number(candidate.review_version ?? 0) : null,
            lockedFields: candidate ? (candidate.locked_fields as string[] | null) : null,
            automation: input.subscription_id && messageId !== null
                ? { subscriptionId: input.subscription_id, messageId, partIndex: index }
                : null,
        });
    }

    return {
        outcome: {
            outputDigest: digestOf(parts.map(part => ({ partKey: part.partKey, partDigest: part.partDigest }))),
            observedMappingVersion: input.mapping_version === null ? null : Number(input.mapping_version),
            parts,
        },
        parts,
    };
}

/**
 * 新候选的网盘转存排队必须在解析事务之外执行：
 * 采集契约 §4.3 明确解析事务不得调用 queueNewTelegramShares、真实网盘或 Halo。
 */
async function queueTelegramShares(db: Pool, job: ClaimedParseJob, candidateIds: string[]): Promise<void> {
    if (!candidateIds.length) return;
    for (const candidateId of candidateIds) {
        const row = await db.query<{
            source_id: string;
            title: string;
            status: string;
            sources: unknown;
        }>(
            `SELECT source_id, title, status, normalized_data->'sources' AS sources
               FROM resource_candidates WHERE id = $1::uuid`,
            [candidateId],
        );
        const candidate = row.rows[0];
        if (!candidate) continue;
        const sources = Array.isArray(candidate.sources) ? candidate.sources : [];
        if (!sources.length) continue;
        await transaction(db, client => queueNewTelegramShares(client, candidate.source_id, {
            id: candidateId,
            title: candidate.title,
            status: candidate.status,
            sources,
        }));
    }
}

export interface ParseRunSummary {
    claimed: number;
    succeeded: number;
    failed: number;
    superseded: number;
    createdCandidates: string[];
    changedCandidates: string[];
    errors: Array<{ jobId: string; code: string; message: string }>;
}

/**
 * 执行一轮解析：领取 → 计算 → 提交。
 * 单个任务失败不影响其他任务，失败原因落在解析任务行上。
 */
export async function runParseOnce(db: Pool, options: ParseWorkerOptions = {}): Promise<ParseRunSummary> {
    const summary: ParseRunSummary = {
        claimed: 0, succeeded: 0, failed: 0, superseded: 0,
        createdCandidates: [], changedCandidates: [], errors: [],
    };
    const jobs = await claimParseJobs(db, {
        limit: options.limit ?? 5,
        leaseDurationMs: options.leaseDurationMs,
    });
    summary.claimed = jobs.length;
    for (const job of jobs) {
        try {
            const input = await loadParseInput(db, job);
            const { outcome, parts } = await computeOutcome(db, job, input);
            const committed = await commitParseOutcome(db, {
                jobId: job.id,
                leaseToken: job.leaseToken,
                executionGeneration: job.executionGeneration,
                outcome,
            });
            if (committed.outcome === 'succeeded') {
                summary.succeeded += 1;
                const receipt = committed.receipt as {
                    createdCandidates?: string[];
                    changedCandidates?: string[];
                };
                for (const id of receipt.createdCandidates ?? []) summary.createdCandidates.push(id);
                for (const id of receipt.changedCandidates ?? []) summary.changedCandidates.push(id);
                const created = parts
                    .filter(part => part.mappingState === 'created' && part.candidateId)
                    .map(part => part.candidateId as string);
                await queueTelegramShares(db, job, created).catch(error => {
                    summary.errors.push({
                        jobId: job.id,
                        code: 'SHARE_QUEUE_FAILED',
                        message: error instanceof Error ? error.message : String(error),
                    });
                });
            } else if (committed.outcome === 'superseded') {
                summary.superseded += 1;
            }
        } catch (error) {
            summary.failed += 1;
            const code = error instanceof Error && 'code' in error
                ? String((error as { code?: unknown }).code ?? 'PARSE_FAILED') : 'PARSE_FAILED';
            const message = error instanceof Error ? error.message : String(error);
            summary.errors.push({ jobId: job.id, code, message });
            await failParseJob(db, {
                jobId: job.id,
                leaseToken: job.leaseToken,
                executionGeneration: job.executionGeneration,
                errorCode: code,
                errorMessage: message,
                maxAttempts: options.maxAttempts,
            }).catch(() => undefined);
        }
    }
    return summary;
}

/**
 * 启动解析 Worker：按固定间隔消费解析任务。
 * 崩溃后由租约过期回收，重试幂等（同一候选指纹吸收重复解析）。
 */
export function startParseWorker(db: Pool, options: ParseWorkerOptions = {}) {
    const controller = new AbortController();
    const { signal } = controller;
    const intervalMs = options.intervalMs ?? 3_000;
    let running: Promise<void> | undefined;

    async function loop(): Promise<void> {
        while (!signal.aborted) {
            try {
                running = runParseOnce(db, options).then(() => undefined).catch(error => {
                    console.error('解析任务执行异常:', error instanceof Error ? error.message : String(error));
                }).finally(() => { running = undefined; });
                await running;
            } catch {
                // 循环本身不退出，等下一轮。
            }
            if (!signal.aborted) await wait(intervalMs, undefined, { signal, ref: false }).catch(() => undefined);
        }
    }

    const worker = loop();
    return {
        async stop() {
            controller.abort();
            await worker;
            await running?.catch(() => undefined);
        },
    };
}
