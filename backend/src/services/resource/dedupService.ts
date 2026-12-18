import { createHash } from 'node:crypto';

/**
 * M1 去重与归并服务（纯逻辑部分）。
 *
 * 对应[总方案](../../../../docs/automated-resource-operations-platform-plan.md)：
 * - §6.1 分层去重模型（L1 内容快照 / L2 链接观察 / L3 作品主档 / L4 发行版本）；
 * - §6.2 链接与分享规范化（去除跟踪参数、区分分享标识与提取码、提取码不进身份键）；
 * - §6.3 作品主档、版本与归并规则（规则优先、精确绑定，模糊相似只进人工）。
 *
 * 约束：
 * - 本模块完全纯函数化，不访问数据库、不调用模型或网盘，便于单元测试；
 * - 输出稳定可复现：相同输入永远得到相同摘要与判定；
 * - 提取码、分享口令等受限字段只出现在独立字段，不进入规范化键与指纹。
 */

export class DedupServiceError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_INPUT') {
        super(message);
        this.name = 'DedupServiceError';
    }
}

/** 规范化后的分享链接：身份键、主机、路径与提取码分离保存。 */
export interface NormalizedShareLink {
    /** 规范化身份键（不含提取码、不含跟踪参数），可用于比较与指纹输入。 */
    normalized: string;
    /** 小写主机名（含非默认端口）。 */
    host: string;
    /** 规范化路径（去重斜杠、解码非保留字符、去尾部斜杠）。 */
    path: string;
    /** 提取码：受限字段，独立保存，不进入 normalized。 */
    code: string | null;
    /** 规范化身份键的 sha256 摘要。 */
    fingerprint: string;
}

/** 标题规范化结果：规范化标题与分词。 */
export interface NormalizedTitle {
    normalized: string;
    tokens: string[];
}

/** 参与内容指纹计算的业务事实。 */
export interface ContentFingerprintInput {
    normalizedTitle: string;
    resourceType?: string | null;
    releaseYear?: number | null;
    quality?: string | null;
    language?: string | null;
    subtitle?: string | null;
    cut?: string | null;
    mediaKind?: string | null;
    /** 文件哈希集合；顺序不影响指纹。 */
    fileHashes?: readonly string[];
}

/** 去重判定的参与方。 */
export interface DuplicateSubject {
    id?: string;
    normalizedTitle?: string | null;
    resourceType?: string | null;
    releaseYear?: number | null;
    quality?: string | null;
    language?: string | null;
    subtitle?: string | null;
    cut?: string | null;
    fingerprint?: string | null;
    shareLink?: NormalizedShareLink | null;
}

/** 去重判定输入。 */
export interface DuplicateRelationInput {
    left: DuplicateSubject;
    right: DuplicateSubject;
    /** 语义相似度（0~1），只作参考信号，不能单独触发自动绑定。 */
    similarity?: number | null;
}

/** 去重判定结果。 */
export interface DuplicateDecision {
    decision: 'identical' | 'variant' | 'likely_duplicate' | 'distinct' | 'needs_review';
    reasonCode: string;
    confidence: number;
    /** 是否允许规则层自动绑定；只有精确指纹相同才为真。 */
    autoBindEligible: boolean;
}

/** 聚类输入。 */
export interface ClusterCandidateInput {
    id: string;
    fingerprint?: string | null;
    shareLink?: NormalizedShareLink | null;
}

/** 重复聚类结果。 */
export interface DuplicateCluster {
    /** 稳定的聚类键。 */
    key: string;
    basis: 'FINGERPRINT' | 'LINK' | 'MIXED';
    /** 链接相同不等于同一作品，链接聚类一律进人工。 */
    requiresReview: boolean;
    memberIds: string[];
}

export interface ClusterResult {
    clusters: DuplicateCluster[];
    unclustered: string[];
}

/** RFC 3986 非保留字符。 */
const UNRESERVED = /[A-Za-z0-9\-._~]/;
/** 默认端口。 */
const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };
/** 跟踪参数：只影响来源统计，不属于分享身份。 */
const TRACKING_PARAMS = new Set([
    'from', 'spm', 'share_source', 'share_from', 'source', 'channel', 'ref', 'referrer',
    'isappinstalled', 'wechat', 'weixin', 'weibo', 'qq', 'tg', 'scene', '_t', 'ts',
    'timestamp', 'campaign', 'trackid', 'tracelog',
]);
/** 提取码参数：必须从身份键中剥离，单独受限保存。 */
const CODE_PARAMS = new Set(['pwd', 'passcode', 'pass_code', 'code', 'accesscode', 'access_code']);
/** ASCII 画质/编码标签。 */
const ASCII_QUALITY_TAGS = /\b(480p|720p|1080[pi]|1440p|2160p|4k|8k|uhd|hdr10?|sdr|bdrip|webrip|web-?dl|remux|x26[45]|h26[45]|hevc|avc|10-?bit|8-?bit|60-?fps)\b/gi;
/** 中文画质/字幕/版本装饰标签，按长度从长到短匹配。 */
const CJK_DECORATIONS = [
    '中文字幕', '中英字幕', '外挂字幕', '未删减版', '修复版', '重制版', '抢先版', '完整版',
    '国语版', '粤语版', '英语版', '日语版', '韩语版', '超清', '高清', '标清', '蓝光', '原盘',
    '中字', '字幕', '国语', '粤语', '英语', '日语', '韩语', '附赠',
].sort((a, b) => b.length - a.length);
/** 语义相似度达到该阈值也只能进人工复核。 */
export const SIMILARITY_REVIEW_THRESHOLD = 0.85;

/** 计算 `sha256:<hex>` 摘要。 */
export function sha256Digest(value: string): string {
    return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

/** 规范化 JSON：对象键按字典序排列，数组保持顺序，保证摘要稳定。 */
export function canonicalJson(value: unknown): string {
    return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === 'object') {
        const source = value as Record<string, unknown>;
        return Object.fromEntries(Object.keys(source).sort().map(key => [key, canonicalize(source[key])]));
    }
    return value;
}

/** 全角转半角（含全角空格）。 */
function toHalfWidth(value: string): string {
    return value.replace(/[\uFF01-\uFF5E]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
        .replace(/\u3000/g, ' ');
}

/** 解码路径中的非保留字符，其余百分号编码统一为大写十六进制。 */
function decodeUnreserved(value: string): string {
    return value.replace(/%([0-9a-fA-F]{2})/g, (match, hex: string) => {
        const decoded = String.fromCharCode(parseInt(hex, 16));
        return UNRESERVED.test(decoded) ? decoded : `%${hex.toUpperCase()}`;
    });
}

/** 规范化路径：折叠重复斜杠、去尾部斜杠。 */
function normalizePath(pathname: string): string {
    const segments = pathname.split('/').map(segment => decodeUnreserved(segment)).filter(segment => segment.length > 0);
    return segments.length ? `/${segments.join('/')}` : '/';
}

/** 规范化查询串：剥离跟踪参数与提取码，其余按键值排序。 */
function normalizeQuery(params: URLSearchParams): { query: string; code: string | null } {
    const kept: [string, string][] = [];
    let code: string | null = null;
    for (const [rawKey, rawValue] of params) {
        const key = rawKey.trim().toLowerCase();
        if (!key) continue;
        if (CODE_PARAMS.has(key)) {
            if (!code && rawValue.trim()) code = rawValue.trim();
            continue;
        }
        if (TRACKING_PARAMS.has(key) || key.startsWith('utm_')) continue;
        kept.push([rawKey, rawValue]);
    }
    kept.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0));
    return { query: kept.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&'), code };
}

/**
 * 规范化网盘分享链接（总方案 §6.2）。
 *
 * - 小写 scheme 与 host，剥离默认端口；
 * - 去除跟踪参数（utm_*、from、spm、share_source 等）；
 * - 其余查询参数按键排序；
 * - 路径折叠重复斜杠、解码非保留字符、去尾部斜杠；
 * - 提取码剥离到独立字段，不进入身份键。
 */
export function normalizeShareLink(raw: string): NormalizedShareLink {
    const trimmed = (raw ?? '').trim().replace(/[\u200B-\u200D\uFEFF]/g, '');
    if (!trimmed) throw new DedupServiceError('分享链接不能为空');
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed.replace(/^\/+/, '')}`;
    let url: URL;
    try {
        url = new URL(withScheme);
    } catch {
        throw new DedupServiceError('分享链接格式无效');
    }
    const scheme = url.protocol.toLowerCase();
    const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!hostname) throw new DedupServiceError('分享链接缺少主机');
    const port = url.port && url.port !== DEFAULT_PORTS[scheme] ? `:${url.port}` : '';
    const path = normalizePath(url.pathname);
    const { query, code } = normalizeQuery(url.searchParams);
    const normalized = `${scheme}//${hostname}${port}${path}${query ? `?${query}` : ''}`;
    return { normalized, host: `${hostname}${port}`, path, code, fingerprint: sha256Digest(normalized) };
}

/** 去除标题里的画质、字幕与版本装饰标签。 */
function stripDecorations(segment: string): string {
    let value = segment.replace(ASCII_QUALITY_TAGS, ' ');
    let changed = true;
    while (changed) {
        changed = false;
        for (const tag of CJK_DECORATIONS) {
            const withVersion = `${tag}版`;
            if (value === tag || value === withVersion) return '';
            if (value.startsWith(tag) && value.length > tag.length) {
                value = value.slice(tag.length);
                changed = true;
                break;
            }
            if (value.startsWith(withVersion) && value.length > withVersion.length) {
                value = value.slice(withVersion.length);
                changed = true;
                break;
            }
            if (value.endsWith(tag) && value.length > tag.length) {
                value = value.slice(0, -tag.length);
                changed = true;
                break;
            }
            if (value.endsWith(withVersion) && value.length > withVersion.length) {
                value = value.slice(0, -withVersion.length);
                changed = true;
                break;
            }
        }
    }
    return value.trim();
}

/**
 * 规范化标题（总方案 §6.3 主档字段）。
 *
 * 全角转半角、转小写、去除括号与画质标签、折叠空白；返回规范化标题与分词。
 */
export function normalizeTitle(title: string): NormalizedTitle {
    const separated = toHalfWidth(title ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ');
    const tokens = separated.split(/\s+/).map(segment => stripDecorations(segment)).filter(segment => segment.length > 0);
    return { normalized: tokens.join(' '), tokens };
}

/** 标题比较键：忽略空白差异，便于跨来源精确比对。 */
export function titleIdentityKey(normalized: string): string {
    return (normalized ?? '').replace(/\s+/g, '');
}

/**
 * 计算内容指纹（总方案 §6.4）。
 *
 * 只覆盖业务事实：规范化标题、资源类型、年份、发行版本属性与文件哈希；
 * 时间戳、提取码、分享口令等易变字段不参与。
 */
export function computeContentFingerprint(input: ContentFingerprintInput): string {
    const hashes = [...new Set((input.fileHashes ?? []).map(hash => hash.trim().toLowerCase()).filter(Boolean))].sort();
    const payload = {
        cut: input.cut ?? null,
        fileHashes: hashes,
        language: input.language ?? null,
        mediaKind: input.mediaKind ?? null,
        normalizedTitle: titleIdentityKey(input.normalizedTitle ?? ''),
        quality: input.quality ?? null,
        releaseYear: input.releaseYear ?? null,
        resourceType: input.resourceType ?? null,
        subtitle: input.subtitle ?? null,
    };
    return sha256Digest(canonicalJson(payload));
}

/** 链接身份：主机 + 路径，忽略查询参数与提取码。 */
function linkIdentity(link: NormalizedShareLink | null | undefined): string | null {
    if (!link || !link.host) return null;
    return `${link.host}${link.path}`;
}

function titlesMatch(left: string | null | undefined, right: string | null | undefined): boolean {
    const leftKey = titleIdentityKey(left ?? '');
    const rightKey = titleIdentityKey(right ?? '');
    if (!leftKey || !rightKey) return false;
    return leftKey === rightKey;
}

function editionAttributesDiffer(left: DuplicateSubject, right: DuplicateSubject): boolean {
    const pairs: [string | null | undefined, string | null | undefined][] = [
        [left.quality, right.quality],
        [left.language, right.language],
        [left.subtitle, right.subtitle],
        [left.cut, right.cut],
    ];
    return pairs.some(([leftValue, rightValue]) => {
        const normalizedLeft = (leftValue ?? '').trim().toLowerCase();
        const normalizedRight = (rightValue ?? '').trim().toLowerCase();
        if (!normalizedLeft || !normalizedRight) return false;
        return normalizedLeft !== normalizedRight;
    });
}

/**
 * 去重关系判定（总方案 §6.3）。
 *
 * 判定顺序固定：
 * 1. 内容指纹完全相同 → identical（唯一允许规则层自动绑定的情况）；
 * 2. 链接主机与路径相同 → identical（同链接不等于同作品，不自动绑定）；
 * 3. 规范化标题相同：年份相同且发行版本属性不同 → variant；年份相同 → likely_duplicate；年份不同或缺失 → needs_review；
 * 4. 只有语义相似度 → needs_review；
 * 5. 其余 → distinct。
 */
export function decideDuplicateRelation(input: DuplicateRelationInput): DuplicateDecision {
    const left = input?.left ?? {};
    const right = input?.right ?? {};
    const leftFingerprint = (left.fingerprint ?? '').trim();
    const rightFingerprint = (right.fingerprint ?? '').trim();
    if (leftFingerprint && leftFingerprint === rightFingerprint) {
        return { decision: 'identical', reasonCode: 'FINGERPRINT_MATCH', confidence: 1, autoBindEligible: true };
    }
    const leftLink = linkIdentity(left.shareLink);
    const rightLink = linkIdentity(right.shareLink);
    if (leftLink && leftLink === rightLink) {
        return { decision: 'identical', reasonCode: 'LINK_MATCH', confidence: 0.95, autoBindEligible: false };
    }
    if (titlesMatch(left.normalizedTitle, right.normalizedTitle)) {
        const leftYear = left.releaseYear ?? null;
        const rightYear = right.releaseYear ?? null;
        if (leftYear !== null && rightYear !== null && leftYear !== rightYear) {
            return { decision: 'needs_review', reasonCode: 'YEAR_CONFLICT', confidence: 0.6, autoBindEligible: false };
        }
        if (leftYear === null || rightYear === null) {
            return { decision: 'needs_review', reasonCode: 'YEAR_UNKNOWN', confidence: 0.5, autoBindEligible: false };
        }
        if (editionAttributesDiffer(left, right)) {
            return { decision: 'variant', reasonCode: 'EDITION_ATTRIBUTES_DIFFER', confidence: 0.9, autoBindEligible: false };
        }
        return { decision: 'likely_duplicate', reasonCode: 'SAME_TITLE_SAME_YEAR', confidence: 0.85, autoBindEligible: false };
    }
    const similarity = input?.similarity ?? null;
    if (similarity !== null && Number.isFinite(similarity)) {
        if (similarity >= SIMILARITY_REVIEW_THRESHOLD) {
            return { decision: 'needs_review', reasonCode: 'SIMILARITY_ONLY', confidence: similarity, autoBindEligible: false };
        }
        return { decision: 'distinct', reasonCode: 'LOW_SIMILARITY', confidence: 1 - similarity, autoBindEligible: false };
    }
    return { decision: 'distinct', reasonCode: 'NO_MATCH_SIGNAL', confidence: 0.8, autoBindEligible: false };
}

/** 并查集。 */
function findRoot(parents: number[], index: number): number {
    let root = index;
    while (parents[root] !== root) root = parents[root];
    let cursor = index;
    while (parents[cursor] !== root) {
        const next = parents[cursor];
        parents[cursor] = root;
        cursor = next;
    }
    return root;
}

/**
 * 候选聚类（总方案 §6.1）。
 *
 * 按内容指纹与链接身份聚类，输出顺序与成员顺序都稳定；只有链接相同的聚类必须进人工。
 */
export function clusterCandidates(candidates: readonly ClusterCandidateInput[]): ClusterResult {
    const items = (candidates ?? []).filter(candidate => typeof candidate?.id === 'string' && candidate.id.length > 0);
    const parents = items.map((_item, index) => index);
    const keys = new Map<string, number[]>();
    const fingerprintOfIndex = new Map<number, string>();
    const linkOfIndex = new Map<number, string>();
    items.forEach((candidate, index) => {
        const fingerprint = (candidate.fingerprint ?? '').trim();
        if (fingerprint) {
            fingerprintOfIndex.set(index, fingerprint);
            const key = `fingerprint:${fingerprint}`;
            keys.set(key, [...(keys.get(key) ?? []), index]);
        }
        const identity = linkIdentity(candidate.shareLink);
        if (identity) {
            linkOfIndex.set(index, identity);
            const key = `link:${identity}`;
            keys.set(key, [...(keys.get(key) ?? []), index]);
        }
    });
    for (const members of keys.values()) {
        for (let index = 1; index < members.length; index += 1) {
            const left = findRoot(parents, members[0]);
            const right = findRoot(parents, members[index]);
            if (left !== right) parents[right] = left;
        }
    }
    const groups = new Map<number, number[]>();
    items.forEach((_candidate, index) => {
        const root = findRoot(parents, index);
        groups.set(root, [...(groups.get(root) ?? []), index]);
    });
    const clusters: DuplicateCluster[] = [];
    const unclustered: string[] = [];
    for (const members of groups.values()) {
        if (members.length < 2) {
            unclustered.push(items[members[0]].id);
            continue;
        }
        const groupFingerprints = new Set(members.map(index => fingerprintOfIndex.get(index)).filter((value): value is string => Boolean(value)));
        const groupLinks = new Set(members.map(index => linkOfIndex.get(index)).filter((value): value is string => Boolean(value)));
        const basis: DuplicateCluster['basis'] = groupFingerprints.size && groupLinks.size ? 'MIXED' : groupFingerprints.size ? 'FINGERPRINT' : 'LINK';
        const keysOfGroup = [...groupFingerprints].sort();
        const clusterKey = keysOfGroup.length ? `fingerprint:${keysOfGroup[0]}` : `link:${[...groupLinks].sort()[0]}`;
        clusters.push({
            key: clusterKey,
            basis,
            requiresReview: basis !== 'FINGERPRINT',
            memberIds: members.map(index => items[index].id).sort(),
        });
    }
    clusters.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
    return { clusters, unclustered: unclustered.sort() };
}
