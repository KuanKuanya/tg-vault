import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiActionError } from '../../services/apiActionError';
import {
    resourceSourcesApi,
    SOURCE_KINDS,
    type CollectionRunMode,
    type CollectionTask,
    type DeadLetter,
    type SourceCreateInput,
    type SourceHealth,
    type SourceView,
} from '../../services/resourceSourcesApi';
import { Button } from '../ui/Button';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { Ban, Globe, ListChecks, Pause, Pencil, Play, Plus, RefreshCw, ShieldAlert, Trash2 } from '../ui/icons';
import { dateOf } from './resourceCandidateFormat';
import './ResourceSourcesPage.css';

type ActionError = { message: string; code: string | null; detail: string | null };

type SourceFormState = {
    kind: string;
    name: string;
    config: string;
    schedule: string;
    enabled: boolean;
    maxConcurrency: string;
    rateLimitPerMinute: string;
    maxBatchItems: string;
    maxItemBytes: string;
};

const emptyForm: SourceFormState = {
    kind: SOURCE_KINDS[0] ?? 'telegram',
    name: '',
    config: '',
    schedule: '',
    enabled: false,
    maxConcurrency: '',
    rateLimitPerMinute: '',
    maxBatchItems: '',
    maxItemBytes: '',
};

/** 敏感字段名：即使后端已经脱敏，页面也不会把这些键的值渲染出来。 */
const SECRET_KEY_PATTERN = /(token|secret|password|passwd|cookie|credential|apikey|api_key|authorization|bearer|passphrase|session)/i;

/** 在渲染前再脱敏一次：令牌类字段一律不显示。 */
function maskSecrets(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(maskSecrets);
    if (value && typeof value === 'object') {
        const output: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
            output[key] = SECRET_KEY_PATTERN.test(key) ? '***' : maskSecrets(child);
        }
        return output;
    }
    return value;
}

function configText(value: unknown, fallback: string): string {
    if (value === undefined || value === null) return fallback;
    try {
        const masked = maskSecrets(value);
        return typeof masked === 'string' ? masked : JSON.stringify(masked, null, 2);
    } catch {
        return fallback;
    }
}

function scheduleText(value: unknown, fallback: string): string {
    if (typeof value === 'string') return value.trim() || fallback;
    if (value === undefined || value === null) return fallback;
    try {
        return JSON.stringify(value);
    } catch {
        return fallback;
    }
}

function positiveInt(raw: string): number | undefined {
    const text = raw.trim();
    if (!text) return undefined;
    const value = Number.parseInt(text, 10);
    return Number.isFinite(value) && value > 0 ? value : undefined;
}

export function ResourceSourcesPage() {
    const { t, i18n } = useTranslation();
    const copy = useCallback((key: string, options?: Record<string, unknown>) => t(`resourceSources.${key}`, options), [t]);
    /** 已知错误码映射到本地文案；没有对应文案时返回 null，由调用方回退到后端原文。 */
    const errorCopy = useCallback((code: string | null | undefined): string | null => {
        if (!code) return null;
        const key = `resourceSources.errors.${code}`;
        return i18n.exists(key) ? t(key) : null;
    }, [i18n, t]);

    const [sources, setSources] = useState<SourceView[]>([]);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [listError, setListError] = useState<string | null>(null);
    const [actionError, setActionError] = useState<ActionError | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [refreshKey, setRefreshKey] = useState(0);

    const [form, setForm] = useState<SourceFormState>(emptyForm);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [healthBySource, setHealthBySource] = useState<Record<string, SourceHealth>>({});

    const [runSourceId, setRunSourceId] = useState('');
    const [runMode, setRunMode] = useState<CollectionRunMode>('manual');
    const [runLimit, setRunLimit] = useState('20');
    const [runDryRun, setRunDryRun] = useState(true);
    const [runTask, setRunTask] = useState<CollectionTask | null>(null);

    const [pauseTarget, setPauseTarget] = useState<string | null>(null);
    const [pauseReason, setPauseReason] = useState('');

    const [deadLetterSource, setDeadLetterSource] = useState('');
    const [deadLetterState, setDeadLetterState] = useState('');
    const [deadLetters, setDeadLetters] = useState<DeadLetter[]>([]);
    const [deadLetterTotal, setDeadLetterTotal] = useState(0);
    const [deadLettersLoading, setDeadLettersLoading] = useState(true);
    const [deadLetterError, setDeadLetterError] = useState<string | null>(null);

    const loadSources = useCallback(async (signal?: AbortSignal) => {
        setLoading(true);
        setListError(null);
        try {
            const result = await resourceSourcesApi.listSources({}, signal);
            if (signal?.aborted) return;
            setSources(result.items);
        } catch (cause) {
            if (signal?.aborted) return;
            setSources([]);
            setListError(describe(cause, copy('loadError'), errorCopy).message);
        } finally {
            if (!signal?.aborted) setLoading(false);
        }
    }, [copy, errorCopy]);

    const loadDeadLetters = useCallback(async (signal?: AbortSignal) => {
        setDeadLettersLoading(true);
        setDeadLetterError(null);
        const options = { state: deadLetterState.trim() || undefined, limit: 50 };
        try {
            const result = deadLetterSource
                ? await resourceSourcesApi.listSourceDeadLetters(deadLetterSource, options, signal)
                : await resourceSourcesApi.listDeadLetters(options, signal);
            if (signal?.aborted) return;
            setDeadLetters(result.items);
            setDeadLetterTotal(result.total);
        } catch (cause) {
            if (signal?.aborted) return;
            setDeadLetters([]);
            setDeadLetterTotal(0);
            setDeadLetterError(describe(cause, copy('loadError'), errorCopy).message);
        } finally {
            if (!signal?.aborted) setDeadLettersLoading(false);
        }
    }, [copy, deadLetterSource, deadLetterState, errorCopy]);

    useEffect(() => {
        const controller = new AbortController();
        void loadSources(controller.signal);
        return () => controller.abort();
    }, [loadSources, refreshKey]);

    useEffect(() => {
        const controller = new AbortController();
        void loadDeadLetters(controller.signal);
        return () => controller.abort();
    }, [loadDeadLetters, refreshKey]);

    /** 来源类型登记表：按已启用的来源统计各类型当前状态。 */
    const kindRegistry = useMemo(() => {
        const counts = new Map<string, { total: number; enabled: number }>();
        for (const kind of SOURCE_KINDS) counts.set(kind, { total: 0, enabled: 0 });
        for (const source of sources) {
            const entry = counts.get(source.kind) ?? { total: 0, enabled: 0 };
            entry.total += 1;
            if (source.enabled) entry.enabled += 1;
            counts.set(source.kind, entry);
        }
        return [...counts.entries()].map(([kind, value]) => ({ kind, ...value, enabled: value.enabled > 0 }));
    }, [sources]);

    const kindEnabled = useCallback((kind: string) => kindRegistry.some(entry => entry.kind === kind && entry.enabled), [kindRegistry]);

    const replaceSource = useCallback((source: SourceView) => {
        setSources(current => {
            const index = current.findIndex(item => item.id === source.id);
            if (index < 0) return [...current, source];
            const next = [...current];
            next[index] = source;
            return next;
        });
    }, []);

    const resetForm = useCallback(() => {
        setForm(emptyForm);
        setEditingId(null);
    }, []);

    const startEdit = useCallback((source: SourceView) => {
        setEditingId(source.id);
        setForm({
            kind: source.kind,
            name: source.name,
            // 配置保持空白：后端返回的是脱敏视图，不能回写给后端。
            config: '',
            schedule: scheduleText(source.schedule, ''),
            enabled: source.enabled,
            maxConcurrency: String(source.limits?.maxConcurrency ?? ''),
            rateLimitPerMinute: String(source.limits?.rateLimitPerMinute ?? ''),
            maxBatchItems: String(source.limits?.maxBatchItems ?? ''),
            maxItemBytes: String(source.limits?.maxItemBytes ?? ''),
        });
    }, []);

    const submitForm = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setActionError(null);
        setNotice(null);
        const kind = form.kind.trim();
        const name = form.name.trim();
        if (!kind || !name) {
            setActionError({ message: copy('formInvalid'), code: null, detail: null });
            return;
        }
        let config: unknown;
        if (form.config.trim()) {
            try {
                config = JSON.parse(form.config);
            } catch {
                setActionError({ message: copy('configInvalid'), code: null, detail: null });
                return;
            }
        }
        const body: SourceCreateInput = { kind, name, enabled: form.enabled };
        if (form.schedule.trim()) body.schedule = form.schedule.trim();
        if (config !== undefined) body.config = config;
        const concurrency = positiveInt(form.maxConcurrency);
        const rateLimit = positiveInt(form.rateLimitPerMinute);
        const batchItems = positiveInt(form.maxBatchItems);
        const itemBytes = positiveInt(form.maxItemBytes);
        if (concurrency !== undefined) body.maxConcurrency = concurrency;
        if (rateLimit !== undefined) body.rateLimitPerMinute = rateLimit;
        if (batchItems !== undefined) body.maxBatchItems = batchItems;
        if (itemBytes !== undefined) body.maxItemBytes = itemBytes;

        setBusy(true);
        const request = editingId
            ? resourceSourcesApi.updateSource(editingId, body)
            : resourceSourcesApi.createSource(body);
        void request.then(result => {
            replaceSource(result.source);
            setNotice(copy(editingId ? 'updated' : 'created', { name: result.source.name }));
            resetForm();
            setRefreshKey(value => value + 1);
        }).catch(cause => {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        }).finally(() => {
            setBusy(false);
        });
    };

    const testConnection = (source: SourceView) => {
        setActionError(null);
        setNotice(null);
        setBusy(true);
        void resourceSourcesApi.testSource(source.id).then(result => {
            setHealthBySource(current => ({ ...current, [source.id]: result.health }));
            setNotice(copy('testSucceeded'));
        }).catch(cause => {
            setActionError(describe(cause, copy('testFailed'), errorCopy));
        }).finally(() => {
            setBusy(false);
        });
    };

    const runCollection = (source: SourceView) => {
        setActionError(null);
        setNotice(null);
        setRunTask(null);
        if (!kindEnabled(source.kind)) {
            setActionError({ message: copy('kindDisabledNotice'), code: 'SOURCE_KIND_DISABLED', detail: null });
            return;
        }
        if (!source.enabled) {
            setActionError({ message: copy('sourceDisabledNotice'), code: 'SOURCE_DISABLED', detail: null });
            return;
        }
        const limit = positiveInt(runLimit);
        if (limit === undefined) {
            setActionError({ message: copy('runLimitHint'), code: null, detail: null });
            return;
        }
        setBusy(true);
        void resourceSourcesApi.runSource(source.id, { mode: runMode, limit, dryRun: runDryRun }).then(result => {
            setRunTask(result.task);
            setNotice(copy('runQueued', { id: result.task.id }));
            setRefreshKey(value => value + 1);
        }).catch(cause => {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        }).finally(() => {
            setBusy(false);
        });
    };

    const pauseSource = (source: SourceView) => {
        setActionError(null);
        setNotice(null);
        const reason = pauseReason.trim();
        if (!reason) {
            setPauseTarget(source.id);
            setActionError({ message: copy('pauseReasonHint'), code: null, detail: null });
            return;
        }
        setBusy(true);
        void resourceSourcesApi.pauseSource(source.id, { reason }).then(result => {
            replaceSource(result.source);
            setNotice(copy('pauseDone', { name: result.source.name }));
            setPauseTarget(null);
            setPauseReason('');
        }).catch(cause => {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        }).finally(() => {
            setBusy(false);
        });
    };

    const resumeSource = (source: SourceView) => {
        setActionError(null);
        setNotice(null);
        setBusy(true);
        void resourceSourcesApi.resumeSource(source.id).then(result => {
            replaceSource(result.source);
            setNotice(copy('resumeDone', { name: result.source.name }));
        }).catch(cause => {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        }).finally(() => {
            setBusy(false);
        });
    };

    const retryDeadLetter = (deadLetter: DeadLetter) => {
        setActionError(null);
        setNotice(null);
        setBusy(true);
        void resourceSourcesApi.retryDeadLetter(deadLetter.id).then(result => {
            setNotice(copy('deadLetterRetried', { id: result.task?.id ?? result.deadLetter?.id ?? deadLetter.id }));
            setRefreshKey(value => value + 1);
        }).catch(cause => {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        }).finally(() => {
            setBusy(false);
        });
    };

    const discardDeadLetter = (deadLetter: DeadLetter) => {
        setActionError(null);
        setNotice(null);
        setBusy(true);
        void resourceSourcesApi.discardDeadLetter(deadLetter.id).then(() => {
            setNotice(copy('deadLetterDiscarded'));
            setRefreshKey(value => value + 1);
        }).catch(cause => {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        }).finally(() => {
            setBusy(false);
        });
    };

    const renderActionError = () => actionError && (
        <div className="op-notice op-notice--danger" role="alert">
            <span>{actionError.message}</span>
            {actionError.code && <span className="op-badge op-badge--danger">{actionError.code}</span>}
        </div>
    );

    const renderDetail = () => actionError?.detail && (
        <p className="op-help resource-sources-error-detail">{actionError.detail}</p>
    );

    return <section className="resource-sources-page tv-operations" aria-labelledby="resource-sources-title">
        <header className="op-page-heading">
            <div>
                <span className="op-eyebrow"><ListChecks size={15} /> {copy('eyebrow')}</span>
                <h1 id="resource-sources-title">{copy('title')}</h1>
                <p>{copy('intro')}</p>
            </div>
            <div className="op-actions">
                <Button variant="outline" size="sm" className="op-action" disabled={loading || busy}
                    onClick={() => setRefreshKey(value => value + 1)}>
                    <RefreshCw className="h-4 w-4" />{copy('refresh')}
                </Button>
            </div>
        </header>

        {notice && <p role="status" className="op-notice op-notice--success">{notice}</p>}
        {renderActionError()}
        {renderDetail()}
        {listError && <p role="alert" className="op-notice op-notice--danger">{listError}</p>}

        <section className="tv-panel op-panel" aria-labelledby="resource-sources-kinds-title">
            <div className="op-section-heading">
                <div>
                    <h2 id="resource-sources-kinds-title"><Globe className="h-4 w-4" />{copy('kindRegistryTitle')}</h2>
                    <p>{copy('kindRegistryIntro')}</p>
                </div>
            </div>
            <p className="op-help">{copy('kindRegistryHint')}</p>
            <div className="op-table-scroll">
                <table className="op-table">
                    <thead><tr>
                        <th scope="col">{copy('kindColumn')}</th>
                        <th scope="col">{copy('kindStateColumn')}</th>
                        <th scope="col">{copy('kindSourceCount')}</th>
                        <th scope="col">{copy('kindEnabledCount')}</th>
                    </tr></thead>
                    <tbody>{kindRegistry.map(entry => <tr key={entry.kind}>
                        <td><code>{entry.kind}</code></td>
                        <td>{entry.enabled
                            ? <span className="op-badge op-badge--success">{copy('kindEnabledState')}</span>
                            : <span className="op-badge op-badge--warning">{copy('kindDisabledState')}</span>}
                            {!entry.enabled && <div className="op-cell-meta">{copy('kindDefaultOff')}</div>}
                        </td>
                        <td>{entry.total}</td>
                        <td>{entry.enabled ? entry.enabled : '—'}</td>
                    </tr>)}</tbody>
                </table>
            </div>
        </section>

        <section className="tv-panel op-panel" aria-labelledby="resource-sources-list-title">
            <div className="op-section-heading">
                <div>
                    <h2 id="resource-sources-list-title"><ListChecks className="h-4 w-4" />{copy('sourcesTitle')}</h2>
                    <p>{copy('sourcesHint')}</p>
                </div>
            </div>
            {loading ? <div className="op-empty op-empty--compact">
                <IndeterminateSpinner label={copy('loading')} size="md" />
            </div> : sources.length === 0 ? <div className="op-empty op-empty--compact">
                <Ban className="h-7 w-7" /><p>{copy('empty')}</p>
            </div> : <div className="op-table-scroll">
                <table className="op-table">
                    <thead><tr>
                        <th scope="col">{copy('sourceColumn')}</th>
                        <th scope="col">{copy('healthColumn')}</th>
                        <th scope="col">{copy('backlogColumn')}</th>
                        <th scope="col">{copy('limitsColumn')}</th>
                        <th scope="col">{copy('actionsColumn')}</th>
                    </tr></thead>
                    <tbody>{sources.map(source => {
                        const health = healthBySource[source.id] ?? source.health;
                        const kindReady = kindEnabled(source.kind);
                        return <tr key={source.id}>
                            <td>
                                <strong>{source.name}</strong>
                                <div className="op-cell-meta">{copy('kindLabel')}: <code>{source.kind}</code></div>
                                <div className="op-cell-meta">
                                    {source.enabled
                                        ? <span className="op-badge op-badge--success">{copy('enabledState')}</span>
                                        : <span className="op-badge op-badge--warning">{copy('disabledState')}</span>}
                                    {source.aiEnabled
                                        ? <span className="op-badge op-badge--info">{copy('aiEnabledState')}</span>
                                        : <span className="op-badge">{copy('aiDisabledState')}</span>}
                                </div>
                                <div className="op-cell-meta">{copy('scheduleColumn')}: {scheduleText(source.schedule, copy('unknown'))}</div>
                                <div className="op-cell-meta">{copy('nextRunAt')}: {dateOf(source.nextRunAt, copy('unknown'))}</div>
                                <details className="op-disclosure">
                                    <summary>{copy('configTitle')}</summary>
                                    <pre className="resource-sources-config">{configText(source.config, copy('configEmpty'))}</pre>
                                    <p className="op-help">{copy('configHint')}</p>
                                </details>
                            </td>
                            <td>
                                <span className={`op-badge ${healthBadgeClass(health)}`}>{health?.state ?? copy('unknown')}</span>
                                <div className="op-cell-meta">{copy('consecutiveFailures')}: {health?.consecutiveFailures ?? copy('unknown')}</div>
                                <div className="op-cell-meta">{copy('lastSuccessAt')}: {dateOf(health?.lastSuccessAt, copy('unknown'))}</div>
                                <div className="op-cell-meta">{copy('lastLatencyMs')}: {health?.lastLatencyMs ?? copy('unknown')}</div>
                                {health?.lastErrorCode && <div className="op-cell-meta op-tone-danger">
                                    {copy('lastErrorCode')}: {health.lastErrorCode}
                                </div>}
                                {health?.circuitOpenUntil && <div className="op-cell-meta op-tone-warning">
                                    {copy('circuitOpenUntil')}: {dateOf(health.circuitOpenUntil, copy('unknown'))}
                                </div>}
                            </td>
                            <td>{typeof source.backlog === 'number' ? source.backlog : copy('unknown')}</td>
                            <td>
                                <div className="op-cell-meta">{copy('maxConcurrency')}: {source.limits?.maxConcurrency ?? copy('unknown')}</div>
                                <div className="op-cell-meta">{copy('rateLimitPerMinute')}: {source.limits?.rateLimitPerMinute ?? copy('unknown')}</div>
                                <div className="op-cell-meta">{copy('maxBatchItems')}: {source.limits?.maxBatchItems ?? copy('unknown')}</div>
                                <div className="op-cell-meta">{copy('maxItemBytes')}: {source.limits?.maxItemBytes ?? copy('unknown')}</div>
                            </td>
                            <td>
                                <div className="op-actions">
                                    <Button size="sm" variant="outline" disabled={busy}
                                        onClick={() => testConnection(source)}>{copy('testConnection')}</Button>
                                    <Button size="sm" variant="outline" disabled={busy || !kindReady || !source.enabled}
                                        title={!kindReady ? copy('kindDisabledNotice') : !source.enabled ? copy('sourceDisabledNotice') : undefined}
                                        onClick={() => runCollection(source)}>
                                        <Play className="h-4 w-4" />{copy('runCollection')}
                                    </Button>
                                    {source.enabled
                                        ? <Button size="sm" variant="ghost" disabled={busy}
                                            onClick={() => { setPauseTarget(source.id); setPauseReason(''); }}>
                                            <Pause className="h-4 w-4" />{copy('pause')}
                                        </Button>
                                        : <Button size="sm" variant="ghost" disabled={busy}
                                            onClick={() => resumeSource(source)}>{copy('resume')}</Button>}
                                    <Button size="sm" variant="ghost" disabled={busy}
                                        onClick={() => startEdit(source)}>
                                        <Pencil className="h-4 w-4" />{copy('edit')}
                                    </Button>
                                </div>
                                {!kindReady && <p className="op-help resource-sources-blocked">{copy('kindDisabledNotice')}</p>}
                                {kindReady && !source.enabled && <p className="op-help resource-sources-blocked">{copy('sourceDisabledNotice')}</p>}
                            </td>
                        </tr>;
                    })}</tbody>
                </table>
            </div>}
        </section>

        <section className="tv-panel op-panel" aria-labelledby="resource-sources-form-title">
            <div className="op-section-heading">
                <div>
                    <h2 id="resource-sources-form-title"><Plus className="h-4 w-4" />{copy(editingId ? 'editTitle' : 'createTitle')}</h2>
                    <p>{copy(editingId ? 'editHint' : 'createHint')}</p>
                </div>
                {editingId && <div className="op-actions">
                    <Button size="sm" variant="ghost" disabled={busy} onClick={resetForm}>{copy('formCancel')}</Button>
                </div>}
            </div>
            <form onSubmit={submitForm}>
                <div className="resource-candidate-form-grid">
                    <label className="op-field">{copy('formKind')}
                        <select className="op-input" value={form.kind} onChange={event => setForm({ ...form, kind: event.target.value })}>
                            {SOURCE_KINDS.map(kind => <option key={kind} value={kind}>{kind}</option>)}
                        </select>
                    </label>
                    <label className="op-field">{copy('formName')}
                        <input className="op-input" required value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} />
                    </label>
                    <label className="op-field">{copy('formSchedule')}
                        <input className="op-input" value={form.schedule} onChange={event => setForm({ ...form, schedule: event.target.value })} />
                    </label>
                    <label className="op-field">{copy('maxConcurrency')}
                        <input className="op-input" inputMode="numeric" value={form.maxConcurrency}
                            onChange={event => setForm({ ...form, maxConcurrency: event.target.value })} />
                    </label>
                    <label className="op-field">{copy('rateLimitPerMinute')}
                        <input className="op-input" inputMode="numeric" value={form.rateLimitPerMinute}
                            onChange={event => setForm({ ...form, rateLimitPerMinute: event.target.value })} />
                    </label>
                    <label className="op-field">{copy('maxBatchItems')}
                        <input className="op-input" inputMode="numeric" value={form.maxBatchItems}
                            onChange={event => setForm({ ...form, maxBatchItems: event.target.value })} />
                    </label>
                    <label className="op-field">{copy('maxItemBytes')}
                        <input className="op-input" inputMode="numeric" value={form.maxItemBytes}
                            onChange={event => setForm({ ...form, maxItemBytes: event.target.value })} />
                    </label>
                </div>
                <label className="op-field">{copy('formConfig')}
                    <textarea className="op-input" rows={4} value={form.config}
                        onChange={event => setForm({ ...form, config: event.target.value })} />
                </label>
                <p className="op-help">{copy('formConfigHint')}</p>
                <label className="op-field">
                    <span><input type="checkbox" checked={form.enabled} onChange={event => setForm({ ...form, enabled: event.target.checked })} />
                        {copy('formEnabled')}</span>
                </label>
                <div className="op-actions">
                    <Button type="submit" disabled={busy}>{copy(editingId ? 'formSubmitSave' : 'formSubmitCreate')}</Button>
                </div>
            </form>
        </section>

        <section className="tv-panel op-panel" aria-labelledby="resource-sources-run-title">
            <div className="op-section-heading">
                <div>
                    <h2 id="resource-sources-run-title"><Play className="h-4 w-4" />{copy('runTitle')}</h2>
                    <p>{copy('runHint')}</p>
                </div>
            </div>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{copy('sourceColumn')}
                    <select className="op-input" value={runSourceId} onChange={event => setRunSourceId(event.target.value)}>
                        <option value="">{copy('sourceSelectPlaceholder')}</option>
                        {sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}
                    </select>
                </label>
                <label className="op-field">{copy('runMode')}
                    <select className="op-input" value={runMode} onChange={event => setRunMode(event.target.value as CollectionRunMode)}>
                        <option value="manual">{copy('runModeManual')}</option>
                        <option value="scheduled">{copy('runModeScheduled')}</option>
                        <option value="backfill">{copy('runModeBackfill')}</option>
                    </select>
                </label>
                <label className="op-field">{copy('runLimit')}
                    <input className="op-input" inputMode="numeric" value={runLimit} onChange={event => setRunLimit(event.target.value)} />
                </label>
            </div>
            <p className="op-help">{copy('runLimitHint')}</p>
            <label className="op-field">
                <span><input type="checkbox" checked={runDryRun} onChange={event => setRunDryRun(event.target.checked)} />
                    {copy('runDryRun')}</span>
            </label>
            <div className="op-actions">
                <Button disabled={busy || !runSourceId}
                    onClick={() => {
                        const source = sources.find(item => item.id === runSourceId);
                        if (source) runCollection(source);
                    }}>
                    {copy('runSubmit')}
                </Button>
            </div>
            {runTask && <div className="resource-sources-result">
                <h3>{copy('runResultTitle')}</h3>
                <dl className="resource-sources-facts">
                    <div><dt>{copy('columnUsage')}</dt><dd><code>{runTask.id}</code></dd></div>
                    <div><dt>{copy('runMode')}</dt><dd>{runTask.mode ?? copy('unknown')}</dd></div>
                    <div><dt>{copy('runConsidered')}</dt><dd>{runTask.considered ?? copy('unknown')}</dd></div>
                    <div><dt>{copy('runEnqueued')}</dt><dd>{runTask.enqueued ?? copy('unknown')}</dd></div>
                    <div><dt>{copy('runSkipped')}</dt><dd>{runTask.skipped ?? copy('unknown')}</dd></div>
                </dl>
                {runTask.considered === null || runTask.considered === undefined
                    ? <p className="op-help">{copy('runCountsUnknown')}</p>
                    : runTask.dryRun
                        ? <p className="op-help">{copy('runDryRunDone', { considered: runTask.considered })}</p>
                        : <p className="op-help">{copy('runDone', {
                            considered: runTask.considered,
                            enqueued: runTask.enqueued ?? copy('unknown'),
                            skipped: runTask.skipped ?? copy('unknown'),
                        })}</p>}
            </div>}
        </section>

        <section className="tv-panel op-panel" aria-labelledby="resource-sources-pause-title">
            <div className="op-section-heading">
                <div>
                    <h2 id="resource-sources-pause-title"><Pause className="h-4 w-4" />{copy('pauseTitle')}</h2>
                    <p>{copy('pauseReasonHint')}</p>
                </div>
            </div>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{copy('sourceColumn')}
                    <select className="op-input" value={pauseTarget ?? ''} onChange={event => setPauseTarget(event.target.value || null)}>
                        <option value="">{copy('sourceSelectPlaceholder')}</option>
                        {sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}
                    </select>
                </label>
                <label className="op-field">{copy('pauseReason')}
                    <input className="op-input" value={pauseReason} onChange={event => setPauseReason(event.target.value)} />
                </label>
            </div>
            <div className="op-actions">
                <Button disabled={busy || !pauseTarget}
                    onClick={() => {
                        const source = sources.find(item => item.id === pauseTarget);
                        if (source) pauseSource(source);
                    }}>
                    {copy('pauseSubmit')}
                </Button>
            </div>
        </section>

        <section className="tv-panel op-panel" aria-labelledby="resource-sources-dead-title">
            <div className="op-section-heading">
                <div>
                    <h2 id="resource-sources-dead-title"><ShieldAlert className="h-4 w-4" />{copy('deadLettersTitle')}</h2>
                    <p>{copy('deadLettersHint')}</p>
                </div>
            </div>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{copy('deadLettersSource')}
                    <select className="op-input" value={deadLetterSource} onChange={event => setDeadLetterSource(event.target.value)}>
                        <option value="">{copy('deadLettersAllSources')}</option>
                        {sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}
                    </select>
                </label>
                <label className="op-field">{copy('deadLettersState')}
                    <input className="op-input" value={deadLetterState} onChange={event => setDeadLetterState(event.target.value)} />
                </label>
            </div>
            {deadLetterError && <p role="alert" className="op-notice op-notice--danger">{deadLetterError}</p>}
            {deadLettersLoading ? <div className="op-empty op-empty--compact">
                <IndeterminateSpinner label={copy('loading')} size="sm" />
            </div> : deadLetters.length === 0 ? <div className="op-empty op-empty--compact">
                <Trash2 className="h-7 w-7" /><p>{copy('deadLettersEmpty')}</p>
            </div> : <>
                <p className="op-help">{copy('deadLettersTotal', { count: deadLetterTotal })}</p>
                <div className="op-table-scroll">
                    <table className="op-table">
                        <thead><tr>
                            <th scope="col">{copy('deadLettersExternalKey')}</th>
                            <th scope="col">{copy('deadLettersSource')}</th>
                            <th scope="col">{copy('deadLettersState')}</th>
                            <th scope="col">{copy('deadLettersError')}</th>
                            <th scope="col">{copy('actionsColumn')}</th>
                        </tr></thead>
                        <tbody>{deadLetters.map(item => <tr key={item.id}>
                            <td>
                                <code>{item.externalKey ?? item.id}</code>
                                <div className="op-cell-meta">{copy('deadLettersCreated')}: {dateOf(item.createdAt, copy('unknown'))}</div>
                                <div className="op-cell-meta">{copy('deadLettersAttempts')}: {item.attempts ?? copy('unknown')}</div>
                            </td>
                            <td>{item.sourceKind ?? item.sourceId ?? copy('unknown')}</td>
                            <td>{item.state ?? copy('unknown')}</td>
                            <td>
                                {item.errorCode && <div className="op-tone-danger">{item.errorCode}</div>}
                                <div className="op-cell-meta">{item.errorMessage ?? copy('unknown')}</div>
                            </td>
                            <td>
                                <div className="op-actions">
                                    <Button size="sm" variant="outline" disabled={busy}
                                        onClick={() => retryDeadLetter(item)}>{copy('deadLetterRetry')}</Button>
                                    <Button size="sm" variant="ghost" disabled={busy}
                                        onClick={() => discardDeadLetter(item)}>{copy('deadLetterDiscard')}</Button>
                                </div>
                            </td>
                        </tr>)}</tbody>
                    </table>
                </div>
            </>}
        </section>
    </section>;
}

/** 健康状态徽标：始终展示后端原始状态字符串，徽标颜色只是辅助阅读。 */
function healthBadgeClass(health: SourceHealth | undefined): string {
    if (!health) return '';
    if (health.circuitOpenUntil) return 'op-badge--warning';
    if (health.consecutiveFailures > 0 || health.lastErrorCode) return 'op-badge--danger';
    return 'op-badge--success';
}

/** 失败原因：优先展示后端原文，已知错误码另附本地文案，不隐藏真实原因。 */
function describe(cause: unknown, fallback: string, errorCopy: (code: string | null | undefined) => string | null): ActionError {
    if (cause instanceof ApiActionError) {
        return { message: cause.message, code: cause.code ?? null, detail: errorCopy(cause.code) };
    }
    if (cause instanceof Error && cause.message) {
        return { message: cause.message, code: null, detail: null };
    }
    return { message: fallback, code: null, detail: null };
}
