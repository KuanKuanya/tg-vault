import { createHash } from 'node:crypto';
import { normalizeRelativePath } from './manifestService.js';

/**
 * 品牌资产库与版本化免责声明模板的纯函数层（总方案 §4.3.4 / §8.3 / §8.4）。
 *
 * 对应总方案：
 * - §4.3.4 品牌资产库 DDL：asset_key / version / role / language / content_template / file_id /
 *   sha256 / scope / enabled / effective_from / effective_until；
 * - §8.3 品牌资产版本化：同一 asset_key 的版本只增不覆盖，启用版本唯一，历史计划引用旧版本不被覆盖；
 * - §8.4 免责声明红线：只陈述事实性声明，不虚构已获授权，联系渠道用站点公开联系方式，
 *   内容含模板版本与生成时间，占位符受控替换，禁止任意模板注入路径/脚本。
 *
 * 本文件不触碰数据库、不做网络请求：所有结论要么是纯计算结果，要么是带稳定错误码的明确失败。
 */

/** 品牌资产角色（总方案 §4.3.4 DDL 的 role 枚举）。 */
export const BRAND_ASSET_ROLES = ['AD_IMAGE', 'AD_VIDEO', 'AD_TEXT', 'DISCLAIMER', 'LOGO'] as const;
export type BrandAssetRole = (typeof BRAND_ASSET_ROLES)[number];

/** 文本类角色：必须带受控占位符模板。 */
export const BRAND_ASSET_TEXT_ROLES: readonly BrandAssetRole[] = ['DISCLAIMER', 'AD_TEXT'];
/** 二进制类角色：必须带 files 行引用。 */
export const BRAND_ASSET_BINARY_ROLES: readonly BrandAssetRole[] = ['AD_IMAGE', 'AD_VIDEO', 'LOGO'];

/** 免责声明允许的受控占位符（总方案 §8.4）。 */
export const DISCLAIMER_PLACEHOLDERS = [
    'site_name',
    'contact_channel',
    'source_kinds',
    'template_version',
    'generated_at',
] as const;
export type DisclaimerPlaceholder = (typeof DISCLAIMER_PLACEHOLDERS)[number];

const PLACEHOLDER_SET: ReadonlySet<string> = new Set(DISCLAIMER_PLACEHOLDERS);

/** 品牌资产键：稳定可读的内部键，同一 key 的版本只增。 */
export const BRAND_ASSET_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{1,79}$/;
/** 语言标签（BCP 47 简写，例如 zh-CN / en / ru）。 */
export const BRAND_ASSET_LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** 模板与渲染结果长度上限。 */
export const MAX_DISCLAIMER_TEMPLATE_CHARS = 20_000;
export const MAX_DISCLAIMER_RENDERED_CHARS = 20_000;

/** 带稳定错误码的失败（服务层失败口径：缺能力一律明确失败，不静默返回成功）。 */
export class BrandAssetError extends Error {
    constructor(readonly code: string, message: string) {
        super(message);
        this.name = 'BrandAssetError';
    }
}

/**
 * 免责声明红线：渲染结果不得断言已获授权/正版/官方授权。
 * 一律按最严格口径拒绝——模板由运营撰写，宁可失败也不产出可能误导的声明。
 */
const FORBIDDEN_AUTHORIZATION_CLAIMS: readonly RegExp[] = [
    /已获(?:得)?授权|已取得授权|获得授权|取得授权|已授权|授权(?:正版|使用)|正版授权|官方授权|授权正版|正版来源|官方正版|正版分发/,
    /\b(?:officially\s+licensed|licensed\s+by|authorized\s+(?:distributor|reseller|vendor)|authorized\s+copy)\b/i,
    /официально\s+лицензирован|лицензировано\s+официально/i,
];

/** 渲染结果禁止出现的注入形态（路径/脚本注入）。 */
const FORBIDDEN_RENDER_PATTERNS: readonly { code: string; pattern: RegExp }[] = [
    { code: 'DISCLAIMER_INJECTION_PATTERN', pattern: /[<>]/ },
    { code: 'DISCLAIMER_INJECTION_PATTERN', pattern: /[`\\]/ },
    { code: 'DISCLAIMER_INJECTION_PATTERN', pattern: /\{\{|\}\}|\$\{/ },
    { code: 'DISCLAIMER_INJECTION_PATTERN', pattern: /javascript\s*:/i },
    { code: 'DISCLAIMER_INJECTION_PATTERN', pattern: /data\s*:\s*text\/html/i },
    { code: 'DISCLAIMER_INJECTION_PATTERN', pattern: /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ },
];

/** 联系渠道必须是公开联系方式，不得携带提取码/口令。 */
const SECRET_LIKE_CONTACT_PATTERN = /提取码|访问码|密码|口令|密钥|token|secret|password|passcode|pwd/i;

/** 免责声明渲染上下文（站点公开信息 + 模板元数据）。 */
export interface DisclaimerRenderContext {
    /** 站点公开名称。 */
    siteName: string;
    /** 站点公开联系渠道（不得是提取码或口令）。 */
    contactChannel: string;
    /** 候选来源种类，用于事实性陈述。 */
    sourceKinds: readonly string[];
    /** 模板版本号（品牌资产版本）。 */
    templateVersion: number;
    /** 生成时间（ISO 字符串）。 */
    generatedAt: string;
}

/** 渲染结果。 */
export interface RenderedDisclaimer {
    /** 渲染后的声明正文。 */
    content: string;
    /** 渲染内容的 SHA-256（小写十六进制）。 */
    sha256: string;
    /** 渲染内容的 UTF-8 字节数。 */
    sizeBytes: number;
    /** 实际用到的占位符名称。 */
    placeholders: string[];
    /** 本次渲染使用的时间戳（规划时冻结，确认时复用，保证快照可复现）。 */
    generatedAt: string;
}

function requiredText(value: unknown, code: string, message: string, max = 200): string {
    if (typeof value !== 'string' || !value.trim()) throw new BrandAssetError(code, message);
    const trimmed = value.trim();
    if (trimmed.length > max) throw new BrandAssetError(code, `${message}（长度上限 ${max}）`);
    return trimmed;
}

function normalizeRelativePathSafe(value: string): string {
    try {
        return normalizeRelativePath(value);
    } catch {
        throw new BrandAssetError('BRAND_ASSET_PATH_INVALID', '品牌资产相对路径无效');
    }
}

/**
 * 校验并归一化品牌资产草稿（不落库）。
 * 角色与素材形态必须一致：文本类要模板，二进制类要文件。
 */
export interface BrandAssetDraft {
    assetKey: string;
    role: BrandAssetRole;
    language: string;
    title: string | null;
    contentTemplate: string | null;
    fileId: string | null;
    relativePath: string | null;
    fileName: string | null;
    sha256: string | null;
    mimeType: string | null;
    sizeBytes: number | null;
    scope: Record<string, unknown>;
    enabled: boolean;
    effectiveFrom: string | null;
    effectiveUntil: string | null;
}

export interface NormalizeBrandAssetInput {
    assetKey: unknown;
    role: unknown;
    language?: unknown;
    title?: unknown;
    contentTemplate?: unknown;
    fileId?: unknown;
    relativePath?: unknown;
    fileName?: unknown;
    sha256?: unknown;
    mimeType?: unknown;
    sizeBytes?: unknown;
    scope?: unknown;
    enabled?: unknown;
    effectiveFrom?: unknown;
    effectiveUntil?: unknown;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeScope(value: unknown): Record<string, unknown> {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new BrandAssetError('BRAND_ASSET_SCOPE_INVALID', '品牌资产适用范围必须是对象');
    }
    const scope = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of ['siteKeys', 'categories', 'sourceKinds'] as const) {
        const entry = scope[key];
        if (entry === undefined || entry === null) continue;
        if (!Array.isArray(entry) || entry.length > 50 || entry.some(item => typeof item !== 'string' || !item.trim())) {
            throw new BrandAssetError('BRAND_ASSET_SCOPE_INVALID', `品牌资产适用范围 ${key} 必须是非空字符串数组（最多 50 项）`);
        }
        normalized[key] = [...new Set(entry.map(item => String(item).trim()))].sort();
    }
    const unknownKeys = Object.keys(scope).filter(key => !['siteKeys', 'categories', 'sourceKinds'].includes(key));
    if (unknownKeys.length) {
        throw new BrandAssetError('BRAND_ASSET_SCOPE_INVALID', `品牌资产适用范围包含未知字段：${unknownKeys.join(', ')}`);
    }
    return normalized;
}

export function normalizeBrandAssetInput(input: NormalizeBrandAssetInput): BrandAssetDraft {
    const assetKey = requiredText(input.assetKey, 'BRAND_ASSET_KEY_INVALID', '品牌资产键无效', 80).toLowerCase();
    if (!BRAND_ASSET_KEY_PATTERN.test(assetKey)) {
        throw new BrandAssetError('BRAND_ASSET_KEY_INVALID', '品牌资产键只能包含小写字母、数字、点、下划线与短横线');
    }
    if (!BRAND_ASSET_ROLES.includes(input.role as BrandAssetRole)) {
        throw new BrandAssetError('BRAND_ASSET_ROLE_INVALID', '品牌资产角色无效');
    }
    const role = input.role as BrandAssetRole;
    const language = input.language === undefined || input.language === null
        ? 'zh-CN'
        : requiredText(input.language, 'BRAND_ASSET_LANGUAGE_INVALID', '品牌资产语言无效', 32);
    if (!BRAND_ASSET_LANGUAGE_PATTERN.test(language)) {
        throw new BrandAssetError('BRAND_ASSET_LANGUAGE_INVALID', '品牌资产语言标签格式无效');
    }
    const title = input.title === undefined || input.title === null || input.title === ''
        ? null
        : requiredText(input.title, 'BRAND_ASSET_TITLE_INVALID', '品牌资产标题无效', 200);

    const isTextRole = BRAND_ASSET_TEXT_ROLES.includes(role);
    const contentTemplate = isTextRole
        ? requiredText(input.contentTemplate, 'BRAND_ASSET_TEMPLATE_REQUIRED', '文本类品牌资产必须提供内容模板', MAX_DISCLAIMER_TEMPLATE_CHARS)
        : null;
    if (contentTemplate && contentTemplate.length > MAX_DISCLAIMER_TEMPLATE_CHARS) {
        throw new BrandAssetError('BRAND_ASSET_TEMPLATE_TOO_LONG', '品牌资产模板过长');
    }
    if (!isTextRole && input.contentTemplate !== undefined && input.contentTemplate !== null && input.contentTemplate !== '') {
        throw new BrandAssetError('BRAND_ASSET_TEMPLATE_NOT_ALLOWED', '二进制类品牌资产不接受内容模板');
    }

    let fileId: string | null = null;
    if (!isTextRole) {
        fileId = requiredText(input.fileId, 'BRAND_ASSET_FILE_REQUIRED', '二进制类品牌资产必须提供文件引用', 64).toLowerCase();
        if (!UUID_PATTERN.test(fileId)) throw new BrandAssetError('BRAND_ASSET_FILE_INVALID', '品牌资产文件引用无效');
    } else if (input.fileId) {
        throw new BrandAssetError('BRAND_ASSET_FILE_NOT_ALLOWED', '文本类品牌资产不接受文件引用');
    }

    const sha256 = input.sha256 === undefined || input.sha256 === null || input.sha256 === ''
        ? null
        : String(input.sha256).trim().toLowerCase();
    if (sha256 !== null && !/^[0-9a-f]{64}$/.test(sha256)) {
        throw new BrandAssetError('BRAND_ASSET_SHA256_INVALID', '品牌资产内容指纹格式无效');
    }
    const sizeBytes = input.sizeBytes === undefined || input.sizeBytes === null ? null : Number(input.sizeBytes);
    if (sizeBytes !== null && (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0)) {
        throw new BrandAssetError('BRAND_ASSET_SIZE_INVALID', '品牌资产字节数无效');
    }
    const relativePath = input.relativePath === undefined || input.relativePath === null || input.relativePath === ''
        ? null
        : normalizeRelativePathSafe(String(input.relativePath));
    const fileName = input.fileName === undefined || input.fileName === null || input.fileName === ''
        ? null
        : requiredText(input.fileName, 'BRAND_ASSET_FILE_NAME_INVALID', '品牌资产文件名无效', 255);

    const effectiveFrom = input.effectiveFrom === undefined || input.effectiveFrom === null ? null : String(input.effectiveFrom);
    const effectiveUntil = input.effectiveUntil === undefined || input.effectiveUntil === null ? null : String(input.effectiveUntil);
    if (effectiveFrom && effectiveUntil) {
        const from = Date.parse(effectiveFrom);
        const until = Date.parse(effectiveUntil);
        if (!Number.isFinite(from) || !Number.isFinite(until)) {
            throw new BrandAssetError('BRAND_ASSET_EFFECTIVE_WINDOW_INVALID', '品牌资产生效区间格式无效');
        }
        if (until <= from) throw new BrandAssetError('BRAND_ASSET_EFFECTIVE_WINDOW_INVALID', '品牌资产失效时间必须晚于生效时间');
    }

    return {
        assetKey,
        role,
        language,
        title,
        contentTemplate,
        fileId,
        relativePath,
        fileName,
        sha256,
        mimeType: input.mimeType === undefined || input.mimeType === null ? null : String(input.mimeType).trim(),
        sizeBytes,
        scope: normalizeScope(input.scope),
        enabled: input.enabled === undefined || input.enabled === null ? false : Boolean(input.enabled),
        effectiveFrom,
        effectiveUntil,
    };
}

/**
 * 模板级占位符校验（不需要渲染上下文）。
 *
 * 用于在读取站点配置之前先给出模板自身的错误，避免「配置缺失」掩盖真正的模板问题。
 */
export function validateDisclaimerTemplatePlaceholders(template: unknown): string[] {
    if (typeof template !== 'string' || !template.trim()) {
        throw new BrandAssetError('DISCLAIMER_TEMPLATE_REQUIRED', '免责声明模板不能为空');
    }
    if (template.length > MAX_DISCLAIMER_TEMPLATE_CHARS) {
        throw new BrandAssetError('DISCLAIMER_TEMPLATE_TOO_LONG', '免责声明模板过长');
    }
    const placeholderPattern = /\{([^{}]*)\}/g;
    const used: string[] = [];
    let match: RegExpExecArray | null = placeholderPattern.exec(template);
    while (match !== null) {
        const name = match[1].trim();
        if (!PLACEHOLDER_SET.has(name)) {
            throw new BrandAssetError('DISCLAIMER_PLACEHOLDER_NOT_ALLOWED', `占位符 {${name}} 不在受控白名单内`);
        }
        used.push(name);
        match = placeholderPattern.exec(template);
    }
    const residue = template.replace(placeholderPattern, '');
    if (residue.includes('{') || residue.includes('}')) {
        throw new BrandAssetError('DISCLAIMER_PLACEHOLDER_MALFORMED', '模板中存在无法识别的占位符');
    }
    return [...new Set(used)].sort();
}

/**
 * 渲染免责声明模板。
 *
 * 顺序：占位符白名单校验 → 残留大括号校验 → 受控替换 → 长度校验 → 红线校验 → 注入校验 → 指纹。
 */
export function renderDisclaimerTemplate(template: unknown, context: DisclaimerRenderContext): RenderedDisclaimer {
    if (typeof template !== 'string' || !template.trim()) {
        throw new BrandAssetError('DISCLAIMER_TEMPLATE_REQUIRED', '免责声明模板不能为空');
    }
    if (template.length > MAX_DISCLAIMER_TEMPLATE_CHARS) {
        throw new BrandAssetError('DISCLAIMER_TEMPLATE_TOO_LONG', '免责声明模板过长');
    }

    const placeholderPattern = /\{([^{}]*)\}/g;
    const used: string[] = [];
    let match: RegExpExecArray | null = placeholderPattern.exec(template);
    while (match !== null) {
        const name = match[1].trim();
        if (!PLACEHOLDER_SET.has(name)) {
            throw new BrandAssetError('DISCLAIMER_PLACEHOLDER_NOT_ALLOWED', `占位符 {${name}} 不在受控白名单内`);
        }
        used.push(name);
        match = placeholderPattern.exec(template);
    }
    const residue = template.replace(placeholderPattern, '');
    if (residue.includes('{') || residue.includes('}')) {
        throw new BrandAssetError('DISCLAIMER_PLACEHOLDER_MALFORMED', '模板中存在无法识别的占位符');
    }

    const siteName = requiredText(context?.siteName, 'DISCLAIMER_CONTEXT_INVALID', '站点名称无效', 200);
    const contactChannel = requiredText(context?.contactChannel, 'DISCLAIMER_CONTEXT_INVALID', '联系渠道无效', 200);
    if (SECRET_LIKE_CONTACT_PATTERN.test(contactChannel)) {
        throw new BrandAssetError('DISCLAIMER_CONTACT_CHANNEL_NOT_PUBLIC', '联系渠道必须是站点公开联系方式，不能包含提取码或口令');
    }
    if (!Number.isSafeInteger(context?.templateVersion) || context.templateVersion < 1) {
        throw new BrandAssetError('DISCLAIMER_CONTEXT_INVALID', '模板版本无效');
    }
    const generatedAt = requiredText(context?.generatedAt, 'DISCLAIMER_CONTEXT_INVALID', '生成时间无效', 64);
    const sourceKinds = Array.isArray(context?.sourceKinds)
        ? context.sourceKinds.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map(item => item.trim())
        : [];
    if (sourceKinds.length > 50) throw new BrandAssetError('DISCLAIMER_CONTEXT_INVALID', '来源种类过多');

    const values: Record<DisclaimerPlaceholder, string> = {
        site_name: siteName,
        contact_channel: contactChannel,
        source_kinds: sourceKinds.join(', '),
        template_version: String(context.templateVersion),
        generated_at: generatedAt,
    };
    const content = template.replace(placeholderPattern, (_match, rawName: string) => values[rawName.trim() as DisclaimerPlaceholder]);
    if (content.length > MAX_DISCLAIMER_RENDERED_CHARS) {
        throw new BrandAssetError('DISCLAIMER_RENDERED_TOO_LONG', '渲染后的免责声明过长');
    }
    for (const claim of FORBIDDEN_AUTHORIZATION_CLAIMS) {
        if (claim.test(content)) {
            throw new BrandAssetError('DISCLAIMER_CLAIMS_AUTHORIZATION', '免责声明不得声称已获授权、正版或官方授权');
        }
    }
    for (const { code, pattern } of FORBIDDEN_RENDER_PATTERNS) {
        if (pattern.test(content)) {
            throw new BrandAssetError(code, '免责声明包含不允许的注入形态');
        }
    }

    const bytes = Buffer.from(content, 'utf8');
    return {
        content,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: bytes.byteLength,
        placeholders: [...new Set(used)].sort(),
        generatedAt,
    };
}

/**
 * 校验声明文件正文：可读且不含敏感凭据。
 * 用于 BRANDED 成品校验时读取落盘声明文件。
 */
export function inspectDisclaimerContent(content: string): { readable: boolean; reason: string | null } {
    if (typeof content !== 'string' || !content.trim()) return { readable: false, reason: 'DISCLAIMER_CONTENT_EMPTY' };
    for (const claim of FORBIDDEN_AUTHORIZATION_CLAIMS) {
        if (claim.test(content)) return { readable: false, reason: 'DISCLAIMER_CLAIMS_AUTHORIZATION' };
    }
    for (const { code, pattern } of FORBIDDEN_RENDER_PATTERNS) {
        if (pattern.test(content)) return { readable: false, reason: code };
    }
    if (/(提取码|访问码|密码|口令|密钥)\s*[:：=]\s*\S+/i.test(content)) {
        return { readable: false, reason: 'DISCLAIMER_CONTAINS_CREDENTIAL' };
    }
    if (/\b(?:sk|pk|api)[-_][A-Za-z0-9]{16,}\b/.test(content)) {
        return { readable: false, reason: 'DISCLAIMER_CONTAINS_CREDENTIAL' };
    }
    return { readable: true, reason: null };
}

/** 括号编码文件名解析结果。 */
export interface ParenEncodedName {
    /** 去掉括号序号与扩展名后的主名。 */
    base: string;
    /** 扩展名（含点），没有扩展名时为空串。 */
    extension: string;
    /** 括号序号；非括号编码文件为 null。 */
    index: number | null;
}

/** 解析括号编码文件名（例如 `声明 (2).txt` → base=声明, index=2, extension=.txt）。 */
export function parseParenEncodedFileName(fileName: string): ParenEncodedName {
    const dot = fileName.lastIndexOf('.');
    const hasExtension = dot > 0;
    const extension = hasExtension ? fileName.slice(dot) : '';
    const stem = hasExtension ? fileName.slice(0, dot) : fileName;
    const match = /^(.*) \((\d+)\)$/.exec(stem);
    if (match) {
        const index = Number(match[2]);
        if (Number.isSafeInteger(index) && index >= 2) {
            return { base: match[1], extension, index };
        }
    }
    return { base: stem, extension, index: null };
}

/** 生成括号编码文件名；index 为 null 时返回主名本身。 */
export function buildParenEncodedFileName(base: string, extension: string, index: number | null): string {
    if (index === null) return `${base}${extension}`;
    return `${base} (${index})${extension}`;
}

/** 免责声明目标文件名规则：默认 `免责声明.txt`，冲突时按 ` (2)`, ` (3)` 递增。 */
export const DISCLAIMER_FILE_NAME_BASE = '免责声明';
export const DISCLAIMER_FILE_NAME_EXTENSION = '.txt';

/** 插入计划中的一条免责声明决策。 */
export interface DisclaimerInsertionDecision {
    /** 目标相对路径。 */
    relativePath: string;
    /** 是否因同名冲突改名。 */
    renamed: boolean;
    /** 括号编码序号；未改名时为 null。 */
    index: number | null;
    /** 被占用的原始路径（发生冲突时）。 */
    conflictPath: string | null;
}

/** 免责声明植入规划输入。 */
export interface PlanDisclaimerInsertionInput {
    /** 输入清单中的相对路径。 */
    files: readonly { relativePath: string }[];
    /** 目标目录（相对路径，可为空表示根目录）。 */
    targetDirectory: string;
    /** 目录深度上限。 */
    maxDepth: number;
    /** 目录关键词过滤（为空表示不过滤）。 */
    directoryKeywords?: readonly string[];
    /** 声明文件名主名。 */
    fileNameBase?: string;
    /** 声明文件名扩展名。 */
    fileNameExtension?: string;
    /** 额外的已占用路径（例如广告植入产生的目标路径）。 */
    occupiedPaths?: readonly string[];
}

/** 规划免责声明落点：每个目标目录一个声明文件，冲突时括号编码改名。 */
export function planDisclaimerInsertion(input: PlanDisclaimerInsertionInput): DisclaimerInsertionDecision[] {
    if (!input || !Array.isArray(input.files)) throw new BrandAssetError('DISCLAIMER_PLAN_INVALID', '植入规划参数无效');
    if (!Number.isSafeInteger(input.maxDepth) || input.maxDepth < 0 || input.maxDepth > 32) {
        throw new BrandAssetError('DISCLAIMER_PLAN_INVALID', '目录深度上限无效');
    }
    const targetDirectory = input.targetDirectory ? normalizeRelativePath(input.targetDirectory) : '';
    const base = input.fileNameBase ?? DISCLAIMER_FILE_NAME_BASE;
    const extension = input.fileNameExtension ?? DISCLAIMER_FILE_NAME_EXTENSION;
    const keywords = (input.directoryKeywords ?? []).map(keyword => {
        if (typeof keyword !== 'string' || !keyword.trim() || keyword.length > 100) {
            throw new BrandAssetError('DISCLAIMER_PLAN_INVALID', '目录关键词无效');
        }
        return keyword.trim();
    });

    const directories = new Set<string>([targetDirectory]);
    for (const file of input.files) {
        const relative = targetDirectory ? file.relativePath.slice(targetDirectory.length + 1) : file.relativePath;
        const segments = relative.split('/');
        for (let index = 1; index < segments.length; index += 1) {
            const directory = [targetDirectory, ...segments.slice(0, index)].filter(Boolean).join('/');
            directories.add(directory);
        }
    }
    const targets = [...directories].filter(directory => {
        const relative = targetDirectory ? directory.slice(targetDirectory.length).replace(/^\//, '') : directory;
        const depth = relative ? relative.split('/').length : 0;
        return depth <= input.maxDepth
            && (!keywords.length || keywords.some(keyword => relative.toLocaleLowerCase().includes(keyword.toLocaleLowerCase())));
    }).sort((left, right) => {
        const leftDepth = left ? left.split('/').length : 0;
        const rightDepth = right ? right.split('/').length : 0;
        return leftDepth - rightDepth || (left < right ? -1 : left > right ? 1 : 0);
    });

    const occupied = new Set(input.files.map(file => file.relativePath.toUpperCase()));
    for (const extra of input.occupiedPaths ?? []) {
        if (typeof extra === 'string' && extra.trim()) occupied.add(extra.toUpperCase());
    }
    const decisions: DisclaimerInsertionDecision[] = [];
    for (const directory of targets) {
        const proposed = normalizeRelativePath([directory, `${base}${extension}`].filter(Boolean).join('/'));
        const key = proposed.toUpperCase();
        if (!occupied.has(key)) {
            occupied.add(key);
            decisions.push({ relativePath: proposed, renamed: false, index: null, conflictPath: null });
            continue;
        }
        let resolved: string | null = null;
        for (let index = 2; index <= 10_000; index += 1) {
            const candidate = normalizeRelativePath([directory, buildParenEncodedFileName(base, extension, index)].filter(Boolean).join('/'));
            if (!occupied.has(candidate.toUpperCase())) { resolved = candidate; break; }
        }
        if (!resolved) throw new BrandAssetError('DISCLAIMER_PATH_EXHAUSTED', '无法为免责声明找到不冲突的目标路径');
        occupied.add(resolved.toUpperCase());
        const name = resolved.split('/').pop() ?? '';
        const parsed = parseParenEncodedFileName(name);
        decisions.push({ relativePath: resolved, renamed: true, index: parsed.index, conflictPath: proposed });
    }
    return decisions;
}
