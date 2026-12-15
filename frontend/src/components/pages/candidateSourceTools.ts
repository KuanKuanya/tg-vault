import type { ResourceCandidate } from '../../services/resourceApi';

export interface CollectedShare {
    provider: 'quark' | 'baidu';
    url: string;
    code?: string;
    conflict: boolean;
}

const sharePattern = /^https:\/\/(pan\.quark\.cn|pan\.baidu\.com)\/s\/([a-zA-Z0-9_-]{1,128})\/?(?:[?#][^\s\\]*)?$/i;
const codePattern = /^[a-z0-9]{3,16}$/i;
const followingCode = /^[\s,，;；（(【:：]*(?:提取码|访问码|提取密码|pwd)\s*(?:[:：=]|是)?\s*([a-z0-9]{3,16})(?![a-z0-9])/i;

export function collectedShares(candidate: ResourceCandidate): CollectedShare[] {
    const shares = new Map<string, { provider: CollectedShare['provider']; passwords: Set<string>; codes: Set<string> }>();
    const add = (link: unknown, code: unknown) => {
        if (typeof link !== 'string' || link.length > 4096) return;
        const match = sharePattern.exec(link.trim());
        if (!match) return;
        const domain = match[1].toLowerCase();
        const url = `https://${domain}/s/${match[2]}`;
        const provider = domain === 'pan.quark.cn' ? 'quark' : 'baidu';
        const share = shares.get(url) ?? { provider, passwords: new Set<string>(), codes: new Set<string>() };
        for (const value of new URL(link).searchParams.getAll('pwd')) {
            if (codePattern.test(value)) share.passwords.add(value);
        }
        if (typeof code === 'string' && codePattern.test(code.trim())) share.codes.add(code.trim());
        shares.set(url, share);
    };
    const parser = candidate.rawContent?.payload?.parser;
    const parsed = parser && typeof parser === 'object' && 'sources' in parser ? parser.sources : null;
    for (const sources of [candidate.normalizedData?.sources, parsed]) {
        if (!Array.isArray(sources)) continue;
        for (const source of sources) add(source?.url, source?.extractionCode);
    }
    const body = candidate.rawContent?.body || '';
    for (const match of body.matchAll(/https?:\/\/[^\s<>"'`，。；、）】」』]+/gi)) {
        const end = match.index + match[0].length;
        const code = followingCode.exec(body.slice(end, end + 60))?.[1];
        add(match[0].replace(/[\]}>),.;!?！？」]+$/g, ''), code);
    }
    return Array.from(shares, ([url, { provider, passwords, codes }]) => {
        const conflict = new Set([...passwords, ...codes]).size > 1;
        const password = passwords.values().next().value;
        const code = password || (!conflict ? codes.values().next().value : undefined);
        return { provider, url: password ? `${url}?pwd=${password}` : url, code, conflict };
    });
}

const webLinks = /(?:https?:\/\/|www\.|t\.me\/|pan\.(?:quark\.cn|baidu\.com)\/)[^\s，。；、）】]+/gi;
const accessCodes = /(?:提取码|访问码|提取密码|\bpwd\b)\s*(?:[:：=]|是)?\s*[a-z0-9]{3,16}(?![a-z0-9])/gi;
const socialPrompt = /(?:^|[\s|｜,，。;；!！👉📣🔥⭐📢🎁])(?:(?:欢迎|请|点击)?(?:关注|订阅|加入)(?:我|本频道|更多|频道|群|公众号|\s|@)|加群|进群|扫码关注|限时领取|(?:follow|subscribe|join)\s+(?:our|my|@)).*$/iu;
const promoLabel = /(?:^|[\s|｜,，。;；!！👉📣🔥⭐📢🎁])(?:【(?:推广|广告)】|(?:推广|广告|广告合作|商务合作|频道|公众号|来源|福利群|交流群)\s*[:：@]).*$/u;
const linkLabel = /(?:(?:百度|夸克)(?:网盘)?)?(?:下载地址|下载链接|分享链接|链接|网盘地址)\s*[:：]?\s*$/;
const orphanedLabel = /^(?:(?:百度|夸克)(?:网盘)?|频道|提取码|访问码|推广|广告|@[a-z0-9_]{4,})$/i;

export function cleanCandidateText(value: string): string {
    return value.split(/\r?\n/).map(line => line
        .replace(webLinks, '')
        .replace(accessCodes, '')
        .replace(socialPrompt, '')
        .replace(promoLabel, '')
        .replace(linkLabel, '')
        .trim()
        .replace(/^[👉🔗📣📢🔥⭐🎁|｜:：]+|[|｜:：👉🔗📣📢🔥⭐🎁]+$/gu, '')
        .trim())
        .filter(line => line && !orphanedLabel.test(line))
        .join('\n');
}
