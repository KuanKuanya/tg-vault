import crypto from 'node:crypto';
import { CollectorError } from './collectorTypes.js';

/**
 * Webhook 签名校验（总方案 §5.3「Webhook / 自定义 API」、§5.4）。
 *
 * - HMAC-SHA256，签名内容为 `{timestamp}.{rawBody}`；
 * - 签名头支持 `sha256=<hex>` 与裸 hex 两种写法；
 * - 时间戳超出重放窗口直接拒绝（`WEBHOOK_REPLAYED`）。
 */

export const DEFAULT_WEBHOOK_REPLAY_WINDOW_SECONDS = 300;

export interface WebhookSignatureInput {
    /** 签名密钥（来源配置中的 secret，服务端解密后使用）。 */
    secret: string;
    /** 原始请求体（必须与签名时逐字节一致）。 */
    body: string;
    /** `X-Webhook-Signature` 头。 */
    signature: string | null | undefined;
    /** `X-Webhook-Timestamp` 头（秒或毫秒时间戳）。 */
    timestamp: string | null | undefined;
    /** 重放窗口（秒）。 */
    replayWindowSeconds?: number;
    /** 当前时间（毫秒），测试可注入。 */
    nowMs?: number;
}

export interface WebhookSignatureResult {
    ok: boolean;
    code?: string;
    message?: string;
    /** 规范化后的时间戳（秒）。 */
    timestampSeconds?: number;
}

function normalizeSignature(value: string): string {
    const trimmed = value.trim();
    const prefixed = /^sha256=/i.test(trimmed) ? trimmed.slice('sha256='.length) : trimmed;
    return prefixed.toLowerCase();
}

/** 解析时间戳（秒或毫秒）。 */
export function parseWebhookTimestamp(value: string): number | null {
    const numeric = Number(value.trim());
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    // 大于 1e11 视为毫秒。
    return numeric > 1e11 ? Math.floor(numeric / 1000) : Math.floor(numeric);
}

/** 计算期望签名。 */
export function computeWebhookSignature(secret: string, timestamp: string, body: string): string {
    return crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex');
}

/** 校验结果（不抛错版本）。 */
export function checkWebhookSignature(input: WebhookSignatureInput): WebhookSignatureResult {
    if (!input.secret) {
        return { ok: false, code: 'WEBHOOK_SIGNATURE_INVALID', message: '来源未配置签名密钥' };
    }
    if (!input.signature) {
        return { ok: false, code: 'WEBHOOK_SIGNATURE_INVALID', message: '缺少签名头' };
    }
    if (!input.timestamp) {
        return { ok: false, code: 'WEBHOOK_SIGNATURE_INVALID', message: '缺少时间戳头' };
    }
    const timestampSeconds = parseWebhookTimestamp(input.timestamp);
    if (timestampSeconds === null) {
        return { ok: false, code: 'WEBHOOK_SIGNATURE_INVALID', message: '时间戳格式无效' };
    }
    const windowSeconds = input.replayWindowSeconds ?? DEFAULT_WEBHOOK_REPLAY_WINDOW_SECONDS;
    const nowMs = input.nowMs ?? Date.now();
    const skewSeconds = Math.abs(nowMs / 1000 - timestampSeconds);
    if (skewSeconds > windowSeconds) {
        return { ok: false, code: 'WEBHOOK_REPLAYED', message: '请求时间戳超出重放窗口' };
    }
    const provided = normalizeSignature(input.signature);
    const expected = computeWebhookSignature(input.secret, String(timestampSeconds), input.body);
    const providedBuffer = Buffer.from(provided, 'utf8');
    const expectedBuffer = Buffer.from(expected, 'utf8');
    if (providedBuffer.length !== expectedBuffer.length
        || !crypto.timingSafeEqual(providedBuffer, expectedBuffer)) {
        return { ok: false, code: 'WEBHOOK_SIGNATURE_INVALID', message: '签名校验失败' };
    }
    return { ok: true, timestampSeconds };
}

/** 校验 Webhook 签名；失败时抛带稳定错误码的 CollectorError。 */
export function verifyWebhookSignature(input: WebhookSignatureInput): { timestampSeconds: number } {
    const result = checkWebhookSignature(input);
    if (!result.ok) {
        throw new CollectorError(result.message ?? '签名校验失败', 401, result.code ?? 'WEBHOOK_SIGNATURE_INVALID');
    }
    return { timestampSeconds: result.timestampSeconds as number };
}
