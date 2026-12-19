import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiActionError } from '../../services/apiActionError';
import resourceApi from '../../services/resourceApi';
import {
    aiApi,
    type AiBatchResult,
    type AiConfig,
    type AiHealthResult,
    type AiSourceSetting,
    type AiTargetType,
    type AiTask,
} from '../../services/resourceAiApi';
import { Button } from '../ui/Button';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { Gauge, Play, Power, Settings } from '../ui/icons';

/**
 * M5 AI 平台设置与控制面板（plan §13）。
 *
 * 这里只暴露非敏感配置（地址、模型名、限额、开关）与运行控制；
 * 不展示任何凭据，也不展示模型输入/输出原始载荷。
 */

const BATCH_TASKS: readonly AiTask[] = ['enrich', 'ad_detect', 'dedup_compare', 'image_analyze', 'embedding', 'qa'];
const BATCH_TARGETS: readonly AiTargetType[] = ['candidate', 'image_usage'];

/** 后端错误码白名单：命中才用本地文案解释，否则直接展示后端原文。 */
const AI_ERROR_CODES: readonly string[] = [
    'AI_DISABLED', 'AI_HOST_NOT_ALLOWED', 'AI_MODEL_NOT_FOUND', 'AI_SCHEMA_INVALID',
    'AI_EVIDENCE_MISMATCH', 'AI_RATE_LIMITED', 'AI_CIRCUIT_OPEN', 'AI_NOT_PERMITTED',
    'AI_TARGET_STALE', 'AI_BUDGET_EXCEEDED', 'AI_SUGGESTION_STALE', 'AI_NOT_ADOPTABLE',
];

function numberOrNull(raw: string): number | null {
    if (raw.trim() === '') return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
}

export function AiSettingsPanel() {
    const { t } = useTranslation();
    const [config, setConfig] = useState<AiConfig | null>(null);
    const [enabled, setEnabled] = useState<boolean | null>(null);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    const [aiEnabled, setAiEnabled] = useState(false);
    const [baseUrl, setBaseUrl] = useState('');
    const [textModel, setTextModel] = useState('');
    const [visionModel, setVisionModel] = useState('');
    const [maxInputChars, setMaxInputChars] = useState('');
    const [maxOutputTokens, setMaxOutputTokens] = useState('');
    const [timeoutMs, setTimeoutMs] = useState('');
    const [concurrency, setConcurrency] = useState('');
    const [dailyJobLimit, setDailyJobLimit] = useState('');
    const [maxAttempts, setMaxAttempts] = useState('');
    const [allowImageAnalysis, setAllowImageAnalysis] = useState(false);

    const [health, setHealth] = useState<AiHealthResult | null>(null);
    const [healthBusy, setHealthBusy] = useState(false);
    const [healthError, setHealthError] = useState<string | null>(null);

    const [paused, setPaused] = useState<boolean | null>(null);
    const [pauseBusy, setPauseBusy] = useState(false);
    const [circuit, setCircuit] = useState<unknown>(null);

    const [batchTargetType, setBatchTargetType] = useState<AiTargetType>('candidate');
    const [batchTask, setBatchTask] = useState<AiTask>('enrich');
    const [batchLimit, setBatchLimit] = useState('20');
    const [batchDryRun, setBatchDryRun] = useState(true);
    const [batchBusy, setBatchBusy] = useState(false);
    const [batchResult, setBatchResult] = useState<AiBatchResult | null>(null);

    /**
     * P1-02 来源级 AI 开关。
     *
     * 来源级开关只能收紧：缺省视为未开启，没有配置就不产生任何外部请求。
     * 此前后端没有写入口，来源级开关永远打不开——AI 链路在来源维度上恒为 409。
     */
    const [sourceSettings, setSourceSettings] = useState<Record<string, AiSourceSetting>>({});
    const [sourceList, setSourceList] = useState<Array<{ id: string; name: string; kind: string }>>([]);
    const [sourceBusy, setSourceBusy] = useState<string | null>(null);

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

    const applyConfig = (next: AiConfig) => {
        setConfig(next);
        setAiEnabled(next.enabled);
        setBaseUrl(next.baseUrl);
        setTextModel(next.textModel);
        setVisionModel(next.visionModel);
        setMaxInputChars(String(next.maxInputChars));
        setMaxOutputTokens(String(next.maxOutputTokens));
        setTimeoutMs(String(next.timeoutMs));
        setConcurrency(String(next.concurrency));
        setDailyJobLimit(String(next.dailyJobLimit));
        setMaxAttempts(String(next.maxAttempts));
        setAllowImageAnalysis(next.allowImageAnalysis);
    };

    useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        void aiApi.getConfig(controller.signal).then(result => {
            if (controller.signal.aborted) return;
            applyConfig(result.config);
            setEnabled(result.enabled);
            setLoading(false);
        }).catch(cause => {
            if (controller.signal.aborted) return;
            setError(describeFailure(cause, 'resourceReview.ai.settings.loadError'));
            setLoading(false);
        });
        // 来源级开关与来源清单独立读取：失败不影响全局配置面板。
        void Promise.allSettled([
            aiApi.getSourceSettings(controller.signal),
            resourceApi.listSources(controller.signal),
        ]).then(([settings, sources]) => {
            if (controller.signal.aborted) return;
            if (settings.status === 'fulfilled') setSourceSettings(settings.value.settings);
            if (sources.status === 'fulfilled') {
                setSourceList(sources.value.map(source => ({ id: source.id, name: source.name, kind: source.kind })));
            }
        });
        return () => controller.abort();
    }, []);

    /** P1-02：切换来源级 AI 开关（整体覆盖保存，服务端是唯一权威）。 */
    const toggleSourceAi = (sourceId: string, next: boolean) => {
        setError(null);
        setNotice(null);
        setSourceBusy(sourceId);
        const current = sourceSettings[sourceId] ?? { enabled: false };
        const nextSettings: Record<string, AiSourceSetting> = {
            ...sourceSettings,
            [sourceId]: { ...current, enabled: next },
        };
        void aiApi.updateSourceSettings(nextSettings).then(result => {
            setSourceSettings(result.settings);
            setNotice(t(next
                ? 'resourceReview.ai.settings.sourceEnabled'
                : 'resourceReview.ai.settings.sourceDisabled'));
        }).catch(cause => {
            setError(describeFailure(cause, 'resourceReview.ai.settings.failed'));
        }).finally(() => {
            setSourceBusy(null);
        });
    };

    const saveConfig = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setError(null);
        setNotice(null);
        setBusy(true);
        const body: Partial<AiConfig> = {
            enabled: aiEnabled,
            baseUrl: baseUrl.trim(),
            textModel: textModel.trim(),
            visionModel: visionModel.trim(),
            allowImageAnalysis,
        };
        const numeric: Array<[keyof AiConfig, string]> = [
            ['maxInputChars', maxInputChars],
            ['maxOutputTokens', maxOutputTokens],
            ['timeoutMs', timeoutMs],
            ['concurrency', concurrency],
            ['dailyJobLimit', dailyJobLimit],
            ['maxAttempts', maxAttempts],
        ];
        for (const [key, raw] of numeric) {
            const parsed = numberOrNull(raw);
            if (parsed !== null) Object.assign(body, { [key]: parsed });
        }
        void aiApi.updateConfig(body).then(result => {
            applyConfig(result.config);
            setEnabled(result.config.enabled);
            setNotice(t('resourceReview.ai.settings.saved'));
        }).catch(cause => {
            setError(describeFailure(cause, 'resourceReview.ai.settings.failed'));
        }).finally(() => {
            setBusy(false);
        });
    };

    const runHealth = () => {
        setHealthError(null);
        setHealth(null);
        setHealthBusy(true);
        void aiApi.checkHealth({
            baseUrl: baseUrl.trim() || undefined,
            textModel: textModel.trim() || undefined,
            visionModel: visionModel.trim() || undefined,
        }).then(result => {
            setHealth(result);
        }).catch(cause => {
            setHealthError(describeFailure(cause, 'resourceReview.ai.settings.healthFailed'));
        }).finally(() => {
            setHealthBusy(false);
        });
    };

    const togglePause = () => {
        setError(null);
        setNotice(null);
        setPauseBusy(true);
        const next = paused !== true;
        void aiApi.setPaused(next).then(result => {
            setPaused(result.paused);
            setCircuit(result.circuit ?? null);
            setNotice(t(next ? 'resourceReview.ai.settings.paused' : 'resourceReview.ai.settings.resumed'));
        }).catch(cause => {
            setError(describeFailure(cause, 'resourceReview.ai.settings.failed'));
        }).finally(() => {
            setPauseBusy(false);
        });
    };

    const runBatch = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setError(null);
        setNotice(null);
        setBatchResult(null);
        setBatchBusy(true);
        const limit = numberOrNull(batchLimit) ?? 0;
        void aiApi.enqueueBatch({
            targetType: batchTargetType,
            task: batchTask,
            limit,
            dryRun: batchDryRun,
        }).then(result => {
            setBatchResult(result);
        }).catch(cause => {
            setError(describeFailure(cause, 'resourceReview.ai.settings.failed'));
        }).finally(() => {
            setBatchBusy(false);
        });
    };

    return <section className="tv-panel op-panel" aria-labelledby="ai-settings-title">
        <div className="op-section-heading">
            <div>
                <h2 id="ai-settings-title"><Settings className="h-4 w-4" />{t('resourceReview.ai.settings.title')}</h2>
                <p>{t('resourceReview.ai.settings.intro')}</p>
            </div>
            <div className="op-actions">
                {enabled === null
                    ? <span className="op-badge">{t('resourceReview.ai.stateUnknown')}</span>
                    : enabled === false || config?.enabled === false
                        ? <span className="op-badge op-badge--warning">{t('resourceReview.ai.stateDisabled')}</span>
                        : <span className="op-badge op-badge--success">{t('resourceReview.ai.stateEnabled')}</span>}
            </div>
        </div>

        {notice && <p role="status" className="op-notice op-notice--success">{notice}</p>}
        {error && <p role="alert" className="resource-distribution-error">{error}</p>}

        {loading ? <div className="op-empty op-empty--compact">
            <IndeterminateSpinner label={t('resourceReview.ai.settings.loading')} size="md" />
        </div> : <form className="op-panel" onSubmit={saveConfig}>
            <div className="op-section-heading">
                <div>
                    <h3>{t('resourceReview.ai.settings.configTitle')}</h3>
                    <p>{t('resourceReview.ai.settings.configHint')}</p>
                </div>
            </div>
            <label className="op-field">
                <span><input type="checkbox" checked={aiEnabled} onChange={event => setAiEnabled(event.target.checked)} />
                    {t('resourceReview.ai.settings.enabled')}</span>
            </label>
            <p className="op-help">{t('resourceReview.ai.settings.enabledHint')}</p>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{t('resourceReview.ai.settings.baseUrl')}
                    <input className="op-input" value={baseUrl} onChange={event => setBaseUrl(event.target.value)} />
                </label>
                <label className="op-field">{t('resourceReview.ai.settings.textModel')}
                    <input className="op-input" value={textModel} onChange={event => setTextModel(event.target.value)} />
                </label>
                <label className="op-field">{t('resourceReview.ai.settings.visionModel')}
                    <input className="op-input" value={visionModel} onChange={event => setVisionModel(event.target.value)} />
                </label>
                <label className="op-field">{t('resourceReview.ai.settings.maxInputChars')}
                    <input className="op-input" type="number" min={0} value={maxInputChars} onChange={event => setMaxInputChars(event.target.value)} />
                </label>
                <label className="op-field">{t('resourceReview.ai.settings.maxOutputTokens')}
                    <input className="op-input" type="number" min={0} value={maxOutputTokens} onChange={event => setMaxOutputTokens(event.target.value)} />
                </label>
                <label className="op-field">{t('resourceReview.ai.settings.timeoutMs')}
                    <input className="op-input" type="number" min={0} value={timeoutMs} onChange={event => setTimeoutMs(event.target.value)} />
                </label>
                <label className="op-field">{t('resourceReview.ai.settings.concurrency')}
                    <input className="op-input" type="number" min={0} value={concurrency} onChange={event => setConcurrency(event.target.value)} />
                </label>
                <label className="op-field">{t('resourceReview.ai.settings.dailyJobLimit')}
                    <input className="op-input" type="number" min={0} value={dailyJobLimit} onChange={event => setDailyJobLimit(event.target.value)} />
                </label>
                <label className="op-field">{t('resourceReview.ai.settings.maxAttempts')}
                    <input className="op-input" type="number" min={0} value={maxAttempts} onChange={event => setMaxAttempts(event.target.value)} />
                </label>
            </div>
            <label className="op-field">
                <span><input type="checkbox" checked={allowImageAnalysis} onChange={event => setAllowImageAnalysis(event.target.checked)} />
                    {t('resourceReview.ai.settings.allowImageAnalysis')}</span>
            </label>
            <p className="op-help">{t('resourceReview.ai.settings.allowImageAnalysisHint')}</p>
            <div className="op-actions">
                <Button type="submit" disabled={busy}>{t('resourceReview.ai.settings.save')}</Button>
            </div>
        </form>}

        <div className="op-section-heading">
            <div>
                <h3>{t('resourceReview.ai.settings.sourceTitle')}</h3>
                <p>{t('resourceReview.ai.settings.sourceHint')}</p>
            </div>
        </div>
        {sourceList.length === 0 ? <p className="op-help">{t('resourceReview.ai.settings.sourceEmpty')}</p>
            : <ul className="op-compact-list">
                {sourceList.map(source => <li key={source.id}>
                    <strong>{source.name}</strong>
                    <span className="op-cell-meta">{source.kind}</span>
                    <label className="op-field">
                        <span>
                            <input type="checkbox"
                                checked={sourceSettings[source.id]?.enabled === true}
                                disabled={sourceBusy === source.id}
                                onChange={event => toggleSourceAi(source.id, event.target.checked)} />
                            {t('resourceReview.ai.settings.sourceEnable')}
                        </span>
                    </label>
                </li>)}
            </ul>}

        <div className="op-section-heading">
            <div>
                <h3>{t('resourceReview.ai.settings.healthTitle')}</h3>
                <p>{t('resourceReview.ai.settings.healthHint')}</p>
            </div>
            <div className="op-actions">
                <Button variant="outline" size="sm" className="op-action" disabled={healthBusy} onClick={runHealth}>
                    <Gauge className="h-4 w-4" />{t('resourceReview.ai.settings.healthButton')}
                </Button>
            </div>
        </div>
        {healthBusy && <div className="op-empty op-empty--compact">
            <IndeterminateSpinner label={t('resourceReview.ai.settings.healthRunning')} size="sm" />
        </div>}
        {healthError && <p role="alert" className="resource-distribution-error">{healthError}</p>}
        {health && <div className="resource-candidate-context">
            <h4>{t('resourceReview.ai.settings.healthResult')}</h4>
            <p>{health.reachable ? t('resourceReview.ai.settings.healthReachable') : t('resourceReview.ai.settings.healthUnreachable')}</p>
            {health.errorCode && <p className="resource-distribution-error">{health.errorCode}</p>}
            {health.errorMessage && <p className="op-cell-meta">{health.errorMessage}</p>}
            <dl>
                <div>
                    <dt>{t('resourceReview.ai.settings.healthTextModel')}</dt>
                    <dd>{health.textModel
                        ? `${health.textModel.name} · ${health.textModel.available ? t('resourceReview.ai.settings.healthPresent') : t('resourceReview.ai.settings.healthMissing')}`
                        : '—'}</dd>
                </div>
                <div>
                    <dt>{t('resourceReview.ai.settings.healthVisionModel')}</dt>
                    <dd>{health.visionModel
                        ? `${health.visionModel.name} · ${health.visionModel.available ? t('resourceReview.ai.settings.healthPresent') : t('resourceReview.ai.settings.healthMissing')}`
                        : '—'}</dd>
                </div>
            </dl>
            <h4>{t('resourceReview.ai.settings.healthModels')}</h4>
            {health.models.length === 0 ? <p>{t('resourceReview.ai.settings.healthModelsEmpty')}</p>
                : <ul>{health.models.map(model => <li key={model.digest || model.name}>{model.name}</li>)}</ul>}
        </div>}

        <div className="op-section-heading">
            <div>
                <h3>{t('resourceReview.ai.settings.pauseTitle')}</h3>
                <p>{t('resourceReview.ai.settings.pauseHint')}</p>
            </div>
            <div className="op-actions">
                {paused === true && <span className="op-badge op-badge--warning">{t('resourceReview.ai.settings.pausedState')}</span>}
                <Button variant="outline" size="sm" className="op-action" disabled={pauseBusy} onClick={togglePause}>
                    <Power className="h-4 w-4" />{t(paused === true ? 'resourceReview.ai.settings.resume' : 'resourceReview.ai.settings.pause')}
                </Button>
            </div>
        </div>
        {circuit != null && <div className="resource-candidate-context">
            <h4>{t('resourceReview.ai.settings.circuitTitle')}</h4>
            <pre>{JSON.stringify(circuit, null, 2)}</pre>
        </div>}

        <div className="op-section-heading">
            <div>
                <h3>{t('resourceReview.ai.settings.batchTitle')}</h3>
                <p>{t('resourceReview.ai.settings.batchHint')}</p>
            </div>
        </div>
        <form className="op-panel" onSubmit={runBatch}>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{t('resourceReview.ai.settings.batchTargetType')}
                    <select className="op-input" value={batchTargetType} onChange={event => setBatchTargetType(event.target.value as AiTargetType)}>
                        {BATCH_TARGETS.map(value => <option key={value} value={value}>{t(`resourceReview.ai.settings.targetType.${value}`)}</option>)}
                    </select>
                </label>
                <label className="op-field">{t('resourceReview.ai.settings.batchTask')}
                    <select className="op-input" value={batchTask} onChange={event => setBatchTask(event.target.value as AiTask)}>
                        {BATCH_TASKS.map(value => <option key={value} value={value}>{t(`resourceReview.ai.task_${value}`)}</option>)}
                    </select>
                </label>
                <label className="op-field">{t('resourceReview.ai.settings.batchLimit')}
                    <input className="op-input" type="number" min={1} value={batchLimit} onChange={event => setBatchLimit(event.target.value)} />
                </label>
            </div>
            <label className="op-field">
                <span><input type="checkbox" checked={batchDryRun} onChange={event => setBatchDryRun(event.target.checked)} />
                    {t('resourceReview.ai.settings.batchDryRun')}</span>
            </label>
            <p className="op-help">{t('resourceReview.ai.settings.batchDryRunHint')}</p>
            <div className="op-actions">
                <Button type="submit" variant={batchDryRun ? 'outline' : 'default'} disabled={batchBusy}>
                    <Play className="h-4 w-4" />{t('resourceReview.ai.settings.batchRun')}
                </Button>
            </div>
        </form>
        {batchResult && <div className="resource-candidate-context">
            <h4>{t('resourceReview.ai.settings.batchResult')}</h4>
            <p>{batchResult.dryRun
                ? t('resourceReview.ai.settings.batchDryRunDone', { considered: batchResult.considered })
                : t('resourceReview.ai.settings.batchDone', { considered: batchResult.considered, enqueued: batchResult.enqueued, skipped: batchResult.skipped })}</p>
            <dl>
                <div><dt>{t('resourceReview.ai.settings.batchConsidered')}</dt><dd>{batchResult.considered}</dd></div>
                <div><dt>{t('resourceReview.ai.settings.batchEnqueued')}</dt><dd>{batchResult.enqueued}</dd></div>
                <div><dt>{t('resourceReview.ai.settings.batchSkipped')}</dt><dd>{batchResult.skipped}</dd></div>
            </dl>
        </div>}

        {config && <div className="resource-candidate-context">
            <h4>{t('resourceReview.ai.settings.versionsTitle')}</h4>
            <p>{t('resourceReview.ai.settings.versionsHint')}</p>
            <dl>
                <div><dt>{t('resourceReview.ai.settings.redactionVersion')}</dt><dd>{config.redactionVersion || '—'}</dd></div>
                <div><dt>{t('resourceReview.ai.settings.taxonomyVersion')}</dt><dd>{config.taxonomyVersion || '—'}</dd></div>
                <div><dt>{t('resourceReview.ai.settings.provider')}</dt><dd>{config.provider || '—'}</dd></div>
                <div><dt>{t('resourceReview.ai.settings.embeddingModel')}</dt><dd>{config.embeddingModel || '—'}</dd></div>
                <div><dt>{t('resourceReview.ai.settings.temperature')}</dt><dd>{config.temperature}</dd></div>
                <div><dt>{t('resourceReview.ai.settings.keepAlive')}</dt><dd>{config.keepAlive || '—'}</dd></div>
                <div><dt>{t('resourceReview.ai.settings.autoEnqueue')}</dt><dd>{config.autoEnqueueNewCandidates ? t('resourceReview.ai.settings.yes') : t('resourceReview.ai.settings.no')}</dd></div>
            </dl>
        </div>}
    </section>;
}
