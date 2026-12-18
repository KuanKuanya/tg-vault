import { decodeHtmlEntities, normalizeText } from './adapterUtil.js';

/**
 * 极简 HTML 工具：只做「去脚本 → 抽文本 → 取链接 → 取字段」四件事。
 *
 * 不执行页面脚本、不加载外部资源（总方案 §5.4「HTML 解析前清理脚本/样式；不执行页面 JS」）。
 */

const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const RAW_TEXT_TAGS = new Set(['script', 'style']);

export interface HtmlNode {
    tag: string;
    attrs: Record<string, string>;
    children: HtmlNode[];
    text: string;
}

/** 解析 HTML 为轻量节点树（忽略注释与 DOCTYPE）。 */
export function parseHtml(html: string): HtmlNode[] {
    const roots: HtmlNode[] = [];
    const stack: HtmlNode[] = [];
    let index = 0;

    const pushText = (value: string) => {
        if (!value) return;
        const parent = stack[stack.length - 1];
        if (!parent) return;
        parent.text += value;
    };

    while (index < html.length) {
        const lt = html.indexOf('<', index);
        if (lt < 0) {
            pushText(html.slice(index));
            break;
        }
        if (lt > index) pushText(html.slice(index, lt));

        if (html.startsWith('<!--', lt)) {
            const end = html.indexOf('-->', lt + 4);
            index = end < 0 ? html.length : end + 3;
            continue;
        }
        if (html.startsWith('<!', lt)) {
            const end = html.indexOf('>', lt);
            index = end < 0 ? html.length : end + 1;
            continue;
        }
        const gt = html.indexOf('>', lt);
        if (gt < 0) {
            pushText(html.slice(lt));
            break;
        }
        const raw = html.slice(lt + 1, gt).trim();
        const closing = raw.startsWith('/');
        const selfClosing = raw.endsWith('/');
        const body = closing ? raw.slice(1) : (selfClosing ? raw.slice(0, -1) : raw);
        const spaceIndex = body.search(/\s/);
        const tag = (spaceIndex < 0 ? body : body.slice(0, spaceIndex)).toLowerCase();
        const attrText = spaceIndex < 0 ? '' : body.slice(spaceIndex + 1);

        if (!tag) {
            index = gt + 1;
            continue;
        }

        if (closing) {
            for (let depth = stack.length - 1; depth >= 0; depth -= 1) {
                if (stack[depth].tag === tag) {
                    stack.length = depth;
                    break;
                }
            }
            index = gt + 1;
            continue;
        }

        const node: HtmlNode = { tag, attrs: parseAttributes(attrText), children: [], text: '' };
        const parent = stack[stack.length - 1];
        if (parent) parent.children.push(node);
        else roots.push(node);

        if (!VOID_TAGS.has(tag) && !selfClosing) {
            if (RAW_TEXT_TAGS.has(tag)) {
                const closeTag = `</${tag}`;
                const end = html.toLowerCase().indexOf(closeTag, gt + 1);
                const rawText = end < 0 ? html.slice(gt + 1) : html.slice(gt + 1, end);
                node.text = rawText;
                if (end < 0) {
                    index = html.length;
                } else {
                    const closeEnd = html.indexOf('>', end);
                    index = closeEnd < 0 ? html.length : closeEnd + 1;
                }
                continue;
            }
            stack.push(node);
        }
        index = gt + 1;
    }
    return roots;
}

function parseAttributes(text: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let match = pattern.exec(text);
    while (match) {
        const name = match[1].toLowerCase();
        const value = match[3] ?? match[4] ?? match[5] ?? '';
        attrs[name] = decodeHtmlEntities(value);
        match = pattern.exec(text);
    }
    return attrs;
}

/** 去掉 script/style 节点（返回处理后的 HTML 文本）。 */
export function stripScripts(html: string): string {
    return serialize(parseHtml(html), true);
}

function serialize(nodes: HtmlNode[], skipRaw: boolean): string {
    return nodes.map(node => serializeNode(node, skipRaw)).join('');
}

function serializeNode(node: HtmlNode, skipRaw: boolean): string {
    if (skipRaw && RAW_TEXT_TAGS.has(node.tag)) return '';
    const attrs = Object.entries(node.attrs)
        .map(([key, value]) => (value ? ` ${key}="${escapeAttribute(value)}"` : ` ${key}`))
        .join('');
    const inner = `${node.text}${node.children.map(child => serializeNode(child, skipRaw)).join('')}`;
    if (VOID_TAGS.has(node.tag)) return `<${node.tag}${attrs}>`;
    return `<${node.tag}${attrs}>${inner}</${node.tag}>`;
}

function escapeAttribute(value: string): string {
    return value.replace(/"/g, '&quot;');
}

/** 抽取纯文本（去脚本、折叠空白）。 */
export function extractText(html: string): string {
    const collect = (nodes: HtmlNode[]): string => nodes
        .filter(node => !RAW_TEXT_TAGS.has(node.tag))
        .map(node => `${node.text} ${node.children.map(child => collect([child])).join(' ')}`)
        .join(' ');
    return normalizeText(decodeHtmlEntities(collect(parseHtml(html))));
}

/** 简单选择器：tag / #id / .class 的后代链，例如 `article .content`。 */
interface SimpleSelector {
    tag: string | null;
    id: string | null;
    classes: string[];
}

function parseSelector(selector: string): SimpleSelector[] {
    return selector.trim().split(/\s+/).filter(Boolean).map(part => {
        const result: SimpleSelector = { tag: null, id: null, classes: [] };
        const pattern = /([a-zA-Z][-a-zA-Z0-9]*)|#([-\w]+)|\.([-\w]+)/g;
        let match = pattern.exec(part);
        while (match) {
            if (match[1]) result.tag = match[1].toLowerCase();
            else if (match[2]) result.id = match[2];
            else if (match[3]) result.classes.push(match[3]);
            match = pattern.exec(part);
        }
        return result;
    });
}

function matches(node: HtmlNode, selector: SimpleSelector): boolean {
    if (selector.tag && node.tag !== selector.tag) return false;
    if (selector.id && node.attrs.id !== selector.id) return false;
    for (const className of selector.classes) {
        const classes = (node.attrs.class ?? '').split(/\s+/);
        if (!classes.includes(className)) return false;
    }
    return true;
}

function walk(nodes: HtmlNode[], visit: (node: HtmlNode) => void): void {
    for (const node of nodes) {
        visit(node);
        walk(node.children, visit);
    }
}

function selectNodes(root: HtmlNode[], selector: string): HtmlNode[] {
    const chain = parseSelector(selector);
    if (!chain.length) return [];
    const results: HtmlNode[] = [];

    const tryMatch = (node: HtmlNode, index: number): boolean => {
        if (!matches(node, chain[index])) return false;
        if (index === 0) return true;
        let found = false;
        walk(node.children, child => {
            if (!found && tryMatch(child, index - 1)) found = true;
        });
        return found;
    };

    walk(root, node => {
        if (tryMatch(node, chain.length - 1)) results.push(node);
    });
    return results;
}

/** 取第一个匹配节点的文本。 */
export function selectText(html: string, selector: string): string | null {
    const nodes = selectNodes(parseHtml(html), selector);
    if (!nodes.length) return null;
    const node = nodes[0];
    const text = normalizeText(`${node.text} ${node.children.map(child => extractText(serializeNode(child, true))).join(' ')}`);
    return text || null;
}

/** 取第一个匹配节点的 HTML。 */
export function selectHtml(html: string, selector: string): string | null {
    const nodes = selectNodes(parseHtml(html), selector);
    if (!nodes.length) return null;
    return serializeNode(nodes[0], true);
}

/** 取第一个匹配节点的属性。 */
export function selectAttribute(html: string, selector: string, attribute: string): string | null {
    const nodes = selectNodes(parseHtml(html), selector);
    if (!nodes.length) return null;
    const value = nodes[0].attrs[attribute.toLowerCase()];
    return value ? decodeHtmlEntities(value) : null;
}

/** 列出页面中的链接（相对地址按 baseUrl 解析为绝对地址）。 */
export function findLinks(html: string, baseUrl: string): Array<{ href: string; text: string }> {
    const links: Array<{ href: string; text: string }> = [];
    const root = parseHtml(html);
    walk(root, node => {
        if (node.tag !== 'a') return;
        const href = node.attrs.href;
        if (!href) return;
        if (/^(javascript:|mailto:|tel:|#)/i.test(href)) return;
        let absolute: string;
        try {
            absolute = new URL(href, baseUrl).toString();
        } catch {
            return;
        }
        links.push({ href: absolute, text: normalizeText(node.text, 500) });
    });
    return links;
}
