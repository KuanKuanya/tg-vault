import type { Pool } from 'pg';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';
import {
    readAiConfig,
    readAiPausedState,
    readAiSourceSettings,
    writeAiPausedState,
    type AiConfig,
    type AiTask,
} from './aiConfigService.js';
import { buildAiCacheKey, readAiCache, writeAiCache } from './aiCacheService.js';
import {
    claimNextAiJob,
    computeAiTargetRevision,
    loadAiTargetRevision,
    markAiJobCancelled,
    markAiJobFailed,
    markAiJobSucceeded,
    markAiJobSuperseded,
    type AiJobRecord,
} from './aiJobService.js';
import {
    countAiJobsToday,
    evaluateAiSendConditions,
    loadAiCategoryWhitelist,
    loadAiPolicySnapshot,
    loadAiTargetContext,
} from './aiPolicyGate.js';
import { buildAiMessages, buildAiRepairMessages, AI_PROMPT_VERSION } from './aiPrompts.js';
import { AiProviderError, callOllamaChat, checkOllamaHealth } from './aiProviderService.js';
import { AI_SCHEMA_VERSION, validateAiOutput, type AiValidatedOutput } from './aiSchemas.js';
import { insertAiSuggestions, markAiSuggestionsStale } from './aiSuggestionService.js';
import { assertBudgetAvailable } from './costAccountingService.js';
import { recordAiInferenceCost } from './costRateService.js';
import {
    applyImageAnalysisOutput,
    loadImageAnalysisBytes,
    markImageAnalysisFailed,
    parseImageAnalysisSnapshot,
    type ImageAnalysisOutput,
} from './imageAnalysisService.js';
import type { AiInput } from './aiRedactionService.js';

/**
 * M5 AI 辅助内容理解：AI 任务管理器（总方案 §13.3、§13.6）。
 *
 * 关键行为：
 * - `enabled=false` 时**零外部请求**：不入队、不领取、不调用模型；
 * - 领取用 `FOR UPDATE SKIP LOCKED` + 租约；**模型调用在数据库事务之外**，
 *   写结果时才开短事务；
 * - 发送前二次校验发送条件：授权撤销/过期、来源暂停、目标冻结 → 任务取消或 superseded，
 *   绝不发送，也绝不把缓存结果当作当前授权继续应用；
 * - 连续连接失败/超时触发熔断，熔断期间暂停领取新任务；
 * - 目标在模型返回后发生变化 → 结果保留供查看，但建议标记 `stale`，不允许采纳。
 */

/** 管理器句柄。 */
export type AiManagerDb = Pick<Pool, 'query' | 'connect'>;

/** 熔断状态。 */
export interface AiCircuitState {
    state: 'closed' | 'open';
    consecutiveFailures: number;
    openedAt: string | null;
    retryAt: string | null;
}

/** 单次执行结果。 */
export interface AiTickResult {
    outcome: 'skipped' | 'idle' | 'succeeded' | 'failed' | 'cancelled' | 'superseded';
    reason: string;
    jobId?: string;
    cacheHit?: boolean;
    repairUsed?: boolean;
}

/** 管理器选项。 */
export interface AiManagerOptions {
    database?: AiManagerDb;
    fetchImpl?: typeof fetch;
    intervalMs?: number;
    /** 熔断阈值（连续失败次数）。 */
    circuitThreshold?: number;
    /** 熔断冷却时长。 */
    circuitCooldownMs?: number;
    logger?: (message: string) => void;
    now?: () => Date;
}

/** 从任务快照还原脱敏输入。 */
function restoreAiInput(snapshot: Record<string, unknown> | null): AiInput | null {
    if (!snapshot) return null;
    const lines = Array.isArray(snapshot.lines) ? snapshot.lines.map(item => String(item)) : [];
    const text = typeof snapshot.text === 'string' ? snapshot.text : '';
    const inputHash = typeof snapshot.inputHash === 'string' ? snapshot.inputHash : '';
    if (!lines.length || !text || !inputHash) return null;
    return {
        lines,
        text,
        inputHash,
        truncated: snapshot.truncated === true,
        totalLines: Number(snapshot.totalLines ?? lines.length),
        includedLines: lines.length,
        redactionVersion: String(snapshot.redactionVersion ?? ''),
    };
}

/**
 * 允许「修复重试」的错误码。
 *
 * 结构不合法（AI_OUTPUT_SCHEMA_INVALID）与证据不合格（AI_EVIDENCE_MISMATCH）
 * 都属于「模型能靠一次带错误摘要的重问改好」的情形：前者是字段/类型不对，
 * 后者是引用没落在原文上。其余错误（配置、超时、不可达）不做重问，直接按可重试性处理。
 */
const REPAIRABLE_OUTPUT_CODES = new Set(['AI_OUTPUT_SCHEMA_INVALID', 'AI_EVIDENCE_MISMATCH']);

/** 计算错误摘要（只含结构信息，不含原文）。 */
function summarizeError(error: unknown): string {
    if (error instanceof AiProviderError) return `${error.code}: ${error.message}`;
    if (error && typeof error === 'object' && 'code' in error) {
        const code = String((error as { code: unknown }).code);
        const details = (error as { details?: { issues?: Array<{ path?: string; code?: string }>; fields?: string[] } }).details;
        const issues = Array.isArray(details?.issues)
            ? details!.issues!.map(issue => `${issue.path ?? ''}:${issue.code ?? ''}`).join(',')
            : '';
        const fields = Array.isArray(details?.fields) && details!.fields!.length
            ? details!.fields!.join(',')
            : '';
        if (issues) return `${code}: ${issues}`;
        if (fields) return `${code}: ${fields}`;
        return code;
    }
    return 'AI_OUTPUT_FORMAT_INVALID';
}

export class AiManager {
    private readonly database: AiManagerDb;
    private readonly fetchImpl: typeof fetch;
    private readonly intervalMs: number;
    private readonly circuitThreshold: number;
    private readonly circuitCooldownMs: number;
    private readonly logger: (message: string) => void;
    private readonly now: () => Date;
    private timer: NodeJS.Timeout | undefined;
    private running = false;
    private abortController: AbortController | undefined;
    private circuit: AiCircuitState = { state: 'closed', consecutiveFailures: 0, openedAt: null, retryAt: null };

    constructor(options: AiManagerOptions = {}) {
        this.database = options.database ?? pool;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.intervalMs = options.intervalMs ?? 5000;
        this.circuitThreshold = options.circuitThreshold ?? 3;
        this.circuitCooldownMs = options.circuitCooldownMs ?? 60_000;
        this.logger = options.logger ?? (() => undefined);
        this.now = options.now ?? (() => new Date());
    }

    /** 启动轮询。 */
    async start(): Promise<void> {
        if (this.timer) return;
        this.running = true;
        this.timer = setInterval(() => {
            void this.runOnce().catch(error => this.logger(`AI 轮询异常：${(error as Error).message}`));
        }, this.intervalMs);
        this.timer.unref?.();
    }

    /** 优雅停止：停止领取新任务并取消在飞请求。 */
    async stop(): Promise<void> {
        this.running = false;
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
        this.abortController?.abort();
    }

    /** 熔断状态（对外只读）。 */
    getCircuitState(): AiCircuitState {
        return { ...this.circuit };
    }

    /** 设置暂停状态（持久化，重启后仍然生效）。 */
    async setPaused(paused: boolean): Promise<boolean> {
        await writeAiPausedState(paused, this.database);
        return paused;
    }

    /** 读取暂停状态。 */
    async isPaused(): Promise<boolean> {
        return await readAiPausedState(this.database);
    }

    /** 记录一次连接类失败；连续失败达到阈值时熔断。 */
    private recordFailure(): void {
        this.circuit.consecutiveFailures += 1;
        if (this.circuit.consecutiveFailures >= this.circuitThreshold) {
            const openedAt = this.now();
            this.circuit = {
                state: 'open',
                consecutiveFailures: this.circuit.consecutiveFailures,
                openedAt: openedAt.toISOString(),
                retryAt: new Date(openedAt.getTime() + this.circuitCooldownMs).toISOString(),
            };
        }
    }

    /** 成功一次后复位熔断。 */
    private recordSuccess(): void {
        this.circuit = { state: 'closed', consecutiveFailures: 0, openedAt: null, retryAt: null };
    }

    /** 执行一轮：领取一条任务并处理。 */
    async runOnce(): Promise<AiTickResult> {
        const config = await readAiConfig(this.database);
        if (!config.enabled) return { outcome: 'skipped', reason: 'AI_GLOBAL_DISABLED' };
        if (await this.isPaused()) return { outcome: 'skipped', reason: 'AI_PAUSED' };
        if (this.circuit.state === 'open') {
            const retryAt = this.circuit.retryAt ? new Date(this.circuit.retryAt).getTime() : 0;
            if (this.now().getTime() < retryAt) return { outcome: 'skipped', reason: 'AI_CIRCUIT_OPEN' };
            this.circuit = { ...this.circuit, state: 'closed', consecutiveFailures: 0, openedAt: null, retryAt: null };
        }

        const job = await claimNextAiJob({ timeoutMs: config.timeoutMs }, this.database);
        if (!job) return { outcome: 'idle', reason: 'AI_NO_JOB' };
        return await this.processJob(job, config);
    }

    /** 处理一条已领取的任务。 */
    private async processJob(job: AiJobRecord, config: AiConfig): Promise<AiTickResult> {
        const target = await loadAiTargetContext(job.targetType, job.targetId, this.database);
        if (!target) {
            await markAiJobCancelled({ jobId: job.id, errorCode: 'AI_TARGET_NOT_FOUND', errorDetail: '目标不存在', leaseToken: job.leaseToken }, this.database);
            return { outcome: 'cancelled', reason: 'AI_TARGET_NOT_FOUND', jobId: job.id };
        }

        // 发送前二次校验：授权撤销/过期、来源暂停、目标冻结 → 不发送。
        const sourceSettings = (await readAiSourceSettings(this.database))[target.sourceId ?? ''];
        const policy = target.sourceId ? await loadAiPolicySnapshot(target.sourceId, this.database) : null;
        const decision = evaluateAiSendConditions({
            config,
            task: job.task,
            target,
            sourceSettings,
            policy,
            dailyUsage: await countAiJobsToday(this.database),
            now: this.now(),
        });
        if (!decision.allowed) {
            await markAiJobCancelled({ jobId: job.id, errorCode: decision.code, errorDetail: decision.reason, leaseToken: job.leaseToken }, this.database);
            return { outcome: 'cancelled', reason: decision.code, jobId: job.id };
        }

        // 预算闸门（P1-07）：模型推理是可暂停的写入路径，预算到限就不再发送。
        // 撤回、投诉下架、清理与对账路径不经过这里，不受预算影响。
        try {
            await assertBudgetAvailable(this.database, {
                scopeType: 'global',
                scopeKey: 'global',
                costKind: 'ai_inference',
                period: 'monthly',
            });
        } catch (error) {
            const code = (error as { code?: string })?.code ?? 'BUDGET_EXHAUSTED';
            await markAiJobCancelled({
                jobId: job.id,
                errorCode: code,
                errorDetail: error instanceof Error ? error.message : String(error),
                leaseToken: job.leaseToken,
            }, this.database);
            return { outcome: 'cancelled', reason: code, jobId: job.id };
        }

        // 目标在排队期间已经变化 → 过期任务，不发送。
        const currentRevision = await loadAiTargetRevision(job.targetType, job.targetId, this.database);
        if (currentRevision && currentRevision !== job.targetRevision) {
            await markAiJobSuperseded({
                jobId: job.id,
                errorCode: 'AI_TARGET_REVISION_CHANGED',
                errorDetail: '目标修订已变化，任务被取代',
                leaseToken: job.leaseToken,
            }, this.database);
            return { outcome: 'superseded', reason: 'AI_TARGET_REVISION_CHANGED', jobId: job.id };
        }

        const model = this.modelForTask(config, job.task);
        const health = await checkOllamaHealth({
            baseUrl: config.baseUrl,
            textModel: config.textModel,
            visionModel: config.visionModel,
            timeoutMs: Math.min(config.timeoutMs, 20_000),
            fetchImpl: this.fetchImpl,
        });
        if (!health.reachable) {
            this.recordFailure();
            await markAiJobFailed({
                jobId: job.id,
                attempts: job.attempts,
                maxAttempts: job.maxAttempts,
                retryable: true,
                errorCode: health.errorCode ?? 'AI_PROVIDER_UNREACHABLE',
                errorDetail: health.errorMessage ?? '无法连接 Ollama 服务',
                leaseToken: job.leaseToken,
            }, this.database);
            return { outcome: 'failed', reason: health.errorCode ?? 'AI_PROVIDER_UNREACHABLE', jobId: job.id };
        }
        const digest = health.models.find(item => item.name === model)?.digest
            ?? health.models.find(item => item.name.split(':')[0] === model.split(':')[0])?.digest;
        if (!digest) {
            await markAiJobFailed({
                jobId: job.id,
                attempts: job.attempts,
                maxAttempts: job.maxAttempts,
                retryable: false,
                errorCode: 'AI_MODEL_NOT_FOUND',
                errorDetail: 'Ollama 中不存在配置的模型',
                leaseToken: job.leaseToken,
            }, this.database);
            return { outcome: 'failed', reason: 'AI_MODEL_NOT_FOUND', jobId: job.id };
        }

        // 图片任务：输入是受控图片字节，结论回写分析记录（不走文本建议表）。
        if (job.task === 'image_analyze') {
            return await this.processImageJob(job, config, model, digest);
        }

        const reuseScope = sourceSettings?.reuseScope
            ?? (target.sourceId ? `source:${target.sourceId}` : `target:${job.targetType}:${job.targetId}`);
        const cacheParts = {
            modelDigest: digest,
            task: job.task,
            promptVersion: AI_PROMPT_VERSION,
            schemaVersion: AI_SCHEMA_VERSION,
            redactionVersion: config.redactionVersion,
            taxonomyVersion: config.taxonomyVersion,
            inputHash: job.inputHash,
            reuseScope,
        };
        const cacheKey = buildAiCacheKey(cacheParts);
        const cached = await readAiCache(cacheParts, this.database);

        const input = restoreAiInput(job.inputSnapshot);
        if (!input) {
            await markAiJobFailed({
                jobId: job.id,
                attempts: job.attempts,
                maxAttempts: job.maxAttempts,
                retryable: false,
                errorCode: 'AI_INPUT_SNAPSHOT_MISSING',
                errorDetail: '任务缺少脱敏输入快照',
                leaseToken: job.leaseToken,
            }, this.database);
            return { outcome: 'failed', reason: 'AI_INPUT_SNAPSHOT_MISSING', jobId: job.id };
        }

        const startedAt = Date.now();
        let validated: AiValidatedOutput | undefined;
        let repairUsed = false;
        let promptEvalCount: number | null = null;
        let evalCount: number | null = null;
        let cacheHit = false;
        // 分类白名单取候选表里已在用的分类（Halo 权威分类在站点侧，本仓库没有副本）。
        const allowedCategories = await loadAiCategoryWhitelist(this.database);

        try {
            if (cached) {
                cacheHit = true;
                validated = validateAiOutput(job.task, cached.payload, input, { allowedCategories });
            } else {
                const outcome = await this.runInference(job, config, model, input, allowedCategories);
                validated = outcome.validated;
                repairUsed = outcome.repairUsed;
                promptEvalCount = outcome.promptEvalCount;
                evalCount = outcome.evalCount;
            }
        } catch (error) {
            const providerError = error instanceof AiProviderError ? error : null;
            if (providerError && (providerError.code === 'AI_PROVIDER_TIMEOUT' || providerError.code === 'AI_PROVIDER_UNREACHABLE')) {
                this.recordFailure();
            } else if (!providerError) {
                this.recordSuccess();
            }
            const resolution = await markAiJobFailed({
                jobId: job.id,
                attempts: job.attempts,
                maxAttempts: job.maxAttempts,
                retryable: providerError?.retryable ?? false,
                errorCode: providerError?.code ?? (error as { code?: string })?.code ?? 'AI_VALIDATION_FAILED',
                errorDetail: providerError?.message ?? (error as Error)?.message ?? 'AI 校验失败',
                leaseToken: job.leaseToken,
            }, this.database);
            return { outcome: 'failed', reason: resolution.status, jobId: job.id };
        }

        this.recordSuccess();
        const durationMs = Date.now() - startedAt;

        // 短事务写结果与建议。
        await transaction(this.database, async (client) => {
            const settled = await markAiJobSucceeded({
                jobId: job.id,
                result: validated!.output,
                durationMs,
                promptEvalCount,
                evalCount,
                modelDigest: digest,
                leaseToken: job.leaseToken,
            }, client);
            // 租约已失效（被他人重领）：不得写入建议，避免同一任务出现两份结论。
            if (!settled) return;
            await insertAiSuggestions(client, {
                jobId: job.id,
                targetType: job.targetType,
                targetId: job.targetId,
                output: validated!.output,
                rejected: validated!.rejected,
                reviewVersion: null,
                leaseToken: job.leaseToken,
            });
        });

        if (!cacheHit) {
            await writeAiCache(cacheParts, validated.output, new Date(Date.now() + 7 * 24 * 3600 * 1000), this.database);
        }

        // P1-07：真实推理产生成本流水（幂等：同一任务只记一次）。
        await recordAiInferenceCost(this.database, {
            jobId: job.id,
            tokens: (promptEvalCount ?? 0) + (evalCount ?? 0),
            model,
        }).catch(error => {
            // 记账失败不推翻已经发生的推理，但必须留下明确日志，不能静默吞掉。
            this.logger(`AI 推理成本记账失败：${(error as Error).message}`);
        });

        // 完成二次检查：目标版本变了 → 结果保留供查看，但建议标记 stale。
        const revisionAfter = await loadAiTargetRevision(job.targetType, job.targetId, this.database);
        if (revisionAfter && revisionAfter !== currentRevision) {
            await markAiSuggestionsStale(job.id, this.database);
            return { outcome: 'succeeded', reason: 'AI_RESULT_STALE', jobId: job.id, cacheHit, repairUsed };
        }
        return { outcome: 'succeeded', reason: 'AI_OK', jobId: job.id, cacheHit, repairUsed };
    }

    /**
     * 处理图片视觉分析任务（真实推理 + 结果回写，P1-03）。
     *
     * 与文本任务的差异：
     * - 输入是**受控图片字节**（上传目录内的受控文件），不是脱敏文本行；
     * - 结论回写到 `resource_image_analyses`（state='succeeded' + 质量/标签/水印/NSFW/OCR），
     *   文本任务回写的是建议表；
     * - 推理失败时分析记录标记为 `failed`：只有成功结果才允许被采纳。
     *
     * 模型调用在事务之外；写回用短事务，并按租约令牌栅栏（与 P1-01 一致）。
     */
    private async processImageJob(
        job: AiJobRecord,
        config: AiConfig,
        model: string,
        digest: string,
    ): Promise<AiTickResult> {
        const snapshot = parseImageAnalysisSnapshot(job.inputSnapshot);
        if (!snapshot) {
            await markAiJobFailed({
                jobId: job.id,
                attempts: job.attempts,
                maxAttempts: job.maxAttempts,
                retryable: false,
                errorCode: 'AI_INPUT_SNAPSHOT_MISSING',
                errorDetail: '图片分析任务缺少受控图片快照',
                leaseToken: job.leaseToken,
            }, this.database);
            return { outcome: 'failed', reason: 'AI_INPUT_SNAPSHOT_MISSING', jobId: job.id };
        }

        const input: AiInput = {
            lines: ['受控图片（1 张）'],
            text: '受控图片（1 张）',
            inputHash: job.inputHash,
            truncated: false,
            totalLines: 1,
            includedLines: 1,
            redactionVersion: config.redactionVersion,
        };

        const cacheParts = {
            modelDigest: digest,
            task: job.task,
            promptVersion: AI_PROMPT_VERSION,
            schemaVersion: AI_SCHEMA_VERSION,
            redactionVersion: config.redactionVersion,
            taxonomyVersion: config.taxonomyVersion,
            inputHash: job.inputHash,
            reuseScope: `image:${snapshot.imageId}`,
        };
        const cacheKey = buildAiCacheKey(cacheParts);
        const cached = await readAiCache(cacheParts, this.database);

        const startedAt = Date.now();
        let validated: AiValidatedOutput | undefined;
        let repairUsed = false;
        let cacheHit = false;
        let promptEvalCount: number | null = null;
        let evalCount: number | null = null;
        try {
            if (cached) {
                cacheHit = true;
                validated = validateAiOutput(job.task, cached.payload, input, {
                    allowedCategories: await loadAiCategoryWhitelist(this.database),
                });
            } else {
                // 受控字节读取失败时不发请求：没有图片就没有推理。
                let buffer: Buffer;
                try {
                    buffer = await loadImageAnalysisBytes(this.database, snapshot);
                } catch (error) {
                    const code = (error as { code?: string })?.code ?? 'IMAGE_BYTES_UNAVAILABLE';
                    await markImageAnalysisFailed(this.database, snapshot.analysisId);
                    await markAiJobFailed({
                        jobId: job.id,
                        attempts: job.attempts,
                        maxAttempts: job.maxAttempts,
                        retryable: false,
                        errorCode: code,
                        errorDetail: error instanceof Error ? error.message : String(error),
                        leaseToken: job.leaseToken,
                    }, this.database);
                    return { outcome: 'failed', reason: code, jobId: job.id };
                }

                const messages = buildAiMessages(job.task, input, { images: 1 });
                const first = await callOllamaChat({
                    baseUrl: config.baseUrl,
                    model,
                    messages,
                    timeoutMs: config.timeoutMs,
                    temperature: config.temperature,
                    maxOutputTokens: config.maxOutputTokens,
                    numCtx: config.numCtx,
                    keepAlive: config.keepAlive,
                    task: job.task,
                    images: [buffer.toString('base64')],
                    fetchImpl: this.fetchImpl,
                    signal: this.abortController?.signal,
                });
                const allowedCategories = await loadAiCategoryWhitelist(this.database);
                promptEvalCount = first.promptEvalCount;
                evalCount = first.evalCount;
                try {
                    validated = this.parseAndValidate(job.task, first.content, input, allowedCategories);
                } catch (error) {
                    const code = (error as { code?: string })?.code;
                    if (!REPAIRABLE_OUTPUT_CODES.has(code ?? '')) throw error;
                    const repairMessages = buildAiRepairMessages(job.task, input, summarizeError(error), { images: 1 });
                    const repair = await callOllamaChat({
                        baseUrl: config.baseUrl,
                        model,
                        messages: repairMessages,
                        timeoutMs: config.timeoutMs,
                        temperature: config.temperature,
                        maxOutputTokens: config.maxOutputTokens,
                        numCtx: config.numCtx,
                        keepAlive: config.keepAlive,
                        task: job.task,
                        images: [buffer.toString('base64')],
                        fetchImpl: this.fetchImpl,
                        signal: this.abortController?.signal,
                    });
                    promptEvalCount = (promptEvalCount ?? 0) + (repair.promptEvalCount ?? 0);
                    evalCount = (evalCount ?? 0) + (repair.evalCount ?? 0);
                    validated = this.parseAndValidate(job.task, repair.content, input, allowedCategories);
                    repairUsed = true;
                }
            }
        } catch (error) {
            const providerError = error instanceof AiProviderError ? error : null;
            if (providerError && (providerError.code === 'AI_PROVIDER_TIMEOUT' || providerError.code === 'AI_PROVIDER_UNREACHABLE')) {
                this.recordFailure();
            } else if (!providerError) {
                this.recordSuccess();
            }
            // 推理失败：只有**终态**失败才把分析记录标记 failed。
            // 可重试失败（超时 / 不可达）时分析记录保持 pending——
            // 否则重试成功后 `applyImageAnalysisOutput` 无从写入，任务与分析状态必然不一致。
            const resolution = await markAiJobFailed({
                jobId: job.id,
                attempts: job.attempts,
                maxAttempts: job.maxAttempts,
                retryable: providerError?.retryable ?? false,
                errorCode: providerError?.code ?? (error as { code?: string })?.code ?? 'AI_VALIDATION_FAILED',
                errorDetail: providerError?.message ?? (error as Error)?.message ?? 'AI 校验失败',
                leaseToken: job.leaseToken,
            }, this.database);
            if (resolution.status === 'dead') {
                await markImageAnalysisFailed(this.database, snapshot.analysisId).catch(() => undefined);
            }
            return { outcome: 'failed', reason: resolution.status, jobId: job.id };
        }

        this.recordSuccess();
        const durationMs = Date.now() - startedAt;

        // 短事务：回写分析记录 + 收口任务（租约失效则不写，避免同一任务出现两份结论）。
        await transaction(this.database, async (client) => {
            const settled = await markAiJobSucceeded({
                jobId: job.id,
                result: validated!.output,
                durationMs,
                promptEvalCount,
                evalCount,
                modelDigest: digest,
                leaseToken: job.leaseToken,
            }, client);
            if (!settled) return;
            await applyImageAnalysisOutput(
                client,
                snapshot.analysisId,
                validated!.output as unknown as ImageAnalysisOutput,
            );
        });

        // P1-07：视觉推理同样产生成本流水（幂等：同一任务只记一次）。
        await recordAiInferenceCost(this.database, {
            jobId: job.id,
            tokens: (promptEvalCount ?? 0) + (evalCount ?? 0),
            model,
        }).catch(error => {
            this.logger(`AI 推理成本记账失败：${(error as Error).message}`);
        });

        if (!cacheHit) {
            await writeAiCache(cacheParts, validated.output, new Date(Date.now() + 7 * 24 * 3600 * 1000), this.database);
        }
        return { outcome: 'succeeded', reason: 'AI_OK', jobId: job.id, cacheHit, repairUsed };
    }

    /** 任务对应的模型。 */
    private modelForTask(config: AiConfig, task: AiTask): string {
        if (task === 'image_analyze') return config.visionModel;
        if (task === 'embedding') return config.embeddingModel;
        return config.textModel;
    }

    /** 调用模型并校验输出；格式错误最多做 1 次带错误摘要的修复重试。 */
    private async runInference(
        job: AiJobRecord,
        config: AiConfig,
        model: string,
        input: AiInput,
        allowedCategories: string[],
    ): Promise<{ validated: AiValidatedOutput; repairUsed: boolean; promptEvalCount: number | null; evalCount: number | null }> {
        this.abortController = new AbortController();
        const messages = buildAiMessages(job.task, input);
        const first = await callOllamaChat({
            baseUrl: config.baseUrl,
            model,
            messages,
            timeoutMs: config.timeoutMs,
            temperature: config.temperature,
            maxOutputTokens: config.maxOutputTokens,
            numCtx: config.numCtx,
            keepAlive: config.keepAlive,
            task: job.task,
            fetchImpl: this.fetchImpl,
            signal: this.abortController.signal,
        });
        let promptEvalCount = first.promptEvalCount;
        let evalCount = first.evalCount;
        try {
            const validated = this.parseAndValidate(job.task, first.content, input, allowedCategories);
            return { validated, repairUsed: false, promptEvalCount, evalCount };
        } catch (error) {
            const code = (error as { code?: string })?.code;
            if (!REPAIRABLE_OUTPUT_CODES.has(code ?? '')) throw error;
            const repairMessages = buildAiRepairMessages(job.task, input, summarizeError(error));
            const repair = await callOllamaChat({
                baseUrl: config.baseUrl,
                model,
                messages: repairMessages,
                timeoutMs: config.timeoutMs,
                temperature: config.temperature,
                maxOutputTokens: config.maxOutputTokens,
                numCtx: config.numCtx,
                keepAlive: config.keepAlive,
                task: job.task,
                fetchImpl: this.fetchImpl,
                signal: this.abortController.signal,
            });
            promptEvalCount = (promptEvalCount ?? 0) + (repair.promptEvalCount ?? 0);
            evalCount = (evalCount ?? 0) + (repair.evalCount ?? 0);
            const validated = this.parseAndValidate(job.task, repair.content, input, allowedCategories);
            return { validated, repairUsed: true, promptEvalCount, evalCount };
        }
    }

    /** 解析并校验模型输出。 */
    private parseAndValidate(task: AiTask, content: string, input: AiInput, allowedCategories: string[]): AiValidatedOutput {
        let raw: unknown;
        try {
            raw = JSON.parse(stripJsonFence(content));
        } catch {
            const error = new Error('模型输出不是合法 JSON') as Error & { code: string };
            error.code = 'AI_OUTPUT_SCHEMA_INVALID';
            throw error;
        }
        return validateAiOutput(task, raw, input, { allowedCategories });
    }
}

/**
 * 剥掉模型输出里的 ```json / ``` 围栏（P1-03）。
 *
 * 视觉模型与文本模型都常把 JSON 包在围栏里；不剥围栏时合法输出会被判为
 * 「模型输出不是合法 JSON」，重试也救不回来。
 */
export function stripJsonFence(content: string): string {
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text.startsWith('```')) return text;
    const withoutOpening = text.replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '');
    const closing = withoutOpening.lastIndexOf('```');
    const body = closing >= 0 ? withoutOpening.slice(0, closing) : withoutOpening;
    return body.trim();
}

/** 进程级单例（供 HTTP 接口读取熔断状态与暂停状态）。 */
export const aiManager = new AiManager();
