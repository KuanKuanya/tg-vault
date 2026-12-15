const messages = {
    AUTH_EXPIRED: 'Provider authentication expired.',
    ACCESS_DENIED: 'Provider access denied.',
    SOURCE_NOT_FOUND: 'Source not found.',
    TARGET_NOT_FOUND: 'Target not found.',
    QUOTA_EXCEEDED: 'Provider quota exceeded.',
    RATE_LIMITED: 'Provider rate limit reached.',
    NETWORK_TIMEOUT: 'Provider request timed out.',
    PROVIDER_UNAVAILABLE: 'Provider unavailable.',
    PROVIDER_REJECTED: 'Provider rejected the request.',
    MISSING_CONFIRMATION_ID: 'Provider confirmation ID missing.',
    CONFLICT: 'Provider operation conflict.',
    UNKNOWN_REMOTE_STATE: 'Remote write requires reconciliation.',
    SHARE_UNSUPPORTED: 'Sharing is not supported.',
    SHARE_INVALID: 'Share is invalid.',
    HASH_MISMATCH: 'File hash mismatch.',
};

export type PanErrorCode = keyof typeof messages;

export interface PanErrorShape {
    code: PanErrorCode;
    message: string;
    retryable: boolean;
    providerCode: string | null;
    retryAfterMs: number | null;
    requestId: string;
}

interface PanErrorOptions {
    providerCode?: string | null;
    retryAfterMs?: number | null;
}

export class PanError extends Error implements PanErrorShape {
    readonly retryable: boolean;
    readonly providerCode: string | null;
    readonly retryAfterMs: number | null;

    constructor(readonly code: PanErrorCode, readonly requestId: string, options: PanErrorOptions = {}) {
        super(messages[code]);
        this.name = 'PanError';
        this.retryable = code === 'RATE_LIMITED' || code === 'NETWORK_TIMEOUT' || code === 'PROVIDER_UNAVAILABLE';
        const { providerCode, retryAfterMs } = options;
        this.providerCode = providerCode && /^[a-zA-Z0-9_-]{1,64}$/.test(providerCode) ? providerCode : null;
        this.retryAfterMs = this.retryable && retryAfterMs != null && Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0
            ? retryAfterMs : null;
    }
}

function httpErrorCode(status: number, resource: 'source' | 'target'): PanErrorCode {
    switch (status) {
        case 401: return 'AUTH_EXPIRED';
        case 403: return 'ACCESS_DENIED';
        case 404: return resource === 'source' ? 'SOURCE_NOT_FOUND' : 'TARGET_NOT_FOUND';
        case 408:
        case 504: return 'NETWORK_TIMEOUT';
        case 409: return 'CONFLICT';
        case 429: return 'RATE_LIMITED';
        default: return status >= 500 && status < 600 ? 'PROVIDER_UNAVAILABLE' : 'PROVIDER_REJECTED';
    }
}

export function mapPanError(input: PanErrorOptions & {
    requestId: string;
    httpStatus: number;
    resource?: 'source' | 'target';
    providerCodes?: ReadonlyMap<string, PanErrorCode>;
    ambiguousWrite?: boolean;
}): PanError {
    const { requestId, providerCode, providerCodes, httpStatus, retryAfterMs } = input;
    const mapped = providerCode ? providerCodes?.get(providerCode) : undefined;
    const code = input.ambiguousWrite ? 'UNKNOWN_REMOTE_STATE' : mapped ?? httpErrorCode(httpStatus, input.resource ?? 'source');
    return new PanError(code, requestId, { providerCode: mapped ? providerCode : null, retryAfterMs });
}

export function requireConfirmationId(id: string | null | undefined, requestId: string): string {
    const confirmed = id?.trim();
    if (!confirmed) throw new PanError('MISSING_CONFIRMATION_ID', requestId);
    return confirmed;
}
