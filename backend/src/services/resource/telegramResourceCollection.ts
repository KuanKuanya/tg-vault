import { pool, query } from '../../db/index.js';
import { createCollectionTask, runCollectionTaskWithItems } from './collectionScheduler.js';
import type { IngestRawItem } from './rawRevisionService.js';
import type { TelegramResourceMedia } from './telegramResourceMedia.js';

export type TelegramResourceCollectionConfig = {
    enabled: boolean;
    parserProfile: 'auto';
    includeKeywords: string[];
    excludeKeywords: string[];
    resourceTypes: string[];
    captureMedia: boolean;
    splitCatalogMessages: boolean;
    preserveUnknownLinks: boolean;
};

type TelegramMessageLike = {
    id?: number;
    message?: string;
    text?: string;
    date?: number;
    views?: number;
    forwards?: number;
    groupedId?: unknown;
    media?: unknown;
    replies?: { replies?: number } | null;
};

type ParsedSource = {
    name: string;
    type: string;
    url: string;
    extractionCode?: string;
};

type ParsedResource = {
    title: string;
    description: string | null;
    resourceType: string;
    tags: string[];
    releaseYear: number | null;
    sources: ParsedSource[];
    confidence: number;
    category: string | null;
};

const DEFAULT_CONFIG: TelegramResourceCollectionConfig = {
    enabled: false,
    parserProfile: 'auto',
    includeKeywords: [],
    excludeKeywords: [],
    resourceTypes: [],
    captureMedia: true,
    splitCatalogMessages: true,
    preserveUnknownLinks: true,
};

export const TELEGRAM_RESOURCE_PARSER_VERSION = 'telegram-resource-parser-v1';

const PROVIDERS: Array<{ domain: string; name: string; type: string }> = [
    { domain: 'pan.quark.cn', name: '夸克网盘', type: 'quark' },
    { domain: 'pan.baidu.com', name: '百度网盘', type: 'baidu' },
    { domain: 'aliyundrive.com', name: '阿里云盘', type: 'aliyun' },
    { domain: 'alipan.com', name: '阿里云盘', type: 'aliyun' },
    { domain: '115.com', name: '115', type: '115' },
    { domain: 'uc.cn', name: 'UC网盘', type: 'uc' },
    { domain: '189.cn', name: '天翼云盘', type: '189' },
    { domain: 'lanzou.com', name: '蓝奏云', type: 'lanzou' },
];

function cleanText(value: string): string {
    return value.replace(/[\u200b\u200e\u200f]/g, '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim();
}

function messageText(message: TelegramMessageLike): string {
    return cleanText(String(message.message || message.text || ''));
}

function messageId(message: TelegramMessageLike): number {
    return Number.isSafeInteger(message.id) ? Number(message.id) : 0;
}

function normalizeUrl(value: string): string {
    return value.replace(/[\]}>),.;!?，。！？；：、》）】」』]+$/g, '');
}

function sourceForUrl(url: string): { name: string; type: string } | null {
    try {
        const hostname = new URL(url).hostname.toLowerCase();
        const provider = PROVIDERS.find(item => hostname === item.domain || hostname.endsWith(`.${item.domain}`));
        return provider ? { name: provider.name, type: provider.type } : null;
    } catch {
        return null;
    }
}

function extractSources(text: string, preserveUnknownLinks: boolean): ParsedSource[] {
    const matches = Array.from(text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)).map(match => ({
        raw: match[0],
        start: match.index || 0,
        end: (match.index || 0) + match[0].length,
    }));
    const unique = new Map<string, { start: number; end: number }>();
    for (const match of matches) {
        const url = normalizeUrl(match.raw);
        if (url && !unique.has(url)) unique.set(url, { start: match.start, end: match.end });
    }
    return Array.from(unique, ([url, position]) => {
        const known = sourceForUrl(url);
        if (known) {
            const context = text.slice(Math.max(0, position.start - 100), Math.min(text.length, position.end + 100));
            const code = context.match(/(?:提取码|访问码|密码|解压码|提取密码|pwd|pass(?:word)?)\s*(?:[:：=]|是)?\s*([a-z0-9]{3,16})/i)?.[1];
            return { name: known.name, type: known.type, url, ...(code ? { extractionCode: code } : {}) };
        }
        return preserveUnknownLinks ? { name: '其他网盘', type: 'other', url } : null;
    }).filter((source): source is ParsedSource => Boolean(source));
}

function extractTags(text: string): string[] {
    return Array.from(new Set(Array.from(text.matchAll(/#[\p{L}\p{N}_-]+/gu)).map(match => match[0].slice(1))));
}

function fallbackTags(input: { resourceType: string; category: string | null; releaseYear: number | null; sources: ParsedSource[] }): string[] {
    const raw = [
        input.resourceType,
        input.category || '',
        ...input.sources.map(source => source.name),
        input.releaseYear == null ? '' : String(input.releaseYear),
    ];
    return Array.from(new Set(raw
        .map(value => cleanText(String(value || '')))
        .filter(value => value.length > 0 && value.length <= 24 && value !== '通用资源' && !value.startsWith('其他'))))
        .slice(0, 8);
}

function inferType(text: string): string {
    const normalized = cleanText(text);
    if (/(小说|电子书|漫画|连载|全本|完结本|作者|著作|书籍|畅销书|套装|全书|百科|词典|图鉴|手册|丛书|原书|相书|玄学|梅花易数|小六壬|喜马拉雅|听本书|有声|epub|mobi|pdf(?:书|格式)?)/i.test(normalized)) return '小说';
    if (/(课程|教程|网课|培训|训练营|学习系列|学习视频|学习资料|入门教学|实战课|入门课|精讲|年卡|竞赛班|全程班|考试大礼包|专项试题|速成|全通关|考研|国考|四六级|会计师|教师资格|电商运营|新媒体运营|短视频引流|精准引流|带货|闲鱼卖货|爆单|变现课程|新概念英语|英语学习|英语课程|英语教材|英语口语|英语听力|英语语法|语言学习|爬虫课|工程师课程|剪辑课程|产品经理|教学|学院|学堂|课堂|教材|自动办公|写爆文|实操|攻略|玩法|副业|收益|赚钱|月入|主播|学习法|就业班|运营|引流|备孕|[0-9]+讲全|[0-9]+讲)/i.test(normalized)) return '课程';
    if (/(电影|电视剧|短剧|动漫|动画|番剧|综艺|纪录片|剧集|影视|国漫|日漫|美漫|韩漫|港剧|台剧|美剧|日剧|韩剧|英剧|泰剧|恐怖片|惊悚|动作片|喜剧片|爱情片|剧情片|剧情|科幻片|战争片|悬疑片|犯罪|奇幻|古装|灾难|冒险|好莱坞|原盘|蓝光|REMUX|WEBRip|全集|剧场版|实拍|贺岁片|片汇总|影片合集|电影合集|系列合集|作品合集|国英双语|更新至|年番|录像|NBA|全[0-9一二三四五六七八九十]+部|[0-9一二三四五六七八九十]+部全|\b(?:19|20)[0-9]{2}\b|\b(?:HD|FHD|UHD|4K|1080P|2160P|BD|WEB-DL|TC)\b|中英?字|国语|粤语|日语|韩语|导演剪辑|更至|季全|第\s*[0-9一二三四五六七八九十]+\s*季|[0-9一二三四五六七八九十]+[-~至][0-9一二三四五六七八九十]+\s*季|[0-9一二三四五六七八九十]+[-~至][0-9一二三四五六七八九十]+\s*部|全[0-9一二三四五六七八九十]+集|(?:\(|（)[0-9一二三四五六七八九十]+集[）)]?)/i.test(normalized)) return '影视';
    if (/(游戏|steam|pc游戏|switch|ps4|ps5|xbox|主机游戏|手游|免安装|学习版|汉化版|RPG)/i.test(normalized)) return '游戏';
    if (/(软件|工具|浏览器|下载器|生成器|插件|扩展|windows|macos|安卓|android|破解版|激活版|安装包|便携版|汉化软件)/i.test(normalized)) return '软件';
    return '通用资源';
}

function extractYear(text: string): number | null {
    const year = text.match(/(?:19|20)\d{2}/)?.[0];
    return year ? Number(year) : null;
}

function titleFromLine(line: string): string {
    const cleaned = cleanText(line
        .replace(/https?:\/\/[^\s]+/gi, '')
        .replace(/\s*(?:链接|提取码|访问码|密码|解压码|提取密码)\s*[:：]?\s*.*$/i, '')
        .replace(/#[\p{L}\p{N}_-]+/gu, '')
        .replace(/^[-*•·\d、.)]+\s*/, ''));
    if (!cleaned || /^(?:频道|来源|链接|夸克链接|百度链接|阿里(?:云盘)?链接|提取码|访问码|密码|描述|简介|标签|合集|网盘)\s*[:：]?/i.test(cleaned)) return '';
    if (/^(?:👉|👍|最新.*(?:搜索|群)|TG必备|本频道|本群|欢迎关注|更多资源|资源分享|点击下载|保存方法)/u.test(cleaned)) return '';
    return cleanText(cleaned.replace(/^(?:电影|电视剧|短剧|国漫|日漫|美漫|韩漫|港剧|台剧|美剧|日剧|韩剧|动漫|动画|综艺|纪录片|原盘|体育|资料|福利|小说|课程|游戏|软件)\s*[:：]\s*/i, ''));
}

function candidateTitles(text: string, splitCatalogMessages: boolean): string[] {
    const rawLines = text.split(/\r?\n/);
    const lines = rawLines.map(titleFromLine).filter(line => line.length >= 3);
    const preferred = rawLines
        .filter(line => /^(?:电影|电视剧|短剧|国漫|日漫|美漫|韩漫|港剧|台剧|美剧|日剧|韩剧|动漫|动画|综艺|纪录片|原盘|体育|资料|福利|小说|课程|游戏|软件)\s*[:：]/i.test(line))
        .map(titleFromLine)
        .filter(line => line.length >= 3);
    const candidates = preferred.length ? preferred : lines;
    const ranked = candidates
        .map((title, index) => ({ title, index, score: titleScore(title) }))
        .sort((left, right) => right.score - left.score || left.index - right.index)
        .map(item => item.title);
    const catalogItems = ranked.filter(line => /(\(|（)\s*[0-9一二三四五六七八九十]+\s*(集|期|话|册|部)|(第\s*[0-9一二三四五六七八九十]+\s*季)/i.test(line));
    if (splitCatalogMessages && catalogItems.length >= 2) return Array.from(new Set(catalogItems)).slice(0, 50);
    return ranked.length ? [ranked[0].slice(0, 500)] : [];
}

function titleScore(title: string): number {
    let score = Math.min(title.length, 80);
    if (/(本频道|本群|欢迎关注|更多资源|免费分享|点击下载|保存方法|加群|搜索群)/i.test(title)) score -= 40;
    if (/(电影|电视剧|短剧|动漫|动画|番剧|综艺|课程|教程|网课|游戏|小说|软件|HD|1080P|4K|中字|完结|全套|第\s*[0-9一二三四五六七八九十]+\s*季)/i.test(title)) score += 20;
    if (/^(?:链接|提取码|密码|访问码|网盘)/i.test(title)) score -= 60;
    return score;
}

function explicitCategory(text: string): string | null {
    return text.match(/^\s*(短剧|电影|电视剧|国漫|日漫|美漫|韩漫|港剧|台剧|美剧|日剧|韩剧|动漫|动画|综艺|纪录片|小说|课程|游戏|软件)\s*[:：]/im)?.[1] || null;
}

function normalizeExplicitCategory(value: string): string {
    if (value === '课程') return '综合课程';
    if (value === '游戏') return '单机游戏';
    if (value === '小说') return '电子书';
    if (value === '软件') return '软件工具';
    if (value === '综艺' || value === '纪录片') return '综艺纪录';
    if (value === '动画' || value === '国漫' || value === '日漫' || value === '美漫' || value === '韩漫') return '动漫';
    return value;
}

function categoryFromText(text: string, resourceType: string): string {
    const explicit = explicitCategory(text);
    if (explicit) return normalizeExplicitCategory(explicit);

    const normalized = cleanText(text);
    if (resourceType === '课程') {
        if (/(淘宝|电商|闲鱼|直通车|无货源|带货|SEO运营|爆单|卖货)/i.test(normalized)) return '电商运营';
        if (/(抖音|短视频|直播|VLOG|公众号|私域|引流|新媒体|朋友圈|粉丝)/i.test(normalized)) return '新媒体运营';
        if (/(Python|编程|开发|建站|Angular|逆向|爬虫|程序)/i.test(normalized)) return '编程开发';
        if (/(PR视频|PR基础|Premiere|Photoshop|剪辑|摄影|设计|PPT|排版)/i.test(normalized)) return '设计剪辑';
        if (/(会计|考研|国考|四六级|教师资格|造价师|考试|高考|奥数|竞赛班|专项试题)/i.test(normalized)) return '考试教育';
        if (/(股票|股市|理财|金融|投资|财报)/i.test(normalized)) return '金融投资';
        if (/(英语|日语|语言|吉他|音乐)/i.test(normalized)) return '语言艺术';
        if (/(恋爱|心理|沟通|记忆|形象|健身|瘦身|健康|职场|面试|求职)/i.test(normalized)) return '个人成长';
        return '综合课程';
    }
    if (resourceType === '影视') {
        if (/(?:\(|（)[0-9一二三四五六七八九十]+集[）)]?/i.test(normalized)) return '短剧';
        if (/(恐怖片|惊悚)/i.test(normalized)) return '恐怖片';
        if (/(动作片|喜剧片|爱情片|剧情片|科幻片|战争片|悬疑片)/i.test(normalized)) return normalized.match(/动作片|喜剧片|爱情片|剧情片|科幻片|战争片|悬疑片/i)?.[0] || '其他影视';
        if (/(短剧)/i.test(normalized)) return '短剧';
        if (/(电影)/i.test(normalized)) return '电影';
        if (/(电视剧|剧集|网剧|韩剧|美剧|日剧|港剧|台剧|英剧|泰剧|更至|更新至|年番)/i.test(normalized)) return '电视剧';
        if (/(动漫|动画|番剧|国漫|日漫|美漫|韩漫)/i.test(normalized)) return '动漫';
        if (/(综艺|纪录片|体育)/i.test(normalized)) return '综艺纪录';
        return '其他影视';
    }
    if (resourceType === '游戏' || resourceType === 'game') {
        if (/(switch|ps4|ps5|xbox|主机)/i.test(normalized)) return '主机游戏';
        if (/(手游|手机游戏|安卓游戏)/i.test(normalized)) return '手游';
        if (/(合集|大合集)/i.test(normalized)) return '游戏合集';
        return '单机游戏';
    }
    if (resourceType === '小说') {
        if (/(漫画|漫客)/i.test(normalized)) return '漫画';
        if (/(有声|音频|喜马拉雅)/i.test(normalized)) return '有声书';
        if (/(电子书|epub|mobi|pdf|小说)/i.test(normalized)) return '电子书';
        return '图书资料';
    }
    if (resourceType === '软件') return '软件工具';
    if (/(课程|教程|网课|培训|训练营|学习视频|学习资料|实战课|速成|全通关)/i.test(normalized)) return '课程';
    if (/(游戏|steam|pc游戏|switch|ps4|ps5|xbox)/i.test(normalized)) return '游戏';
    if (/(电影|电视剧|短剧|动漫|动画|番剧|综艺|纪录片|剧集|影视|国漫|日漫|美漫|韩漫|港剧|台剧|美剧|韩剧|恐怖片|好莱坞|更新至|年番|录像|NBA)/i.test(normalized)) return '影视';
    if (/(小说|电子书|漫画|epub|mobi|pdf)/i.test(normalized)) return '图书资料';
    if (/(软件|工具|windows|macos|安卓|android)/i.test(normalized)) return '软件';
    return '其他资料';
}

function descriptionFromText(text: string, title: string): string | null {
    const lines = text.split(/\r?\n/)
        .map(line => cleanText(line.replace(/https?:\/\/[^\s]+/gi, '').replace(/#[\p{L}\p{N}_-]+/gu, '').replace(/^(?:电影|电视剧|短剧|国漫|日漫|美漫|韩漫|港剧|台剧|美剧|日剧|韩剧|动漫|动画|综艺|纪录片|原盘|体育|资料|福利|小说|课程|游戏|软件|描述|简介)\s*[:：]\s*/i, '')))
        .filter(line => line.length >= 8 && line !== title)
        .filter(line => !/^(?:频道|来源|链接|夸克链接|百度链接|阿里(?:云盘)?链接|提取码|访问码|密码|描述|简介|标签|合集|网盘)\s*[:：]?/i.test(line))
        .filter(line => !/^(?:👉|👍|最新.*(?:搜索|群)|TG必备)/u.test(line));
    const description = lines.join('\n').trim();
    return description ? description.slice(0, 2_000) : null;
}

export function parseTelegramResourceMessage(message: TelegramMessageLike, config: TelegramResourceCollectionConfig): ParsedResource[] {
    const text = messageText(message);
    if (!text) return [];
    const sources = extractSources(text, config.preserveUnknownLinks);
    if (!sources.length) return [];
    const hashtags = extractTags(text);
    const titles = candidateTitles(text, config.splitCatalogMessages);
    const categoryHint = explicitCategory(text) || '';
    const classificationText = [titles.join(' '), categoryHint, hashtags.join(' ')].join(' ');
    const resourceType = inferType(classificationText);
    const category = categoryFromText(classificationText, resourceType);
    if (config.resourceTypes.length && !config.resourceTypes.some(item => item === resourceType)) return [];
    const releaseYear = extractYear(text);
    const tags = hashtags.length
        ? hashtags
        : fallbackTags({ resourceType, category, releaseYear, sources });
    return titles.map(title => ({
        title,
        description: descriptionFromText(text, title),
        resourceType,
        category,
        tags,
        releaseYear,
        sources,
        confidence: Math.min(0.98, 0.55 + (sources.length ? 0.2 : 0) + (tags.length ? 0.1 : 0) + (title.length > 5 ? 0.1 : 0)),
    }));
}

function matchesFilter(text: string, config: TelegramResourceCollectionConfig): boolean {
    const normalized = text.toLocaleLowerCase();
    if (config.includeKeywords.length && !config.includeKeywords.some(keyword => normalized.includes(keyword.toLocaleLowerCase()))) return false;
    if (config.excludeKeywords.some(keyword => normalized.includes(keyword.toLocaleLowerCase()))) return false;
    return true;
}

function messageUrl(source: string, id: number): string | null {
    try {
        const url = new URL(source);
        return url.origin + url.pathname.replace(/\/$/, '') + '/' + id;
    } catch {
        return null;
    }
}

/** Telegram 来源流键：每个频道（peer）一条独立流，游标与任务代次互不干扰。 */
export function telegramStreamKey(source: string): string {
    return `telegram:${source}`;
}

/** 原始消息键：总方案 §5.3 规定 telegram:{source_peer}:{message_id}。 */
export function telegramMessageKey(source: string, id: number): string {
    return `telegram:${source}:${id}`;
}

function messageMetadata(message: TelegramMessageLike, source: string, media: TelegramResourceMedia | null) {
    const hasMedia = Boolean(message.media);
    return {
        source,
        messageId: messageId(message),
        messageUrl: messageUrl(source, messageId(message)),
        capturedAt: message.date ? new Date(message.date * 1000).toISOString() : new Date().toISOString(),
        views: Number.isSafeInteger(message.views) ? message.views : null,
        forwards: Number.isSafeInteger(message.forwards) ? message.forwards : null,
        comments: Number.isSafeInteger(message.replies?.replies) ? message.replies?.replies : null,
        groupedId: message.groupedId == null ? null : String(message.groupedId),
        hasMedia,
        media: media || (hasMedia ? { status: 'unavailable' } : { status: 'none' }),
    };
}


function normalizedConfig(value: unknown): TelegramResourceCollectionConfig {
    const input = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    const list = (candidate: unknown) => Array.isArray(candidate) ? candidate.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean).slice(0, 50) : [];
    return {
        enabled: input.enabled !== false,
        parserProfile: 'auto',
        includeKeywords: list(input.includeKeywords),
        excludeKeywords: list(input.excludeKeywords),
        resourceTypes: list(input.resourceTypes),
        captureMedia: input.captureMedia !== false,
        splitCatalogMessages: input.splitCatalogMessages !== false,
        preserveUnknownLinks: input.preserveUnknownLinks !== false,
    };
}

export async function getTelegramResourceCollection(subscriptionId: string) {
    const result = await query(
        `SELECT s.resource_collection_enabled, s.resource_parser_config, s.resource_last_message_id,
                s.resource_last_scan_at, s.resource_last_success_at, s.resource_last_error, s.resource_last_result,
                s.resource_source_id, rs.name AS source_name
         FROM telegram_channel_subscriptions s
         LEFT JOIN resource_sources rs ON rs.id = s.resource_source_id
         WHERE s.id = $1`,
        [subscriptionId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
        enabled: Boolean(row.resource_collection_enabled),
        config: normalizedConfig({ ...row.resource_parser_config, enabled: row.resource_collection_enabled }),
        sourceId: row.resource_source_id,
        sourceName: row.source_name,
        lastMessageId: Number(row.resource_last_message_id || 0),
        lastScanAt: row.resource_last_scan_at,
        lastSuccessAt: row.resource_last_success_at,
        lastError: row.resource_last_error,
        lastResult: row.resource_last_result,
    };
}

export async function upsertTelegramResourceCollection(subscriptionId: string, input: Partial<TelegramResourceCollectionConfig> & { sourceName?: string | null }) {
    const config = normalizedConfig(input);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const subscription = await client.query('SELECT id, source, title, user_id FROM telegram_channel_subscriptions WHERE id = $1 FOR UPDATE', [subscriptionId]);
        if (!subscription.rows[0]) return null;
        const row = subscription.rows[0];
        const sourceName = String(input.sourceName || row.title || row.source || `Telegram ${subscriptionId}`).slice(0, 200);
        const existing = await client.query(
            `SELECT id FROM resource_sources
             WHERE kind = 'telegram' AND config->>'subscriptionId' = $1
             ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
            [subscriptionId],
        );
        let sourceId = existing.rows[0]?.id;
        if (!sourceId) {
            const created = await client.query(
                `INSERT INTO resource_sources (kind, name, enabled, config, created_by)
                 VALUES ('telegram', $1, $2, $3::jsonb, 'telegram-subscription') RETURNING id`,
                [sourceName, config.enabled, JSON.stringify({ subscriptionId, ...config })],
            );
            sourceId = created.rows[0].id;
        }
        await client.query(`UPDATE resource_sources SET name = $2, enabled = $3, config = $4::jsonb, updated_at = NOW() WHERE id = $1`, [sourceId, sourceName, config.enabled, JSON.stringify({ subscriptionId, ...config })]);
        const updated = await client.query(
            `UPDATE telegram_channel_subscriptions
             SET resource_collection_enabled = $2, resource_parser_config = $3::jsonb,
                 resource_source_id = $4, updated_at = NOW()
             WHERE id = $1 RETURNING resource_collection_enabled, resource_parser_config, resource_source_id`,
            [subscriptionId, config.enabled, JSON.stringify(config), sourceId],
        );
        await client.query('COMMIT');
        return { ...config, sourceId: updated.rows[0].resource_source_id };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally { client.release(); }
}

export async function collectTelegramResourceCandidates(input: { subscriptionId: string; source: string; messages: TelegramMessageLike[]; throughMessageId?: number; captureMedia?: (message: TelegramMessageLike) => Promise<TelegramResourceMedia | null> }) {
    const collection = await getTelegramResourceCollection(input.subscriptionId);
    if (!collection?.enabled || !collection.sourceId) return { candidates: 0, messages: 0, skipped: 0 };
    const config = collection.config;
    let candidates = 0;
    let messages = 0;
    let skipped = 0;
    let maxMessageId = Math.max(collection.lastMessageId, Number(input.throughMessageId || 0));
    const streamKey = telegramStreamKey(input.source);
    const items: IngestRawItem[] = [];
    for (const message of input.messages) {
        const id = messageId(message);
        if (!id || id <= collection.lastMessageId) continue;
        maxMessageId = Math.max(maxMessageId, id);
        const text = messageText(message);
        if (!matchesFilter(text, config)) { skipped += 1; continue; }
        const parsed = parseTelegramResourceMessage(message, config);
        if (!parsed.length) { skipped += 1; continue; }
        messages += 1;
        const media = config.captureMedia && input.captureMedia
            ? await input.captureMedia(message).catch(() => null)
            : null;
        candidates += parsed.length;
        // 原始消息键按总方案 §5.3：telegram:{source_peer}:{message_id}；
        // 候选键在解析阶段按拆条序号派生：telegram:{source_peer}:{message_id}:{index}。
        items.push({
            externalKey: telegramMessageKey(input.source, id),
            contentType: 'telegram_message',
            title: parsed[0]?.title ?? null,
            body: text,
            payload: {
                telegram: messageMetadata(message, input.source, media),
                resources: parsed.map(resource => ({
                    title: resource.title,
                    description: resource.description,
                    resourceType: resource.resourceType,
                    category: resource.category,
                    tags: resource.tags,
                    releaseYear: resource.releaseYear,
                    sources: resource.sources,
                    confidence: resource.confidence,
                    coverUrl: media?.coverUrl ?? null,
                    // 归一化数据沿用旧采集路径的字段形状，接管后候选指纹保持稳定，
                    // 存量候选不会因为链路切换被重置为待审核。
                    normalizedData: {
                        sources: resource.sources,
                        telegram: { source: input.source, messageId: id, messageUrl: messageUrl(input.source, id) },
                        ...(media ? { media } : {}),
                    },
                })),
            },
            mediaRefs: media ? [media] : [],
            sourceOrder: { sequence: id },
            attachmentIdentity: { peer: input.source, messageId: id },
            capturedAt: message.date ? new Date(message.date * 1000).toISOString() : null,
            parserVersion: TELEGRAM_RESOURCE_PARSER_VERSION,
        });
    }

    let ingest: { revisionsCreated: number; parseJobsEnqueued: number; unchanged: number; historicalOnly: number; cursorVersionAfter: number } | null = null;
    if (items.length) {
        // 新链路接管：采集任务 → 事务化收件（快照/修订/解析任务/游标）→ 异步解析候选。
        const created = await createCollectionTask(pool, {
            sourceId: String(collection.sourceId),
            streamKey,
            taskKind: 'scheduled',
            idempotencyKey: `telegram:${input.source}:${maxMessageId}:${items.length}`,
            params: {
                subscriptionId: input.subscriptionId,
                source: input.source,
                parserVersion: TELEGRAM_RESOURCE_PARSER_VERSION,
            },
        });
        const result = await runCollectionTaskWithItems(pool, created.task.id, items, { messageId: maxMessageId });
        ingest = result.ingest;
    }

    await query(
        `UPDATE telegram_channel_subscriptions
         SET resource_last_message_id = GREATEST(resource_last_message_id, $2),
             resource_last_scan_at = NOW(), resource_last_success_at = NOW(), resource_last_error = NULL,
             resource_last_result = $3::jsonb, updated_at = NOW()
         WHERE id = $1`,
        [input.subscriptionId, maxMessageId, JSON.stringify({
            status: 'success',
            candidates,
            messages,
            skipped,
            revisionsCreated: ingest?.revisionsCreated ?? 0,
            parseJobsEnqueued: ingest?.parseJobsEnqueued ?? 0,
            cursorVersionAfter: ingest?.cursorVersionAfter ?? null,
        })],
    );
    return { candidates, messages, skipped };
}

export const defaultTelegramResourceCollectionConfig = DEFAULT_CONFIG;
