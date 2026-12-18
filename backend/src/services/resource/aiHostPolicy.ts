/**
 * M5 AI 辅助内容理解：Ollama 主机白名单（总方案 §13.2）。
 *
 * 背景与边界：
 * - AI 只允许访问本机/内网的 Ollama。`baseUrl` 必须命中显式主机白名单；
 * - **HTTP 与 HTTPS 都必须通过同一份主机白名单校验**：使用 https 不得成为绕过白名单的借口，
 *   否则配置一个公网 https 地址就等于把内容外发；
 * - 禁止 URL 内嵌用户名密码、query、hash 与非根路径，避免把凭据或额外参数带进模型请求；
 * - 允许列表由内置常量加上「配置里额外允许的主机」组成，额外列表同样受同一套 URL 形态校验约束。
 *
 * 本模块只做判定，不发起任何网络请求。
 */

/** 内置允许的主机（与总方案 §13.2 列出的本地/内网地址一致）。 */
export const AI_ALLOWED_HOSTS: readonly string[] = [
    '127.0.0.1',
    'localhost',
    '::1',
    'host.docker.internal',
    'ollama',
];

/** 主机白名单校验失败（带稳定错误码）。 */
export class AiHostPolicyError extends Error {
    readonly statusCode: number;
    readonly code: string;

    constructor(code: string, message: string, statusCode = 400) {
        super(message);
        this.name = 'AiHostPolicyError';
        this.code = code;
        this.statusCode = statusCode;
    }
}

/** 去掉 IPv6 字面量的方括号，便于与白名单比较。 */
export function normalizeAiHostname(hostname: string): string {
    const trimmed = hostname.trim().toLowerCase();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) return trimmed.slice(1, -1);
    return trimmed;
}

/** 判断主机是否命中允许列表（内置 + 额外列表）。 */
export function isAllowedAiHost(hostname: string, extraAllowedHosts: readonly string[] = []): boolean {
    const host = normalizeAiHostname(hostname);
    if (!host) return false;
    if (AI_ALLOWED_HOSTS.includes(host)) return true;
    return extraAllowedHosts.some(entry => normalizeAiHostname(entry) === host);
}

/**
 * 校验并规范化 Ollama 基础地址。
 *
 * 允许的形态：`http(s)://<白名单主机>[:端口][/]`，其余一律拒绝。
 * 返回值是去掉尾部斜杠的 `origin`，便于直接拼接 `/api/tags`、`/api/chat`。
 */
export function assertAllowedAiBaseUrl(rawUrl: string, extraAllowedHosts: readonly string[] = []): string {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        throw new AiHostPolicyError('AI_BASE_URL_INVALID', 'Ollama 地址不能为空');
    }
    let url: URL;
    try {
        url = new URL(rawUrl.trim());
    } catch {
        throw new AiHostPolicyError('AI_BASE_URL_INVALID', 'Ollama 地址格式无效');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new AiHostPolicyError('AI_BASE_URL_PROTOCOL_NOT_ALLOWED', 'Ollama 地址只允许 http 或 https');
    }
    // 主机白名单是首要边界：先判定主机，再判形态，避免「路径不合法」掩盖「主机不允许」。
    const host = normalizeAiHostname(url.hostname);
    if (!isAllowedAiHost(host, extraAllowedHosts)) {
        throw new AiHostPolicyError('AI_BASE_URL_HOST_NOT_ALLOWED',
            `Ollama 主机 ${host || '(空)'} 不在允许列表内（HTTP 与 HTTPS 适用同一白名单）`);
    }
    if (url.username || url.password) {
        throw new AiHostPolicyError('AI_BASE_URL_CREDENTIALS_NOT_ALLOWED', 'Ollama 地址不得内嵌用户名或密码');
    }
    if (url.search) {
        throw new AiHostPolicyError('AI_BASE_URL_QUERY_NOT_ALLOWED', 'Ollama 地址不得包含查询参数');
    }
    if (url.hash) {
        throw new AiHostPolicyError('AI_BASE_URL_HASH_NOT_ALLOWED', 'Ollama 地址不得包含片段');
    }
    if (url.pathname !== '/' && url.pathname !== '') {
        throw new AiHostPolicyError('AI_BASE_URL_PATH_NOT_ALLOWED', 'Ollama 地址只能包含协议、主机和端口');
    }
    return url.origin;
}
