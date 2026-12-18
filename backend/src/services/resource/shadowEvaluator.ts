import { AutomationError } from './automationError.js';

export const EVALUATOR_VERSION = 'shadow-v1';

export const RESOURCE_TYPES = ['影视', '课程', '游戏', '小说', '软件', '通用资源'] as const;
export type ResourceType = typeof RESOURCE_TYPES[number];

export const AUTOMATION_ACTIONS = [
    'analyzeLocal', 'sendToModel', 'copy', 'modify', 'insertAds', 'redistribute', 'commercialUse',
] as const;
export type AutomationAction = typeof AUTOMATION_ACTIONS[number];
export type ActionPermission = 'allow' | 'deny' | 'review';
export type ActionDecision = 'allow' | 'deny' | 'review' | 'not_applicable';
export type AssessmentSummary = 'blocked' | 'needs_review' | 'eligible_for_next_gate';

export const REASON_CODES = [
    'ACTION_DENIED', 'ACTION_UNSET', 'DESCRIPTION_MISSING', 'EVIDENCE_EXPIRED', 'EVIDENCE_MISSING',
    'OUT_OF_SCOPE', 'POLICY_MISSING', 'REVIEW_REQUIRED', 'SHARE_CODE_CONFLICT',
] as const;
export type ShadowReasonCode = typeof REASON_CODES[number];

export interface AutomationPolicy {
    scope: {
        /** 站点键：多站点部署时区分策略适用范围（default 为默认站点）。 */
        siteKey: string;
        resourceTypes: ResourceType[];
        validFrom: string;
        validUntil: string;
    };
    actions: Partial<Record<AutomationAction, ActionPermission>>;
    rightsEvidence: null | {
        ref: string;
        actions: AutomationAction[];
        validFrom: string;
        validUntil: string;
    };
}

export type ShadowSnapshot = {
    analyzed: true;
    resourceType: ResourceType;
    titlePresent: boolean;
    descriptionPresent: boolean;
    providers: Array<'baidu' | 'quark'>;
    linkCount: number;
    shareCodeConflict: boolean;
    fieldSources: string[];
} | {
    analyzed: false;
    reason: string;
};

export interface ShadowResult {
    summary: AssessmentSummary;
    actionResults: Record<AutomationAction, { decision: ActionDecision; reasons: ShadowReasonCode[] }>;
    evidence: Array<{ field: string; value: string | number | boolean | string[] }>;
}

export interface SnapshotInput {
    resourceType: string;
    title: string;
    description: string | null;
    sources: unknown;
    body: string | null;
    /** 请求方站点键；给出时必须与策略 scope.siteKey 一致，否则判为 OUT_OF_SCOPE。 */
    siteKey?: string;
}

/** 合法站点键：小写字母数字开头，可含下划线与连字符，最长 64 字符。 */
export const SITE_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
    return Object.keys(value).every(key => allowed.includes(key));
}

function validTimestamp(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    const match = value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/);
    if (!match) return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === `${match[1]}.${(match[2] || '').padEnd(3, '0')}Z`;
}

export function validatePolicy(value: unknown): AutomationPolicy {
    if (!isObject(value) || !hasOnlyKeys(value, ['scope', 'actions', 'rightsEvidence'])
        || !isObject(value.scope) || !hasOnlyKeys(value.scope, ['siteKey', 'resourceTypes', 'validFrom', 'validUntil'])
        || typeof value.scope.siteKey !== 'string' || !SITE_KEY_PATTERN.test(value.scope.siteKey)
        || !Array.isArray(value.scope.resourceTypes)
        || value.scope.resourceTypes.length === 0 || value.scope.resourceTypes.length > RESOURCE_TYPES.length
        || value.scope.resourceTypes.some(type => typeof type !== 'string' || !(RESOURCE_TYPES as readonly string[]).includes(type))
        || new Set(value.scope.resourceTypes).size !== value.scope.resourceTypes.length
        || !validTimestamp(value.scope.validFrom) || !validTimestamp(value.scope.validUntil)
        || Date.parse(value.scope.validFrom) >= Date.parse(value.scope.validUntil)
        || !isObject(value.actions) || !hasOnlyKeys(value.actions, AUTOMATION_ACTIONS)
        || Object.values(value.actions).some(permission => !['allow', 'deny', 'review'].includes(String(permission)))) {
        throw new AutomationError('INVALID_INPUT');
    }
    let rightsEvidence: AutomationPolicy['rightsEvidence'] = null;
    if (value.rightsEvidence !== null) {
        const evidence = value.rightsEvidence;
        if (!isObject(evidence) || !hasOnlyKeys(evidence, ['ref', 'actions', 'validFrom', 'validUntil'])
            || typeof evidence.ref !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(evidence.ref)
            || !Array.isArray(evidence.actions) || evidence.actions.length === 0 || evidence.actions.length > AUTOMATION_ACTIONS.length
            || evidence.actions.some(action => typeof action !== 'string' || !(AUTOMATION_ACTIONS as readonly string[]).includes(action))
            || new Set(evidence.actions).size !== evidence.actions.length
            || !validTimestamp(evidence.validFrom) || !validTimestamp(evidence.validUntil)
            || Date.parse(evidence.validFrom) >= Date.parse(evidence.validUntil)) {
            throw new AutomationError('INVALID_INPUT');
        }
        rightsEvidence = evidence as AutomationPolicy['rightsEvidence'];
    }
    return {
        scope: value.scope as AutomationPolicy['scope'],
        actions: value.actions as AutomationPolicy['actions'],
        rightsEvidence,
    };
}

function validDate(value: string): number | null {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : null;
}

function policyReason(policy: AutomationPolicy, action: AutomationAction, now: string, resourceType: string, siteKey?: string): ShadowReasonCode | null {
    if (siteKey !== undefined && policy.scope.siteKey !== siteKey) return 'OUT_OF_SCOPE';
    if (!policy.scope.resourceTypes.includes(resourceType as ResourceType)) return 'OUT_OF_SCOPE';
    const current = validDate(now);
    const start = validDate(policy.scope.validFrom);
    const end = validDate(policy.scope.validUntil);
    if (current === null || start === null || end === null || start >= end) return 'EVIDENCE_MISSING';
    if (current < start || current >= end) return 'EVIDENCE_EXPIRED';
    const permission = policy.actions[action];
    if (!permission) return 'ACTION_UNSET';
    if (permission === 'deny') return 'ACTION_DENIED';
    if (permission === 'review') return 'REVIEW_REQUIRED';
    const evidence = policy.rightsEvidence;
    if (!evidence || !evidence.actions.includes(action)) return 'EVIDENCE_MISSING';
    const evidenceStart = validDate(evidence.validFrom);
    const evidenceEnd = validDate(evidence.validUntil);
    if (evidenceStart === null || evidenceEnd === null || evidenceStart >= evidenceEnd) return 'EVIDENCE_MISSING';
    if (current < evidenceStart || current >= evidenceEnd) return 'EVIDENCE_EXPIRED';
    return null;
}

export function canAnalyzeLocal(policy: AutomationPolicy | null, now: string, resourceType = '通用资源', siteKey?: string): boolean {
    return policy !== null && policy.actions.analyzeLocal === 'allow'
        && policyReason(policy, 'analyzeLocal', now, resourceType, siteKey) === null;
}

function knownProvider(value: unknown): 'baidu' | 'quark' | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const item = value as Record<string, unknown>;
    if (typeof item.url !== 'string') return null;
    try {
        const url = new URL(item.url);
        if (!/^\/s\/[^/]+\/?$/.test(url.pathname)) return null;
        const host = url.hostname.toLowerCase();
        if (host === 'pan.baidu.com' || host.endsWith('.pan.baidu.com')) return 'baidu';
        if (host === 'pan.quark.cn' || host.endsWith('.pan.quark.cn')) return 'quark';
    } catch { return null; }
    return null;
}

function codeConflict(sources: unknown[]): boolean {
    const codesByShare = new Map<string, Set<string>>();
    for (const source of sources) {
        if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
        const item = source as Record<string, unknown>;
        if (knownProvider(item) === null || typeof item.url !== 'string') continue;
        try {
            const url = new URL(item.url);
            const codeInUrl = url.searchParams.get('pwd') || url.searchParams.get('pass') || '';
            url.search = '';
            url.hash = '';
            const key = url.toString();
            const explicitCode = typeof item.extractionCode === 'string' ? item.extractionCode.trim() : '';
            const code = explicitCode || codeInUrl;
            if (!code) continue;
            const codes = codesByShare.get(key) || new Set<string>();
            codes.add(code);
            codesByShare.set(key, codes);
        } catch { continue; }
    }
    return Array.from(codesByShare.values()).some(codes => codes.size > 1);
}

export function buildSnapshot(
    policy: AutomationPolicy | null,
    now: string,
    input: SnapshotInput,
): ShadowSnapshot {
    if (!(RESOURCE_TYPES as readonly string[]).includes(input.resourceType)) return { analyzed: false, reason: 'OUT_OF_SCOPE' };
    const resourceType = input.resourceType as ResourceType;
    if (policy && input.siteKey !== undefined && policy.scope.siteKey !== input.siteKey) {
        return { analyzed: false, reason: 'OUT_OF_SCOPE' };
    }
    if (!canAnalyzeLocal(policy, now, resourceType, input.siteKey)) {
        const reason = policy === null ? 'POLICY_MISSING' : policyReason(policy, 'analyzeLocal', now, resourceType) || 'ACTION_DENIED';
        return { analyzed: false, reason };
    }
    const sourceList = Array.isArray(input.sources) ? input.sources : [];
    const providers = Array.from(new Set(sourceList.map(knownProvider).filter((value): value is 'baidu' | 'quark' => value !== null))).sort();
    return {
        analyzed: true,
        resourceType,
        titlePresent: input.title.trim().length > 0,
        descriptionPresent: typeof input.description === 'string' && input.description.trim().length > 0,
        providers,
        linkCount: sourceList.filter(source => knownProvider(source) !== null).length,
        shareCodeConflict: codeConflict(sourceList),
        fieldSources: ['candidate.resourceType', 'candidate.title', 'candidate.description', 'candidate.sources'],
    };
}

function emptyResults(): ShadowResult['actionResults'] {
    return Object.fromEntries(AUTOMATION_ACTIONS.map(action => [action, { decision: 'not_applicable', reasons: [] }])) as unknown as ShadowResult['actionResults'];
}

export function evaluateShadow(policy: AutomationPolicy | null, now: string, snapshot: ShadowSnapshot, siteKey?: string): ShadowResult {
    const actionResults = emptyResults();
    if (!policy) {
        actionResults.analyzeLocal = { decision: 'review', reasons: ['POLICY_MISSING'] };
        return { summary: 'needs_review', actionResults, evidence: [] };
    }
    if (siteKey !== undefined && policy.scope.siteKey !== siteKey) {
        actionResults.analyzeLocal = { decision: 'deny', reasons: ['OUT_OF_SCOPE'] };
        return {
            summary: 'blocked', actionResults,
            evidence: [{ field: 'analysis', value: 'withheld' }],
        };
    }
    if (!snapshot.analyzed) {
        const reason = REASON_CODES.includes(snapshot.reason as ShadowReasonCode)
            ? snapshot.reason as ShadowReasonCode : 'EVIDENCE_MISSING';
        const decision: ActionDecision = ['ACTION_DENIED', 'OUT_OF_SCOPE'].includes(reason) ? 'deny' : 'review';
        actionResults.analyzeLocal = { decision, reasons: [reason] };
        return {
            summary: decision === 'deny' ? 'blocked' : 'needs_review', actionResults,
            evidence: [{ field: 'analysis', value: 'withheld' }],
        };
    }
    const analyzeReason = policyReason(policy, 'analyzeLocal', now, snapshot.resourceType, siteKey);
    if (analyzeReason) {
        const decision: ActionDecision = analyzeReason === 'ACTION_DENIED' || analyzeReason === 'OUT_OF_SCOPE' ? 'deny' : 'review';
        actionResults.analyzeLocal = { decision, reasons: [analyzeReason] };
        return {
            summary: decision === 'deny' ? 'blocked' : 'needs_review', actionResults,
            evidence: [
                { field: 'resourceType', value: snapshot.resourceType },
                { field: 'titlePresent', value: snapshot.titlePresent },
                { field: 'descriptionPresent', value: snapshot.descriptionPresent },
            ],
        };
    }
    actionResults.analyzeLocal = { decision: 'allow', reasons: [] };
    const copyReason = policyReason(policy, 'copy', now, snapshot.resourceType, siteKey);
    if (copyReason) {
        const decision: ActionDecision = copyReason === 'ACTION_DENIED' || copyReason === 'OUT_OF_SCOPE' ? 'deny' : 'review';
        actionResults.copy = { decision, reasons: [copyReason] };
    } else if (snapshot.shareCodeConflict) {
        actionResults.copy = { decision: 'review', reasons: ['SHARE_CODE_CONFLICT'] };
    } else if (snapshot.linkCount === 0 || snapshot.providers.length === 0) {
        actionResults.copy = { decision: 'deny', reasons: ['OUT_OF_SCOPE'] };
    } else {
        actionResults.copy = { decision: 'allow', reasons: [] };
    }
    const evidence: ShadowResult['evidence'] = [
        { field: 'resourceType', value: snapshot.resourceType },
        { field: 'titlePresent', value: snapshot.titlePresent },
        { field: 'descriptionPresent', value: snapshot.descriptionPresent },
        { field: 'providers', value: snapshot.providers },
        { field: 'linkCount', value: snapshot.linkCount },
        { field: 'shareCodeConflict', value: snapshot.shareCodeConflict },
    ];
    if (!snapshot.descriptionPresent) evidence.push({ field: 'description', value: 'DESCRIPTION_MISSING' });
    if (actionResults.copy.reasons.includes('SHARE_CODE_CONFLICT')) {
        evidence.push({ field: 'shareCodeConflict', value: true });
    }
    const active = [actionResults.analyzeLocal, actionResults.copy];
    const summary: AssessmentSummary = active.some(result => result.decision === 'deny') ? 'blocked'
        : active.some(result => result.decision === 'review') ? 'needs_review' : 'eligible_for_next_gate';
    return { summary, actionResults, evidence };
}
