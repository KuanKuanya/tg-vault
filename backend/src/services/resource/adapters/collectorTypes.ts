/**
 * M6 统一采集适配器契约（总方案 §5.1 / §5.3）。
 *
 * 适配器只负责“读取与标准化原始条目”，不决定资源类型、审核、发布、分发或授权。
 * 采集上下文提供限频器、HTTP 客户端、大小配额、日志与取消信号。
 *
 * 与计划 §5.1 的差异（有意为之）：
 *   - `collect` 返回 `Promise<CollectResult>` 而不是 `AsyncIterable`，
 *     调度器需要一次性拿到整批条目并在同一事务收件；适配器内部仍可惰性产出。
 *   - 结果额外携带 `failures`（逐条失败），让单条失败进死信而不拖垮整批。
 */

/** 来源类型（与 `resource_collector_source_kinds.kind` 一致）。 */
export type CollectorSourceKind =
    | 'telegram'
    | 'manual'
    | 'rss'
    | 'website'
    | 'webhook'
    | 'api'
    | 'qq_group'
    | 'tieba'
    | 'netdisk_share';

export const COLLECTOR_SOURCE_KINDS: readonly CollectorSourceKind[] = [
    'telegram',
    'manual',
    'rss',
    'website',
    'webhook',
    'api',
    'qq_group',
    'tieba',
    'netdisk_share',
];

/** 采集条目的内容类型。 */
export type CollectedContentType =
    | 'message'
    | 'post'
    | 'thread'
    | 'page'
    | 'share'
    | 'gallery'
    | 'archive'
    | 'manual';

/** 媒体/封面/附件的描述与受控下载引用。 */
export interface CollectedMedia {
    /** 稳定引用（受控下载句柄或站内相对路径），不是任意外链。 */
    ref?: string;
    /** 媒体类别：image / video / file / cover。 */
    kind?: string;
    /** 角色：cover / gallery / attachment 等。 */
    role?: string;
    contentType?: string;
    sizeBytes?: number;
    sha256?: string;
    /** 原始地址（受限保存，不进入公开页面与日志）。 */
    url?: string;
}

/** 适配器标准化后的原始条目。 */
export interface CollectedRawItem {
    /** 来源内稳定键，格式见计划 §5.3（telegram:{peer}:{id} / feed:{source}:{guid} / website:{site}:{item}）。 */
    externalKey: string;
    contentType: CollectedContentType;
    title?: string;
    body?: string;
    /** 来源页面地址，不直接公开给访客。 */
    permalink?: string;
    capturedAt: string;
    /** 结构化原文；禁止凭据，敏感字段加密/占位。 */
    payload: Record<string, unknown>;
    /** 媒体/封面/附件描述。 */
    media: CollectedMedia[];
    /** 脱敏/哈希标识，非必要不保存个人身份。 */
    authorRef?: string;
    /** 线程/转发/引用关系。 */
    parentRef?: string;
    /** sha256(规范化原始快照)。 */
    rawHash: string;
    /** 不透明的下一游标，持久化后才提交。 */
    cursorAfter?: string;
    /** 可比较的来源顺序（时间/序号），用于判定“是否真的变化”。 */
    sourceOrder?: string | number | null;
}

/** 单条失败（进死信，不阻塞整批）。 */
export interface CollectedFailure {
    externalKey: string;
    reasonCode: string;
    message: string;
    context?: Record<string, unknown>;
}

/** 采集输入。 */
export interface CollectInput {
    /** 上次游标（不透明 JSON）。 */
    cursor?: unknown;
    /** 条件请求使用的 ETag。 */
    etag?: string | null;
    /** 条件请求使用的 Last-Modified。 */
    lastModified?: string | null;
    /** 单批最大条数（0 或负数表示不限，但调用方必须给出上限）。 */
    limit?: number;
    /** 只读演练：不落库。 */
    dryRun?: boolean;
    /** 忽略条件请求缓存，强制重新拉取。 */
    force?: boolean;
    /** 采集时间窗起点（ISO 字符串，含）。支持时间范围的适配器可据此预过滤。 */
    windowStart?: string | null;
    /** 采集时间窗终点（ISO 字符串，不含）。 */
    windowEnd?: string | null;
}

/** 来源抓取参数（与 `httpFetchGuard.fetchSourceUrl` 一致）。 */
export interface SourceFetchOptions {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    maxRedirects?: number;
    maxBytes?: number;
    signal?: AbortSignal;
    etag?: string | null;
    lastModified?: string | null;
    accept?: string;
}

/** 来源抓取结果。 */
export interface SourceFetchResult {
    status: number;
    headers: Record<string, string>;
    body: Buffer;
    finalUrl: string;
    /** 304：条件请求命中，条目为空且游标不推进。 */
    notModified: boolean;
}

/** 来源抓取函数（测试可注入）。 */
export type SourceFetch = (url: string, options: SourceFetchOptions) => Promise<SourceFetchResult>;

/** 采集结果。 */
export interface CollectResult {
    items: CollectedRawItem[];
    /** 下一游标（持久化后才提交）。 */
    cursorAfter?: unknown;
    /** 新的条件请求令牌。 */
    etag?: string | null;
    lastModified?: string | null;
    /** 304 未修改：条目为空且游标不推进。 */
    notModified?: boolean;
    /** 逐条失败。 */
    failures?: CollectedFailure[];
}

/** 采集上下文。 */
export interface CollectorContext {
    sourceId: string;
    sourceKind: CollectorSourceKind;
    /** 来源配置（密钥已解密，仅在服务端使用）。 */
    config: Record<string, unknown>;
    /** 采集任务参数（手动投喂等）。 */
    params?: Record<string, unknown>;
    /** 单批条数上限。 */
    maxItems: number;
    /** 单条大小上限（字节）。 */
    maxItemBytes: number;
    /** 取消信号。 */
    signal?: AbortSignal;
    /** 限频器（来源级）。 */
    throttle?: () => Promise<void>;
    /** 采集窗口（ISO 时间）。 */
    window?: { from?: string | null; to?: string | null };
    /** 注入的来源抓取实现（测试用；缺省走 SSRF 安全抓取）。 */
    fetchImpl?: SourceFetch;
}

/** 来源健康检查结果。 */
export interface SourceHealth {
    ok: boolean;
    /** 稳定错误码。 */
    code?: string;
    message?: string;
    latencyMs?: number;
    /** 供运营面板展示的脱敏细节。 */
    detail?: Record<string, unknown>;
}

/** 配置校验结果。 */
export interface ConfigValidation {
    ok: boolean;
    errors: string[];
}

/** 采集适配器。 */
export interface CollectorAdapter {
    readonly kind: CollectorSourceKind;
    validateConfig(config: unknown): ConfigValidation;
    healthCheck(ctx: CollectorContext): Promise<SourceHealth>;
    collect(input: CollectInput, ctx: CollectorContext): Promise<CollectResult>;
}

/** 采集相关错误：带稳定错误码与 HTTP 状态。 */
export class CollectorError extends Error {
    constructor(
        message: string,
        readonly statusCode = 502,
        readonly code = 'COLLECTOR_FAILED',
    ) {
        super(message);
        this.name = 'CollectorError';
    }
}

/** 来源配置校验失败的错误码。 */
export const COLLECTOR_CONFIG_INVALID = 'SOURCE_CONFIG_INVALID';
