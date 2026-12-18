import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiActionError } from '../../services/apiActionError';
import {
    aiApi,
    type AiConfig,
    type AiEvidence,
    type AiFlag,
    type AiJob,
    type AiJobStatus,
    type AiSuggestion,
    type AiSuggestionDecision,
    type AiTask,
} from '../../services/resourceAiApi';
import type { ResourceCandidate } from '../../services/resourceApi';
import { Button } from '../ui/Button';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { Check, Info, Sparkles, X } from '../ui/icons';
import { dateOf } from './resourceCandidateFormat';

/**
 * M5 AI 辅助理解面板（plan §13）。
 *
 * AI 只是建议能力层：这里只渲染建议、证据与采纳结果，不提供发布/删除/改权限的入口，
 * 也不在前端拼装模型请求。所有失败都原样展示后端返回的 error 文案与错误码。
 */

/** 后端错误码白名单：命中才用本地文案解释，否则直接展示后端原文。 */
const AI_ERROR_CODES: readonly string[] = [
    'AI_DISABLED', 'AI_HOST_NOT_ALLOWED', 'AI_MODEL_NOT_FOUND', 'AI_SCHEMA_INVALID',
    'AI_EVIDENCE_MISMATCH', 'AI_RATE_LIMITED', 'AI_CIRCUIT_OPEN', 'AI_NOT_PERMITTED',
    'AI_TARGET_STALE', 'AI_BUDGET_EXCEEDED', 'AI_SUGGESTION_STALE', 'AI_NOT_ADOPTABLE',
];

/** 建议字段白名单：命中才用本地文案，否则展示后端给的字段名。 */
const AI_FIELDS: readonly string[] = [
    'title', 'description', 'summary', 'resourceType', 'category', 'releaseYear', 'tags',
    'imageType', 'contentCategory', 'ocr', 'quality', 'ad', 'nsfw', 'flags',
];

/** 建议标记白名单。 */
const AI_FLAGS: readonly string[] = ['ad', 'promo', 'risk', 'mismatch', 'missing_info'];

/** 仍在执行中的任务状态：这些状态会继续轮询。 */
const PENDING_JOB_STATUSES: readonly AiJobStatus[] = ['queued', 'running'];

/** 审核页里允许落地 AI 建议的候选状态。 */
const ADOPTABLE_STATUSES: readonly string[] = ['draft', 'reviewing'];

const OFFERED_TASKS: readonly AiTask[] = ['enrich', 'ad_detect'];

interface AiAssistPanelProps {
    /** 当前页候选列表，供面板挑选目标。 */
    candidates: ResourceCandidate[];
    /** 页面选中的候选（由页面持有状态）。 */
    candidate: ResourceCandidate | null;
    /** 选择目标候选的回调。 */
    onSelectCandidate: (candidateId: string) => void;
}

function mergeSuggestions(current: AiSuggestion[], incoming: AiSuggestion[]): AiSuggestion[] {
    const map = new Map(current.map(item => [item.id, item]));
    for (const item of incoming) map.set(item.id, item);
    return [...map.values()];
}

/**
 * 标记的真实形状由后端决定：可能是标记数组，也可能是标记对象。
 * 这里统一读成 `{ type, detail }[]`，绝不对未知形状调用数组方法。
 */
function readFlags(raw: unknown): AiFlag[] {
    if (Array.isArray(raw)) {
        return raw
            .filter(item => !!item && typeof item === 'object')
            .map(item => {
                const flag = item as { type?: unknown; detail?: unknown };
                return {
                    type: typeof flag.type === 'string' ? flag.type : '',
                    detail: typeof flag.detail === 'string' ? flag.detail : undefined,
                };
            })
            .filter(flag => flag.type !== '');
    }
    if (raw && typeof raw === 'object') {
        return Object.entries(raw as Record<string, unknown>).map(([type, detail]) => ({
            type,
            detail: typeof detail === 'string' ? detail : detail == null ? undefined : JSON.stringify(detail),
        }));
    }
    return [];
}

/** 证据同样按实际形状读取，避免对对象调用数组方法。 */
function readEvidence(raw: unknown): AiEvidence[] {
    if (!Array.isArray(raw)) return [];
    return raw
        .filter(item => !!item && typeof item === 'object')
        .map(item => {
            const evidence = item as { line?: unknown; quote?: unknown };
            return {
                line: typeof evidence.line === 'number' ? evidence.line : undefined,
                quote: typeof evidence.quote === 'string' ? evidence.quote : undefined,
            };
        });
}

function renderValue(value: unknown): string {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (Array.isArray(value)) return value.map(item => typeof item === 'string' ? item : JSON.stringify(item)).join(', ');
    return JSON.stringify(value);
}

export function AiAssistPanel({ candidates, candidate, onSelectCandidate }: AiAssistPanelProps) {
    const { t } = useTranslation();
    const [config, setConfig] = useState<AiConfig | null>(null);
    const [enabled, setEnabled] = useState<boolean | null>(null);
    const [configError, setConfigError] = useState<string | null>(null);
    const [jobs, setJobs] = useState<AiJob[]>([]);
    const [suggestions, setSuggestions] = useState<AiSuggestion[]>([]);
    const [loading, setLoading] = useState(false);
    const [listError, setListError] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [task, setTask] = useState<AiTask>('enrich');
    const [picked, setPicked] = useState<string[]>([]);
    const [skipped, setSkipped] = useState<Array<{ id: string; reason: string }>>([]);
    const [pollingJobId, setPollingJobId] = useState<string | null>(null);

    /** 后端文案优先：命中已知错误码时用本地解释，并始终附带后端原文与错误码。 */
    const describeFailure = (cause: unknown, fallbackKey: string): string => {
        const code = cause instanceof ApiActionError ? cause.code : undefined;
        const summary = code && AI_ERROR_CODES.includes(code)
            ? t(`resourceReview.ai.errors.${code}`)
            : t(fallbackKey);
        if (cause instanceof ApiActionError) {
            return code ? `${summary} — ${cause.message}（${code}）` : `${summary} — ${cause.message}`;
        }
        if (cause instanceof Error && cause.message) return `${summary} — ${cause.message}`;
        return summary;
    };

    const candidateId = candidate?.id ?? '';
    const adoptable = !!candidate && ADOPTABLE_STATUSES.includes(candidate.status);
    // 两处开关任一为关都按“AI 关闭”处理：这时不入队、不向模型发请求。
    const aiOff = enabled === false || config?.enabled === false;
    const statusLabel = (status: string) => t(`resourceReview.status.${status === 'publish_failed' ? 'publishFailed' : status}`);
    const taskLabel = (value: AiTask) => t(`resourceReview.ai.task_${value}`);
    const jobStatusLabel = (value: AiJobStatus) => t(`resourceReview.ai.status.${value}`);
    const decisionLabel = (value: AiSuggestionDecision) => t(`resourceReview.ai.decision.${value}`);
    const fieldLabel = (field: string) => AI_FIELDS.includes(field) ? t(`resourceReview.ai.field.${field}`) : field;
    const flagLabel = (flag: AiFlag) => AI_FLAGS.includes(flag.type) ? t(`resourceReview.ai.flag.${flag.type}`) : flag.type;

    useEffect(() => {
        const controller = new AbortController();
        void aiApi.getConfig(controller.signal).then(result => {
            if (controller.signal.aborted) return;
            setConfig(result.config);
            setEnabled(result.enabled);
        }).catch(cause => {
            if (controller.signal.aborted) return;
            setConfigError(describeFailure(cause, 'resourceReview.ai.loadError'));
        });
        return () => controller.abort();
    }, []);

    useEffect(() => {
        if (!candidateId) {
            setJobs([]);
            setSuggestions([]);
            return;
        }
        const controller = new AbortController();
        setLoading(true);
        setListError(null);
        void Promise.all([
            aiApi.listJobs({ targetType: 'candidate', targetId: candidateId, limit: 20 }, controller.signal),
            aiApi.listSuggestions({ targetType: 'candidate', targetId: candidateId }, controller.signal),
        ]).then(([jobPage, suggestionPage]) => {
            if (controller.signal.aborted) return;
            setJobs(jobPage.jobs);
            setSuggestions(suggestionPage.suggestions);
            setLoading(false);
        }).catch(cause => {
            if (controller.signal.aborted) return;
            setListError(describeFailure(cause, 'resourceReview.ai.loadError'));
            setLoading(false);
        });
        return () => controller.abort();
    }, [candidateId]);

    useEffect(() => {
        if (!pollingJobId) return;
        let cancelled = false;
        let timer: number | undefined;
        const poll = async () => {
            try {
                const result = await aiApi.getJob(pollingJobId);
                if (cancelled) return;
                setJobs(current => current.map(job => job.id === result.job.id ? result.job : job));
                setSuggestions(current => mergeSuggestions(current, result.suggestions));
                if (PENDING_JOB_STATUSES.includes(result.job.status)) {
                    timer = window.setTimeout(poll, 3000);
                    return;
                }
                setPollingJobId(null);
            } catch (cause) {
                if (cancelled) return;
                setActionError(describeFailure(cause, 'resourceReview.ai.loadError'));
                setPollingJobId(null);
            }
        };
        void poll();
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [pollingJobId]);

    const refreshSuggestions = async (targetId: string) => {
        const page = await aiApi.listSuggestions({ targetType: 'candidate', targetId });
        setSuggestions(page.suggestions);
        const jobPage = await aiApi.listJobs({ targetType: 'candidate', targetId, limit: 20 });
        setJobs(jobPage.jobs);
    };

    const enqueue = () => {
        if (!candidate || busy || aiOff) return;
        setActionError(null);
        setNotice(null);
        setSkipped([]);
        setBusy(true);
        void aiApi.enqueueTask({
            targetType: 'candidate',
            targetId: candidate.id,
            task,
            ...(candidate.reviewVersion ? { targetRevision: candidate.reviewVersion } : {}),
        }).then(result => {
            setJobs(current => [result.job, ...current]);
            setPollingJobId(result.job.id);
            setNotice(t('resourceReview.ai.requestQueued', { id: result.job.id, status: jobStatusLabel(result.job.status) }));
        }).catch(cause => {
            setActionError(describeFailure(cause, 'resourceReview.ai.requestFailed'));
        }).finally(() => {
            setBusy(false);
        });
    };

    /** 采纳建议；后端返回的 skipped 原因逐条展示（人工锁定字段不会被覆盖）。 */
    const acceptGroups = async (groups: Array<{ jobId: string; ids: string[] }>) => {
        if (!candidate || busy || !adoptable || groups.length === 0) return;
        setActionError(null);
        setNotice(null);
        setBusy(true);
        const raw = candidate.reviewVersion ? Number(candidate.reviewVersion) : Number.NaN;
        const expectedReviewVersion = Number.isFinite(raw) ? raw : undefined;
        let acceptedCount = 0;
        const skippedReasons: Array<{ id: string; reason: string }> = [];
        try {
            for (const group of groups) {
                const result = await aiApi.acceptSuggestions(group.jobId, {
                    suggestionIds: group.ids,
                    ...(expectedReviewVersion === undefined ? {} : { expectedReviewVersion }),
                });
                acceptedCount += result.accepted.length;
                skippedReasons.push(...result.skipped);
            }
            setSkipped(skippedReasons);
            setNotice(t('resourceReview.ai.accepted', { count: acceptedCount }));
            setPicked([]);
            await refreshSuggestions(candidate.id).catch(cause => {
                setListError(describeFailure(cause, 'resourceReview.ai.loadError'));
            });
        } catch (cause) {
            setActionError(describeFailure(cause, 'resourceReview.ai.acceptFailed'));
        } finally {
            setBusy(false);
        }
    };

    const rejectGroups = async (groups: Array<{ jobId: string; ids: string[] }>) => {
        if (!candidate || busy || groups.length === 0) return;
        setActionError(null);
        setNotice(null);
        setBusy(true);
        let rejectedCount = 0;
        try {
            for (const group of groups) {
                const result = await aiApi.rejectSuggestions(group.jobId, { suggestionIds: group.ids });
                rejectedCount += result.rejected.length;
            }
            setNotice(t('resourceReview.ai.rejected', { count: rejectedCount }));
            setPicked([]);
            await refreshSuggestions(candidate.id).catch(cause => {
                setListError(describeFailure(cause, 'resourceReview.ai.loadError'));
            });
        } catch (cause) {
            setActionError(describeFailure(cause, 'resourceReview.ai.rejectFailed'));
        } finally {
            setBusy(false);
        }
    };

    /** 批量操作按任务分组：一个任务一次请求，跨任务不会混在一起。 */
    const groupByJob = (ids: string[]) => {
        const groups = new Map<string, string[]>();
        for (const id of ids) {
            const suggestion = suggestions.find(item => item.id === id);
            if (!suggestion) continue;
            const list = groups.get(suggestion.jobId) ?? [];
            list.push(id);
            groups.set(suggestion.jobId, list);
        }
        return [...groups.entries()].map(([jobId, groupIds]) => ({ jobId, ids: groupIds }));
    };

    const pickedIds = useMemo(() => picked.filter(id => suggestions.some(item => item.id === id)), [picked, suggestions]);
    /** 只有仍处于「待处理」的建议可以被采纳或拒绝；过期与已处理的建议不可再决策。 */
    const proposedIds = pickedIds.filter(id => {
        const suggestion = suggestions.find(item => item.id === id);
        return !!suggestion && suggestion.decision === 'proposed';
    });

    /**
     * 模型标记有两处来源：同一任务下 field === 'flags' 的建议行（value 是
     * `Array<{ type, detail }>`），以及建议自身的 flags（可能是对象或数组）。
     * 两处合并展示，同类型不重复。
     */
    const flagsFor = (suggestion: AiSuggestion): AiFlag[] => {
        const collected: AiFlag[] = [];
        const sibling = suggestions.find(item => item.jobId === suggestion.jobId && item.field === 'flags');
        if (sibling) collected.push(...readFlags(sibling.value));
        for (const flag of readFlags(suggestion.flags)) {
            if (!collected.some(item => item.type === flag.type)) collected.push(flag);
        }
        return collected;
    };

    const togglePick = (id: string) => {
        setPicked(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
    };

    return <section className="tv-panel op-panel" aria-labelledby="ai-assist-title">
        <div className="op-section-heading">
            <div>
                <h2 id="ai-assist-title"><Sparkles className="h-4 w-4" />{t('resourceReview.ai.title')}</h2>
                <p>{t('resourceReview.ai.intro')}</p>
            </div>
            <div className="op-actions">
                {enabled === null
                    ? <span className="op-badge">{t('resourceReview.ai.stateUnknown')}</span>
                    : aiOff
                        ? <span className="op-badge op-badge--warning">{t('resourceReview.ai.stateDisabled')}</span>
                        : <span className="op-badge op-badge--success">{t('resourceReview.ai.stateEnabled')}</span>}
            </div>
        </div>

        {configError && <p role="alert" className="resource-distribution-error">{configError}</p>}
        {aiOff && <p role="status" className="op-notice">{t('resourceReview.ai.disabledNotice')}</p>}
        {notice && <p role="status" className="op-notice op-notice--success">{notice}</p>}
        {actionError && <p role="alert" className="resource-distribution-error">{actionError}</p>}
        {listError && <p role="alert" className="op-notice op-notice--danger">{listError}</p>}

        <div className="op-section-heading">
            <div>
                <h3>{t('resourceReview.ai.targetTitle')}</h3>
                <p>{t('resourceReview.ai.targetHint')}</p>
            </div>
        </div>
        {candidates.length === 0 ? <div className="op-empty op-empty--compact">
            <Info className="h-7 w-7" /><p>{t('resourceReview.ai.noCandidates')}</p>
        </div> : <div className="resource-candidate-form-grid">
            <label className="op-field">{t('resourceReview.ai.targetLabel')}
                <select className="op-input" value={candidate?.id ?? ''} onChange={event => onSelectCandidate(event.target.value)}>
                    {candidates.map(item => <option key={item.id} value={item.id}>
                        {item.title || t('resourceReview.untitled')} · {statusLabel(item.status)}
                    </option>)}
                </select>
            </label>
            <label className="op-field">{t('resourceReview.ai.targetStatus')}
                <input className="op-input" readOnly value={candidate ? statusLabel(candidate.status) : '—'} />
            </label>
        </div>}
        {candidate && !adoptable && <p role="status" className="op-notice">
            {t('resourceReview.ai.notAdoptable', { status: statusLabel(candidate.status) })}
        </p>}

        <div className="op-section-heading">
            <div>
                <h3>{t('resourceReview.ai.requestTitle')}</h3>
                <p>{t('resourceReview.ai.requestHint')}</p>
            </div>
        </div>
        <form className="op-panel" onSubmit={event => { event.preventDefault(); enqueue(); }}>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{t('resourceReview.ai.taskLabel')}
                    <select className="op-input" value={task} onChange={event => setTask(event.target.value as AiTask)}>
                        {OFFERED_TASKS.map(value => <option key={value} value={value}>{taskLabel(value)}</option>)}
                    </select>
                </label>
            </div>
            <p className="op-help">{aiOff ? t('resourceReview.ai.requestBlockedDisabled') : t('resourceReview.ai.requestBlockedStatus')}</p>
            <div className="op-actions">
                <Button type="submit" disabled={busy || aiOff || !candidate}
                    title={aiOff ? t('resourceReview.ai.requestBlockedDisabled') : undefined}>
                    <Sparkles className="h-4 w-4" />{t('resourceReview.ai.requestButton')}
                </Button>
            </div>
        </form>

        <div className="op-section-heading">
            <div>
                <h3>{t('resourceReview.ai.jobsTitle')}</h3>
                <p>{t('resourceReview.ai.jobsHint')}</p>
            </div>
        </div>
        {loading ? <div className="op-empty op-empty--compact">
            <IndeterminateSpinner label={t('resourceReview.ai.loading')} size="md" />
        </div> : jobs.length === 0 ? <div className="op-empty op-empty--compact">
            <Info className="h-7 w-7" /><p>{t('resourceReview.ai.jobsEmpty')}</p>
        </div> : <div className="op-table-scroll">
            <table className="op-table">
                <thead><tr>
                    <th scope="col">{t('resourceReview.ai.jobs.task')}</th>
                    <th scope="col">{t('resourceReview.ai.jobs.status')}</th>
                    <th scope="col">{t('resourceReview.ai.jobs.attempts')}</th>
                    <th scope="col">{t('resourceReview.ai.jobs.created')}</th>
                    <th scope="col">{t('resourceReview.ai.jobs.error')}</th>
                </tr></thead>
                <tbody>{jobs.map(job => <tr key={job.id}>
                    <td>
                        <strong>{taskLabel(job.task)}</strong>
                        <div className="op-cell-meta">{job.id}</div>
                    </td>
                    <td>
                        <span className="op-badge">{jobStatusLabel(job.status)}</span>
                        {job.id === pollingJobId && <div className="op-cell-meta">{t('resourceReview.ai.jobs.polling')}</div>}
                    </td>
                    <td>{job.attempts}/{job.maxAttempts}</td>
                    <td>{dateOf(job.createdAt, t('resourceReview.timeUnknown'))}</td>
                    <td>
                        {job.errorCode ? <>
                            <code className="resource-distribution-error">{job.errorCode}</code>
                            {job.errorDetail && <div className="op-cell-meta">{job.errorDetail}</div>}
                        </> : '—'}
                    </td>
                </tr>)}</tbody>
            </table>
        </div>}

        <div className="op-section-heading">
            <div>
                <h3>{t('resourceReview.ai.suggestionsTitle')}</h3>
                <p>{t('resourceReview.ai.suggestionsHint')}</p>
            </div>
            {pickedIds.length > 0 && <div className="op-actions">
                <span className="op-badge">{t('resourceReview.ai.selectedCount', { count: pickedIds.length })}</span>
                <Button size="sm" variant="outline" disabled={busy || !adoptable || proposedIds.length === 0}
                    onClick={() => void acceptGroups(groupByJob(proposedIds))}>
                    <Check className="h-4 w-4" />{t('resourceReview.ai.adoptSelected')}</Button>
                <Button size="sm" variant="outline" disabled={busy || proposedIds.length === 0}
                    onClick={() => void rejectGroups(groupByJob(proposedIds))}>
                    <X className="h-4 w-4" />{t('resourceReview.ai.rejectSelected')}</Button>
            </div>}
        </div>
        {suggestions.length === 0 ? <div className="op-empty op-empty--compact">
            <Info className="h-7 w-7" /><p>{t('resourceReview.ai.suggestionsEmpty')}</p>
        </div> : <div className="op-table-scroll">
            <table className="op-table">
                <thead><tr>
                    <th scope="col" className="op-select-cell" aria-label={t('resourceReview.ai.selectColumn')} />
                    <th scope="col">{t('resourceReview.ai.suggestions.field')}</th>
                    <th scope="col">{t('resourceReview.ai.suggestions.value')}</th>
                    <th scope="col">{t('resourceReview.ai.suggestions.confidence')}</th>
                    <th scope="col">{t('resourceReview.ai.suggestions.evidence')}</th>
                    <th scope="col">{t('resourceReview.ai.suggestions.flags')}</th>
                    <th scope="col">{t('resourceReview.ai.suggestions.decision')}</th>
                    <th scope="col">{t('resourceReview.ai.suggestions.actions')}</th>
                </tr></thead>
                <tbody>{suggestions.map(suggestion => {
                    const stale = suggestion.decision === 'stale';
                    const proposed = suggestion.decision === 'proposed';
                    const blocked = stale || !adoptable;
                    const flags = flagsFor(suggestion);
                    const evidence = readEvidence(suggestion.evidence);
                    const isFlagsRow = suggestion.field === 'flags';
                    return <tr key={suggestion.id}>
                        <td className="op-select-cell">
                            <input type="checkbox" checked={picked.includes(suggestion.id)}
                                onChange={() => togglePick(suggestion.id)} aria-label={t('resourceReview.ai.selectSuggestion', { field: fieldLabel(suggestion.field) })} />
                        </td>
                        <td>
                            <strong>{fieldLabel(suggestion.field)}</strong>
                            <div className="op-cell-meta">{suggestion.id}</div>
                        </td>
                        <td>{isFlagsRow
                            ? (flags.length === 0 ? '—' : flags.map(flag => flagLabel(flag)).join('、'))
                            : renderValue(suggestion.value)}</td>
                        <td>{suggestion.confidence == null ? '—' : `${Math.round(suggestion.confidence * 100)}%`}</td>
                        <td>
                            {evidence.length === 0 ? <span className="op-cell-meta">{t('resourceReview.ai.suggestions.evidenceNone')}</span>
                                : evidence.map((item, index) => <div key={index} className="op-cell-meta">
                                    {item.line != null && <span>{t('resourceReview.ai.suggestions.evidenceLine', { line: item.line })}</span>}
                                    {item.quote && <div>{item.quote}</div>}
                                </div>)}
                        </td>
                        <td>
                            {flags.length === 0 ? '—' : flags.map((flag, index) => <div key={index}>
                                <span className="op-badge op-badge--warning">{flagLabel(flag)}</span>
                                {flag.detail && <div className="op-cell-meta">{flag.detail}</div>}
                            </div>)}
                        </td>
                        <td>
                            <span className={`op-badge ${stale ? 'op-badge--warning' : suggestion.decision === 'accepted' ? 'op-badge--success' : ''}`}>
                                {decisionLabel(suggestion.decision)}
                            </span>
                            {stale && <div className="op-cell-meta">{t('resourceReview.ai.suggestions.staleReason')}</div>}
                        </td>
                        <td>
                            <div className="op-actions">
                                <Button size="sm" variant="outline" disabled={busy || blocked || !proposed}
                                    title={stale ? t('resourceReview.ai.suggestions.staleReason') : !adoptable ? t('resourceReview.ai.notAdoptable', { status: candidate ? statusLabel(candidate.status) : '—' }) : undefined}
                                    onClick={() => void acceptGroups([{ jobId: suggestion.jobId, ids: [suggestion.id] }])}>
                                    <Check className="h-4 w-4" />{t('resourceReview.ai.adopt')}</Button>
                                <Button size="sm" variant="outline" disabled={busy || !proposed}
                                    onClick={() => void rejectGroups([{ jobId: suggestion.jobId, ids: [suggestion.id] }])}>
                                    <X className="h-4 w-4" />{t('resourceReview.ai.reject')}</Button>
                            </div>
                        </td>
                    </tr>;
                })}</tbody>
            </table>
        </div>}

        {skipped.length > 0 && <div className="resource-candidate-context">
            <h4>{t('resourceReview.ai.skippedTitle')}</h4>
            <p>{t('resourceReview.ai.skippedHint')}</p>
            <dl>{skipped.map(item => <div key={item.id}>
                <dt>{item.id}</dt>
                <dd>{item.reason}</dd>
            </div>)}</dl>
        </div>}

        <p className="op-help">{t('resourceReview.ai.assistFooter')}</p>
    </section>;
}
