import { createHash } from 'node:crypto';

/**
 * M5 AI 辅助内容理解：脱敏输入构造（总方案 §13.4）。
 *
 * 严格顺序（顺序本身就是安全要求，不能调换）：
 *   1. URL / 域名链接 → `[链接已移除]`；
 *   2. 提取码 / 访问码 / 密码 / 解压码 → `[提取码已移除]`；
 *   3. 去除 @提及、QQ/微信/手机号等联系方式，并整行去掉推广行；
 *   4. 正文按行编号，按行截断到 maxInputChars，优先保留标题/简介行，截断处标记；
 *   5. 计算 input_hash = sha256(规范化脱敏输入)，用于缓存、幂等与审计。
 *
 * 禁止外发（总方案 §13.1、§13.4、§16.2）：
 * - 网盘分享 URL、提取码、跳转链接、推广链接与联系方式；
 * - @用户名、群号、用户 ID、Telegram session、Cookie、网盘令牌、Halo Token；
 * - 文件存储路径、原始认证参数、原始文件二进制；
 * - normalized_data 中的分享 ID、文件 ID、账号信息与凭据。
 *
 * 本模块是纯函数：不读数据库、不发网络请求；调用方负责把结果放进模型请求体。
 */

/** 脱敏规则版本（变更必须使推理缓存键失效）。 */
export const AI_REDACTION_VERSION = 'ai-redact-v1';

/** 链接与域名占位符。 */
export const AI_LINK_PLACEHOLDER = '[链接已移除]';
/** 提取码与密码占位符。 */
export const AI_CODE_PLACEHOLDER = '[提取码已移除]';
/** 联系方式占位符。 */
export const AI_CONTACT_PLACEHOLDER = '[联系方式已移除]';
/** 截断标记。 */
export const AI_TRUNCATION_MARKER = '[内容已截断]';

/** 允许外发的结构化提示字段（只放规则已经解析出的、无凭据的短值）。 */
const SAFE_RULE_HINT_KEYS = new Set([
    'panType',
    'platform',
    'resourceType',
    'category',
    'tags',
    'releaseYear',
    'fileCount',
    'totalSize',
    'resolution',
    'quality',
    'subtitle',
    'language',
    'episodeCount',
    'duration',
]);

/** 明显是标识符/凭据的键，无论是否在白名单内都丢弃。 */
const FORBIDDEN_HINT_KEY = /(id$|token|cookie|session|secret|password|passwd|credential|pan$|share|file$|path|url|link|key$|code$|account|user)/i;

const URL_PATTERN = /\b(?:https?:\/\/|ftp:\/\/)[^\s<>"'，。；、）)\]【】]+/gi;
const WWW_PATTERN = /\bwww\.[^\s<>"'，。；、）)\]【】]+/gi;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const DOMAIN_PATTERN = /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:com|cn|net|org|io|top|xyz|cc|me|tv|info|co|ru|app|dev|club|site|online|link|live|vip|work|fun|store|space|website|pro|mobi|name|biz|gov|edu|int|asia)\b(?:[/?#][^\s<>"'，。；、）)\]【】]*)?/gi;
const PAN_PATH_PATTERN = /(?:夸克|百度|阿里|腾讯|迅雷|115|天翼|和彩云|UC|uc)[网盘]?\s*[:：]\s*\/\S+/g;
const PAN_DOMAIN_PATTERN = /\b(?:pan|quark|baidu|aliyundrive|alipan|weiyun|xunlei|115)\.[a-z0-9.-]+\b/gi;
const TG_LINK_PATTERN = /\bt\.me\/[^\s<>"'，。；、）)\]【】]+/gi;

const CODE_EXPLICIT_PATTERN = /(提取码|访问码|访问密码|提取密码|密码|口令|解压码|压缩码|sharecode|share code|pwd|password|passcode|extractcode|code)\s*[:：=]\s*[A-Za-z0-9]{2,16}/gi;
const CODE_SPACED_PATTERN = /(提取码|访问码|解压码|压缩码)\s+([A-Za-z0-9]{4,8})\b/gi;

const AT_MENTION_PATTERN = /@[\p{L}\p{N}_]{2,32}/gu;
const QQ_CONTACT_PATTERN = /(?:QQ群|QQ|qq群|q群|企鹅号)\s*[:：]?\s*[0-9]{5,12}\b/g;
const WECHAT_CONTACT_PATTERN = /(?:微信|微\s*信|WeChat|wechat|weixin|vx|VX|v信|wx|WX)\s*[:：]?\s*[A-Za-z0-9_-]{5,20}/g;
const PHONE_CONTACT_PATTERN = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const LANDLINE_CONTACT_PATTERN = /(?<!\d)\+?\d{2,3}-\d{7,8}(?!\d)/g;

const PROMO_LINE_PATTERN = /(推广|加群|进群|拉群|QQ群|微信群|扫码|关注公众号|招募代理|代理招募|商务合作|合作联系|欢迎加入|资源群|免费领取|代找资源|联系客服|客服微信|点击下载|转发给好友|限时免费|招募合伙人|接单代下|广告招租)/;

/** 允许出现在模型输出里的规则提示字段集合（导出以便测试复用）。 */
export const AI_SAFE_RULE_HINT_KEYS: readonly string[] = [...SAFE_RULE_HINT_KEYS];

/** 输入源（候选或图片 usage 的可控字段）。 */
export interface AiInputSource {
    title?: string | null;
    summary?: string | null;
    body?: string | null;
    /** 规则已解析出的结构化提示（只放安全字段）。 */
    ruleHints?: Record<string, unknown> | null;
}

/** 脱敏后的模型输入。 */
export interface AiInput {
    /** 参与证据校验的行（顺序即行号，1 起始）。 */
    lines: string[];
    /** 完整的脱敏文本（行号 + 截断标记）。 */
    text: string;
    /** sha256(规范化脱敏输入)。 */
    inputHash: string;
    /** 是否发生截断。 */
    truncated: boolean;
    /** 截断前的总行数。 */
    totalLines: number;
    /** 实际送出的行数。 */
    includedLines: number;
    /** 脱敏规则版本。 */
    redactionVersion: string;
}

/** 脱敏错误。 */
export class AiRedactionError extends Error {
    readonly statusCode: number;
    readonly code: string;

    constructor(code: string, message: string, statusCode = 400) {
        super(message);
        this.name = 'AiRedactionError';
        this.code = code;
        this.statusCode = statusCode;
    }
}

/** 规范化文本：统一换行、去掉行尾空白、压缩多余空行。 */
export function normalizeAiText(text: string): string {
    return text
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** 证据比对用的规范化：去空白 + 小写。 */
export function normalizeForEvidence(text: string): string {
    return text.replace(/\s+/g, '').toLowerCase();
}

/** 第 1 步：链接与域名替换为占位符。 */
export function redactAiLinks(text: string): string {
    return text
        .replace(TG_LINK_PATTERN, AI_LINK_PLACEHOLDER)
        .replace(URL_PATTERN, AI_LINK_PLACEHOLDER)
        .replace(WWW_PATTERN, AI_LINK_PLACEHOLDER)
        .replace(EMAIL_PATTERN, AI_LINK_PLACEHOLDER)
        .replace(PAN_PATH_PATTERN, AI_LINK_PLACEHOLDER)
        .replace(PAN_DOMAIN_PATTERN, AI_LINK_PLACEHOLDER)
        .replace(DOMAIN_PATTERN, AI_LINK_PLACEHOLDER);
}

/** 第 2 步：提取码/访问码/密码/解压码替换为占位符。 */
export function redactAiCodes(text: string): string {
    return text
        .replace(CODE_EXPLICIT_PATTERN, AI_CODE_PLACEHOLDER)
        .replace(CODE_SPACED_PATTERN, AI_CODE_PLACEHOLDER);
}

/** 第 3 步：去除 @提及与联系方式。 */
export function redactAiContacts(text: string): string {
    return text
        .replace(AT_MENTION_PATTERN, '')
        .replace(QQ_CONTACT_PATTERN, AI_CONTACT_PLACEHOLDER)
        .replace(WECHAT_CONTACT_PATTERN, AI_CONTACT_PLACEHOLDER)
        .replace(PHONE_CONTACT_PATTERN, AI_CONTACT_PLACEHOLDER)
        .replace(LANDLINE_CONTACT_PATTERN, AI_CONTACT_PLACEHOLDER);
}

/** 判断一行是否是整行推广内容（用于整行删除）。 */
export function isPromoLine(line: string): boolean {
    return PROMO_LINE_PATTERN.test(line);
}

/**
 * 从 normalized_data 等结构化数据中挑出允许外发的规则提示。
 *
 * 采用白名单 + 键名黑名单双重过滤：只有白名单里的短标量键可以外发，
 * 且键名一旦命中「ID/令牌/会话/凭据/路径」特征就直接丢弃。
 */
export function selectSafeRuleHints(data: unknown): Record<string, unknown> {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    const safe: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
        if (!SAFE_RULE_HINT_KEYS.has(key)) continue;
        if (FORBIDDEN_HINT_KEY.test(key)) continue;
        if (typeof value === 'string') {
            if (!value.trim() || value.length > 64) continue;
            if (redactAiLinks(value) !== value) continue;
            safe[key] = value;
            continue;
        }
        if (typeof value === 'number' && Number.isFinite(value)) {
            safe[key] = value;
            continue;
        }
        if (typeof value === 'boolean') {
            safe[key] = value;
            continue;
        }
        if (Array.isArray(value)) {
            const items = value.filter(item => typeof item === 'string' && item.trim() && item.length <= 32)
                .slice(0, 20) as string[];
            if (items.length) safe[key] = items;
        }
    }
    return safe;
}

/** 把安全规则提示渲染成带「已有规则结果」标注的行。 */
export function renderRuleHints(hints: Record<string, unknown>): string[] {
    return Object.entries(hints).map(([key, value]) => {
        const rendered = Array.isArray(value) ? value.join('、') : String(value);
        return `已有规则结果 - ${key}: ${rendered}`;
    });
}

/**
 * 构造脱敏输入（总方案 §13.4 的 5 步在同一个函数里按序完成）。
 *
 * 注意：整行推广删除只作用于正文行；标题与简介是「待分析资料」的核心线索，
 * 仍然经过链接/提取码/联系方式脱敏，但不因推广词被整行删除。
 */
export function buildAiInput(
    source: AiInputSource,
    options: { maxInputChars?: number; redactionVersion?: string } = {},
): AiInput {
    const maxInputChars = Math.max(200, Math.floor(options.maxInputChars ?? 6000));
    const redactionVersion = options.redactionVersion ?? AI_REDACTION_VERSION;

    const candidates: string[] = [];
    const push = (value: string | null | undefined, prefix?: string) => {
        if (typeof value !== 'string') return;
        const redacted = redactAiContacts(redactAiCodes(redactAiLinks(value))).trim();
        if (!redacted) return;
        candidates.push(prefix ? `${prefix}${redacted}` : redacted);
    };

    push(source.title, '标题: ');
    push(source.summary, '简介: ');
    for (const hint of renderRuleHints(selectSafeRuleHints(source.ruleHints ?? null))) {
        candidates.push(hint);
    }
    const body = typeof source.body === 'string' ? source.body : '';
    for (const rawLine of body.split(/\r?\n/)) {
        const redacted = redactAiContacts(redactAiCodes(redactAiLinks(rawLine))).trim();
        if (!redacted) continue;
        if (isPromoLine(redacted)) continue;
        candidates.push(redacted);
    }

    const included: string[] = [];
    let used = 0;
    let truncated = false;
    for (const line of candidates) {
        // 成本包含行号前缀，保证最终文本长度不超过 maxInputChars。
        const cost = `L${included.length + 1}: `.length + line.length + 1;
        if (used + cost > maxInputChars) {
            truncated = true;
            break;
        }
        included.push(line);
        used += cost;
    }
    if (!included.length && candidates.length) {
        included.push(candidates[0]);
        truncated = true;
    }

    const render = (lines: string[], withMarker: boolean): string => {
        const numbered = lines.map((line, index) => `L${index + 1}: ${line}`);
        return normalizeAiText(withMarker ? [...numbered, AI_TRUNCATION_MARKER].join('\n') : numbered.join('\n'));
    };
    let text = render(included, truncated);
    while (included.length > 1 && text.length > maxInputChars) {
        included.pop();
        text = render(included, truncated);
    }
    if (text.length > maxInputChars) {
        // 只剩一行且仍然超长：硬切该行，标记截断（该行的证据校验会因此失败，属于保守行为）。
        const prefix = `L1: `;
        const room = Math.max(1, maxInputChars - prefix.length - AI_TRUNCATION_MARKER.length - 1);
        included[0] = included[0].slice(0, room);
        text = render(included, true);
    }
    if (truncated && !text.includes(AI_TRUNCATION_MARKER)) {
        text = normalizeAiText(`${text}\n${AI_TRUNCATION_MARKER}`);
    }
    const inputHash = createHash('sha256').update(text, 'utf8').digest('hex');

    return {
        lines: included,
        text,
        inputHash,
        truncated,
        totalLines: candidates.length,
        includedLines: included.length,
        redactionVersion,
    };
}

/** 禁止内容的类别。 */
export type AiForbiddenKind = 'url' | 'pan_path' | 'extract_code' | 'at_username' | 'contact' | 'personal_identity';

const DETECT_URL = /\b(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>"'，。；、）)\]【】]+/i;
const DETECT_EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const DETECT_DOMAIN = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|cn|net|org|io|top|xyz|cc|me|tv|info|co|ru|app|dev|site|online|link|live|vip|work|store|space|pro|mobi|name|biz)\b(?:[/?#][^\s<>"'，。；、）)\]【】]*)?/i;
const DETECT_PAN_PATH = /(?:夸克|百度|阿里|腾讯|迅雷|115|天翼|和彩云)[网盘]?\s*[:：]\s*\/\S+/;
const DETECT_CODE = /(提取码|访问码|访问密码|提取密码|密码|口令|解压码|压缩码|sharecode|pwd|password|passcode|code)\s*[:：=]\s*[A-Za-z0-9]{2,16}/i;
const DETECT_AT_USERNAME = /@[\p{L}\p{N}_]{2,32}/u;
const DETECT_CONTACT = /(?:QQ群|QQ|qq群|q群|企鹅号)\s*[:：]?\s*[0-9]{5,12}\b|(?:微信|微\s*信|WeChat|weixin|vx|VX|v信|wx|WX)\s*[:：]?\s*[A-Za-z0-9_-]{5,20}|(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)\+?\d{2,3}-\d{7,8}(?!\d)/;
const DETECT_PERSONAL_IDENTITY = /(真实姓名|身份证(?:号)?|家庭住址|住址|出生日期|银行卡号)/;

/**
 * 检测文本中的禁止内容。
 *
 * 用于模型输出校验：命中即拒绝该字段并记录原因；也用于自检（保证请求体不含敏感内容）。
 */
export function findForbiddenContent(text: string): AiForbiddenKind[] {
    if (typeof text !== 'string' || !text) return [];
    const reasons: AiForbiddenKind[] = [];
    if (DETECT_URL.test(text) || DETECT_EMAIL.test(text) || DETECT_DOMAIN.test(text)) reasons.push('url');
    if (DETECT_PAN_PATH.test(text)) reasons.push('pan_path');
    if (DETECT_CODE.test(text)) reasons.push('extract_code');
    if (DETECT_AT_USERNAME.test(text)) reasons.push('at_username');
    if (DETECT_CONTACT.test(text)) reasons.push('contact');
    if (DETECT_PERSONAL_IDENTITY.test(text)) reasons.push('personal_identity');
    return reasons;
}
