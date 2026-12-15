export class AutomationError extends Error {
    readonly statusCode: number;

    constructor(readonly code: string, readonly currentVersion?: number, message?: string) {
        super(message || messageFor(code));
        this.name = 'AutomationError';
        this.statusCode = statusFor(code);
    }
}

function statusFor(code: string): number {
    if (code === 'INVALID_INPUT') return 400;
    if (code === 'FORBIDDEN') return 403;
    if (code === 'NOT_FOUND') return 404;
    if (code === 'LOCK_TIMEOUT') return 503;
    return 409;
}

function messageFor(code: string): string {
    const messages: Record<string, string> = {
        INVALID_INPUT: '请求参数无效',
        FORBIDDEN: '当前操作不在允许范围内',
        NOT_FOUND: '自动运营记录不存在',
        IDEMPOTENCY_CONFLICT: '幂等键已用于不同请求',
        REVISION_CONFLICT: '策略已变化，请刷新后重试',
        GATE_VERSION_CONFLICT: '开关已变化，请刷新后确认',
        CASE_VERSION_CONFLICT: '案例已变化，请刷新后确认',
        CASE_CLOSED: '案例周期已关闭',
        GATE_PAUSED: '自动评估当前已暂停',
        WATERMARK_REGRESSION: '采集水位不能回退',
        REPLAY_UNAVAILABLE: '原始修订或评估器不可用于回放',
        LOCK_TIMEOUT: '操作暂时繁忙，请使用原幂等键重试',
    };
    return messages[code] || '自动运营操作失败';
}
