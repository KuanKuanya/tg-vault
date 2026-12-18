import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiActionError } from '../../services/apiActionError';
import {
    resourceScaleApi,
    GRAY_ACTIONS,
    GRAY_STAGES,
    COST_KINDS,
    COST_SCOPE_TYPES,
    BUDGET_PERIODS,
    type BudgetInput,
    type BudgetView,
    type CostKind,
    type CostOverview,
    type CostScopeType,
    type GrayAction,
    type GrayRelease,
    type GrayStage,
    type BudgetPeriod,
    type ScaleBatch,
    type ScaleBatchInput,
    type ScaleBatchState,
} from '../../services/resourceScaleApi';
import { Button } from '../ui/Button';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { Gauge, Plus, RefreshCw, ShieldAlert, Trash2 } from '../ui/icons';import './ResourceScalePage.css';

type ActionError = { message: string; code: string | null; detail: string | null };

type GrayFormState = {
    scopeKey: string;
    action: GrayAction;
    stage: GrayStage;
    rolloutPercent: string;
    reason: string;
};

type BudgetFormState = {
    scopeType: CostScopeType;
    scopeKey: string;
    costKind: CostKind;
    period: BudgetPeriod;
    limitAmount: string;
    warnRatio: string;
    reason: string;
};

type BatchFormState = {
    scopeKey: string;
    windowStart: string;
    windowEnd: string;
    limit: string;
    dryRun: boolean;
};

const emptyGrayForm: GrayFormState = {
    scopeKey: 'global',
    action: 'analyzeLocal',
    stage: 'shadow',
    rolloutPercent: '0',
    reason: '',
};

const emptyBudgetForm: BudgetFormState = {
    scopeType: 'global',
    scopeKey: 'global',
    costKind: 'ai_inference',
    period: 'monthly',
    limitAmount: '',
    warnRatio: '0.8',
    reason: '',
};

const emptyBatchForm: BatchFormState = {
    scopeKey: 'global',
    windowStart: '',
    windowEnd: '',
    limit: '',
    dryRun: true,
};

function describe(cause: unknown, fallback: string, errorCopy: (code: string | null | undefined) => string | null): ActionError {
    if (cause instanceof ApiActionError) {
        return { message: cause.message, code: cause.code ?? null, detail: errorCopy(cause.code) };
    }
    if (cause instanceof Error && cause.message) {
        return { message: cause.message, code: null, detail: null };
    }
    return { message: fallback, code: null, detail: null };
}

function nonNegativeNumber(raw: string): number | null {
    const text = raw.trim();
    if (!text) return null;
    const value = Number(text);
    return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * M7 规模化运营页面。
 *
 * 三个区块对应 M7 的三类运营控制面：
 *   - 动作级灰度分档：每类动作单独灰度，新来源不继承全局许可；
 *   - 成本预算：按作用域设置上限，超预算只暂停相关写入；
 *   - 成本台账与总览：按来源/账号/站点下钻。
 *
 * 页面只展示后端返回的结论，不自己臆造成功或失败。
 */
export function ResourceScalePage() {
    const { t, i18n } = useTranslation();
    const copy = useCallback((key: string, options?: Record<string, unknown>) => t(`resourceScale.${key}`, options), [t]);
    /** 已知错误码映射到本地文案；没有对应文案时返回 null，由调用方回退到后端原文。 */
    const errorCopy = useCallback((code: string | null | undefined): string | null => {
        if (!code) return null;
        const key = `resourceScale.errors.${code}`;
        return i18n.exists(key) ? t(key) : null;
    }, [i18n, t]);

    const [releases, setReleases] = useState<GrayRelease[]>([]);
    const [releasesLoading, setReleasesLoading] = useState(true);
    const [releasesError, setReleasesError] = useState<string | null>(null);

    const [budgets, setBudgets] = useState<BudgetView[]>([]);
    const [budgetsLoading, setBudgetsLoading] = useState(true);
    const [budgetsError, setBudgetsError] = useState<string | null>(null);

    const [overview, setOverview] = useState<CostOverview | null>(null);
    const [overviewError, setOverviewError] = useState<string | null>(null);

    const [batches, setBatches] = useState<ScaleBatch[]>([]);
    const [batchesLoading, setBatchesLoading] = useState(true);
    const [batchesError, setBatchesError] = useState<string | null>(null);

    const [grayForm, setGrayForm] = useState<GrayFormState>(emptyGrayForm);
    const [budgetForm, setBudgetForm] = useState<BudgetFormState>(emptyBudgetForm);
    const [batchForm, setBatchForm] = useState<BatchFormState>(emptyBatchForm);

    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState<ActionError | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [refreshKey, setRefreshKey] = useState(0);

    const loadReleases = useCallback(async (signal?: AbortSignal) => {
        setReleasesLoading(true);
        setReleasesError(null);
        try {
            const result = await resourceScaleApi.listGrayReleases({ limit: 100 }, signal);
            if (signal?.aborted) return;
            setReleases(result.items);
        } catch (cause) {
            if (signal?.aborted) return;
            setReleases([]);
            setReleasesError(describe(cause, copy('loadError'), errorCopy).message);
        } finally {
            if (!signal?.aborted) setReleasesLoading(false);
        }
    }, [copy, errorCopy]);

    const loadBudgets = useCallback(async (signal?: AbortSignal) => {
        setBudgetsLoading(true);
        setBudgetsError(null);
        try {
            const result = await resourceScaleApi.listBudgets({ limit: 100 }, signal);
            if (signal?.aborted) return;
            setBudgets(result.items);
        } catch (cause) {
            if (signal?.aborted) return;
            setBudgets([]);
            setBudgetsError(describe(cause, copy('loadError'), errorCopy).message);
        } finally {
            if (!signal?.aborted) setBudgetsLoading(false);
        }
    }, [copy, errorCopy]);

    const loadOverview = useCallback(async (signal?: AbortSignal) => {
        setOverviewError(null);
        try {
            const result = await resourceScaleApi.getCostOverview({}, signal);
            if (signal?.aborted) return;
            setOverview(result);
        } catch (cause) {
            if (signal?.aborted) return;
            setOverview(null);
            setOverviewError(describe(cause, copy('loadError'), errorCopy).message);
        }
    }, [copy, errorCopy]);

    const loadBatches = useCallback(async (signal?: AbortSignal) => {
        setBatchesLoading(true);
        setBatchesError(null);
        try {
            const result = await resourceScaleApi.listScaleBatches({ limit: 50 }, signal);
            if (signal?.aborted) return;
            setBatches(result.items);
        } catch (cause) {
            if (signal?.aborted) return;
            setBatches([]);
            setBatchesError(describe(cause, copy('loadError'), errorCopy).message);
        } finally {
            if (!signal?.aborted) setBatchesLoading(false);
        }
    }, [copy, errorCopy]);

    useEffect(() => {
        const controller = new AbortController();
        void loadReleases(controller.signal);
        void loadBudgets(controller.signal);
        void loadOverview(controller.signal);
        void loadBatches(controller.signal);
        return () => controller.abort();
    }, [loadReleases, loadBudgets, loadOverview, loadBatches, refreshKey]);

    /** 按动作分组展示灰度档：一眼看出哪类动作还没放量。 */
    const releasesByAction = useMemo(() => {
        const map = new Map<string, GrayRelease[]>();
        for (const action of GRAY_ACTIONS) map.set(action, []);
        for (const release of releases) {
            const list = map.get(release.action);
            if (list) list.push(release);
            else map.set(release.action, [release]);
        }
        return map;
    }, [releases]);

    const submitGray = useCallback(async (event: FormEvent) => {
        event.preventDefault();
        const percent = nonNegativeNumber(grayForm.rolloutPercent);
        if (percent === null || percent > 100) {
            setActionError({ message: copy('gray.percentInvalid'), code: null, detail: null });
            return;
        }
        if (!grayForm.reason.trim()) {
            setActionError({ message: copy('gray.reasonRequired'), code: null, detail: null });
            return;
        }
        setBusy(true);
        setActionError(null);
        setNotice(null);
        try {
            await resourceScaleApi.upsertGrayRelease({
                scopeKey: grayForm.scopeKey.trim(),
                action: grayForm.action,
                stage: grayForm.stage,
                rolloutPercent: percent,
                reason: grayForm.reason.trim(),
            });
            setNotice(copy('gray.saved'));
            setGrayForm(current => ({ ...current, reason: '' }));
            setRefreshKey(value => value + 1);
        } catch (cause) {
            setActionError(describe(cause, copy('gray.saveFailed'), errorCopy));
        } finally {
            setBusy(false);
        }
    }, [copy, errorCopy, grayForm]);

    const revokeGray = useCallback(async (release: GrayRelease) => {
        const reason = window.prompt(copy('gray.revokeReasonPrompt'));
        if (reason === null) return;
        if (!reason.trim()) {
            setActionError({ message: copy('gray.reasonRequired'), code: null, detail: null });
            return;
        }
        setBusy(true);
        setActionError(null);
        setNotice(null);
        try {
            await resourceScaleApi.revokeGrayRelease(release.id, reason.trim());
            setNotice(copy('gray.revoked'));
            setRefreshKey(value => value + 1);
        } catch (cause) {
            setActionError(describe(cause, copy('gray.revokeFailed'), errorCopy));
        } finally {
            setBusy(false);
        }
    }, [copy, errorCopy]);

    const submitBudget = useCallback(async (event: FormEvent) => {
        event.preventDefault();
        const limit = nonNegativeNumber(budgetForm.limitAmount);
        if (limit === null) {
            setActionError({ message: copy('budget.limitInvalid'), code: null, detail: null });
            return;
        }
        const warn = nonNegativeNumber(budgetForm.warnRatio);
        if (warn === null || warn <= 0 || warn > 1) {
            setActionError({ message: copy('budget.warnInvalid'), code: null, detail: null });
            return;
        }
        const body: BudgetInput = {
            scopeType: budgetForm.scopeType,
            scopeKey: budgetForm.scopeKey.trim(),
            costKind: budgetForm.costKind,
            period: budgetForm.period,
            limitAmount: limit,
            warnRatio: warn,
        };
        if (budgetForm.reason.trim()) body.reason = budgetForm.reason.trim();
        setBusy(true);
        setActionError(null);
        setNotice(null);
        try {
            await resourceScaleApi.setBudget(body);
            setNotice(copy('budget.saved'));
            setBudgetForm(current => ({ ...current, limitAmount: '', reason: '' }));
            setRefreshKey(value => value + 1);
        } catch (cause) {
            setActionError(describe(cause, copy('budget.saveFailed'), errorCopy));
        } finally {
            setBusy(false);
        }
    }, [copy, errorCopy, budgetForm]);

    const submitBatch = useCallback(async (event: FormEvent) => {
        event.preventDefault();
        const scopeKey = batchForm.scopeKey.trim();
        if (!scopeKey) {
            setActionError({ message: copy('batch.scopeRequired'), code: null, detail: null });
            return;
        }
        const body: ScaleBatchInput = { scopeKey, dryRun: batchForm.dryRun };
        if (batchForm.windowStart.trim()) body.windowStart = batchForm.windowStart.trim();
        if (batchForm.windowEnd.trim()) body.windowEnd = batchForm.windowEnd.trim();
        const limit = nonNegativeNumber(batchForm.limit);
        if (batchForm.limit.trim() && limit === null) {
            setActionError({ message: copy('batch.limitInvalid'), code: null, detail: null });
            return;
        }
        if (limit !== null) body.limit = limit;
        setBusy(true);
        setActionError(null);
        setNotice(null);
        try {
            const result = await resourceScaleApi.runScaleBatch(body);
            const counters = {
                scanned: result.scanned,
                succeeded: result.succeeded,
                failed: result.failed,
                skipped: result.skipped,
            };
            // 预演不写批次台账，必须在提示里说清楚，否则运营会以为批次已落库。
            setNotice(copy(batchForm.dryRun ? 'batch.dryRunResult' : 'batch.result', counters));
            setRefreshKey(value => value + 1);
        } catch (cause) {
            setActionError(describe(cause, copy('batch.saveFailed'), errorCopy));
        } finally {
            setBusy(false);
        }
    }, [batchForm, copy, errorCopy]);

    const stageLabel = useCallback((stage: GrayStage) => copy(`gray.stages.${stage}`), [copy]);
    const budgetStateLabel = useCallback((state: BudgetView['state']) => copy(`budget.states.${state}`), [copy]);
    const batchStateLabel = useCallback((state: ScaleBatchState) => copy(`batch.states.${state}`), [copy]);

    return (
        <div className="tv-scale-page">
            <header className="tv-scale-page__header">
                <div>
                    <h1>{copy('title')}</h1>
                    <p className="tv-scale-page__subtitle">{copy('subtitle')}</p>
                </div>
                <Button variant="outline" onClick={() => setRefreshKey(value => value + 1)} disabled={busy}>
                    <RefreshCw size={16} /> {copy('refresh')}
                </Button>
            </header>

            {notice ? <p className="tv-scale-page__notice" role="status">{notice}</p> : null}
            {actionError ? (
                <p className="tv-scale-page__error" role="alert">
                    {actionError.message}
                    {actionError.code ? <span className="tv-scale-page__code">{actionError.code}</span> : null}
                    {actionError.detail ? <span className="tv-scale-page__detail">{actionError.detail}</span> : null}
                </p>
            ) : null}

            <section className="tv-scale-section" aria-labelledby="tv-scale-gray-title">
                <h2 id="tv-scale-gray-title">{copy('gray.title')}</h2>
                <p className="tv-scale-section__hint">{copy('gray.hint')}</p>

                <form className="tv-scale-form" onSubmit={submitGray}>
                    <label>
                        <span>{copy('gray.scopeKey')}</span>
                        <input
                            className="op-input"
                            value={grayForm.scopeKey}
                            onChange={event => setGrayForm(current => ({ ...current, scopeKey: event.target.value }))}
                            placeholder="global / site:default / source:{uuid}"
                        />
                    </label>
                    <label>
                        <span>{copy('gray.action')}</span>
                        <select
                            className="op-input"
                            value={grayForm.action}
                            onChange={event => setGrayForm(current => ({ ...current, action: event.target.value as GrayAction }))}
                        >
                            {GRAY_ACTIONS.map(action => (
                                <option key={action} value={action}>{action}</option>
                            ))}
                        </select>
                    </label>
                    <label>
                        <span>{copy('gray.stage')}</span>
                        <select
                            className="op-input"
                            value={grayForm.stage}
                            onChange={event => setGrayForm(current => ({ ...current, stage: event.target.value as GrayStage }))}
                        >
                            {GRAY_STAGES.map(stage => (
                                <option key={stage} value={stage}>{stageLabel(stage)}</option>
                            ))}
                        </select>
                    </label>
                    <label>
                        <span>{copy('gray.percent')}</span>
                        <input
                            className="op-input"
                            type="number"
                            min={0}
                            max={100}
                            value={grayForm.rolloutPercent}
                            onChange={event => setGrayForm(current => ({ ...current, rolloutPercent: event.target.value }))}
                        />
                    </label>
                    <label>
                        <span>{copy('gray.reason')}</span>
                        <input
                            className="op-input"
                            value={grayForm.reason}
                            onChange={event => setGrayForm(current => ({ ...current, reason: event.target.value }))}
                        />
                    </label>
                    <Button type="submit" disabled={busy}>
                        <Plus size={16} /> {copy('gray.submit')}
                    </Button>
                </form>

                {releasesLoading ? <IndeterminateSpinner label={copy('loading')} /> : null}
                {releasesError ? <p className="tv-scale-page__error" role="alert">{releasesError}</p> : null}
                {!releasesLoading && !releasesError && releases.length === 0 ? (
                    <p className="tv-scale-page__empty">{copy('gray.empty')}</p>
                ) : null}

                <div className="tv-scale-gray-grid">
                    {GRAY_ACTIONS.map(action => {
                        const list = releasesByAction.get(action) ?? [];
                        return (
                            <article key={action} className="tv-scale-gray-card">
                                <h3>{action}</h3>
                                {list.length === 0 ? (
                                    <p className="tv-scale-page__empty">{copy('gray.actionEmpty')}</p>
                                ) : (
                                    <ul className="tv-scale-gray-list">
                                        {list.map(release => (
                                            <li key={release.id}>
                                                <span className="tv-scale-page__badge">{stageLabel(release.stage)}</span>
                                                <span className="tv-scale-gray-list__scope">{release.scopeKey}</span>
                                                {release.stage === 'limited' ? (
                                                    <span className="tv-scale-gray-list__percent">{release.rolloutPercent}%</span>
                                                ) : null}
                                                <span className="tv-scale-gray-list__reason">{release.reason}</span>
                                                <Button
                                                    variant="ghost"
                                                    size="sm"
                                                    disabled={busy}
                                                    onClick={() => void revokeGray(release)}
                                                >
                                                    <Trash2 size={14} /> {copy('gray.revoke')}
                                                </Button>
                                            </li>
                                        ))}
                                    </ul>
                                )}
                            </article>
                        );
                    })}
                </div>
            </section>

            <section className="tv-scale-section" aria-labelledby="tv-scale-budget-title">
                <h2 id="tv-scale-budget-title">{copy('budget.title')}</h2>
                <p className="tv-scale-section__hint">{copy('budget.hint')}</p>

                <form className="tv-scale-form" onSubmit={submitBudget}>
                    <label>
                        <span>{copy('budget.scopeType')}</span>
                        <select
                            className="op-input"
                            value={budgetForm.scopeType}
                            onChange={event => setBudgetForm(current => ({
                                ...current,
                                scopeType: event.target.value as CostScopeType,
                                scopeKey: event.target.value === 'global' ? 'global' : current.scopeKey,
                            }))}
                        >
                            {COST_SCOPE_TYPES.map(scope => (
                                <option key={scope} value={scope}>{scope}</option>
                            ))}
                        </select>
                    </label>
                    <label>
                        <span>{copy('budget.scopeKey')}</span>
                        <input
                            className="op-input"
                            value={budgetForm.scopeKey}
                            onChange={event => setBudgetForm(current => ({ ...current, scopeKey: event.target.value }))}
                            placeholder="global / source:{uuid} / account:{uuid}"
                        />
                    </label>
                    <label>
                        <span>{copy('budget.costKind')}</span>
                        <select
                            className="op-input"
                            value={budgetForm.costKind}
                            onChange={event => setBudgetForm(current => ({ ...current, costKind: event.target.value as CostKind }))}
                        >
                            {COST_KINDS.map(kind => (
                                <option key={kind} value={kind}>{kind}</option>
                            ))}
                        </select>
                    </label>
                    <label>
                        <span>{copy('budget.period')}</span>
                        <select
                            className="op-input"
                            value={budgetForm.period}
                            onChange={event => setBudgetForm(current => ({ ...current, period: event.target.value as BudgetPeriod }))}
                        >
                            {BUDGET_PERIODS.map(period => (
                                <option key={period} value={period}>{period}</option>
                            ))}
                        </select>
                    </label>
                    <label>
                        <span>{copy('budget.limit')}</span>
                        <input
                            className="op-input"
                            type="number"
                            min={0}
                            step="0.01"
                            value={budgetForm.limitAmount}
                            onChange={event => setBudgetForm(current => ({ ...current, limitAmount: event.target.value }))}
                        />
                    </label>
                    <label>
                        <span>{copy('budget.warnRatio')}</span>
                        <input
                            className="op-input"
                            type="number"
                            min={0}
                            max={1}
                            step="0.05"
                            value={budgetForm.warnRatio}
                            onChange={event => setBudgetForm(current => ({ ...current, warnRatio: event.target.value }))}
                        />
                    </label>
                    <label>
                        <span>{copy('budget.reason')}</span>
                        <input
                            className="op-input"
                            value={budgetForm.reason}
                            onChange={event => setBudgetForm(current => ({ ...current, reason: event.target.value }))}
                        />
                    </label>
                    <Button type="submit" disabled={busy}>
                        <Gauge size={16} /> {copy('budget.submit')}
                    </Button>
                </form>

                {budgetsLoading ? <IndeterminateSpinner label={copy('loading')} /> : null}
                {budgetsError ? <p className="tv-scale-page__error" role="alert">{budgetsError}</p> : null}
                {!budgetsLoading && !budgetsError && budgets.length === 0 ? (
                    <p className="tv-scale-page__empty">{copy('budget.empty')}</p>
                ) : null}
                {budgets.length > 0 ? (
                    <table className="tv-scale-table">
                        <thead>
                            <tr>
                                <th>{copy('budget.columns.scope')}</th>
                                <th>{copy('budget.columns.kind')}</th>
                                <th>{copy('budget.columns.period')}</th>
                                <th>{copy('budget.columns.limit')}</th>
                                <th>{copy('budget.columns.consumed')}</th>
                                <th>{copy('budget.columns.state')}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {budgets.map(budget => (
                                <tr key={`${budget.scopeType}:${budget.scopeKey}:${budget.costKind}:${budget.period}`}>
                                    <td>{budget.scopeKey}</td>
                                    <td>{budget.costKind}</td>
                                    <td>{budget.period}</td>
                                    <td>{budget.limitAmount === null ? copy('budget.unlimited') : budget.limitAmount}</td>
                                    <td>{budget.consumedAmount}</td>
                                    <td>
                                        <span className="tv-scale-page__badge">{budgetStateLabel(budget.state)}</span>
                                        {budget.warning ? (
                                            <span className="tv-scale-page__warn">
                                                <ShieldAlert size={14} /> {copy('budget.warning')}
                                            </span>
                                        ) : null}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                ) : null}
            </section>

            <section className="tv-scale-section" aria-labelledby="tv-scale-batch-title">
                <h2 id="tv-scale-batch-title">{copy('batch.title')}</h2>
                <p className="tv-scale-section__hint">{copy('batch.hint')}</p>

                <form className="tv-scale-form" onSubmit={submitBatch}>
                    <label>
                        <span>{copy('batch.scopeKey')}</span>
                        <input
                            className="op-input"
                            value={batchForm.scopeKey}
                            onChange={event => setBatchForm(current => ({ ...current, scopeKey: event.target.value }))}
                            placeholder="global / source:{uuid}"
                        />
                    </label>
                    <label>
                        <span>{copy('batch.windowStart')}</span>
                        <input
                            className="op-input"
                            type="datetime-local"
                            value={batchForm.windowStart}
                            onChange={event => setBatchForm(current => ({ ...current, windowStart: event.target.value }))}
                        />
                    </label>
                    <label>
                        <span>{copy('batch.windowEnd')}</span>
                        <input
                            className="op-input"
                            type="datetime-local"
                            value={batchForm.windowEnd}
                            onChange={event => setBatchForm(current => ({ ...current, windowEnd: event.target.value }))}
                        />
                    </label>
                    <label>
                        <span>{copy('batch.limit')}</span>
                        <input
                            className="op-input"
                            type="number"
                            min={0}
                            value={batchForm.limit}
                            onChange={event => setBatchForm(current => ({ ...current, limit: event.target.value }))}
                        />
                    </label>
                    <label className="tv-scale-form__check">
                        <input
                            type="checkbox"
                            checked={batchForm.dryRun}
                            onChange={event => setBatchForm(current => ({ ...current, dryRun: event.target.checked }))}
                        />
                        <span>{copy('batch.dryRun')}</span>
                    </label>
                    <Button type="submit" disabled={busy}>
                        <RefreshCw size={16} /> {copy('batch.submit')}
                    </Button>
                </form>

                {batchesLoading ? <IndeterminateSpinner label={copy('loading')} /> : null}
                {batchesError ? <p className="tv-scale-page__error" role="alert">{batchesError}</p> : null}
                {!batchesLoading && !batchesError && batches.length === 0 ? (
                    <p className="tv-scale-page__empty">{copy('batch.empty')}</p>
                ) : null}
                {batches.length > 0 ? (
                    <table className="tv-scale-table">
                        <thead>
                            <tr>
                                <th>{copy('batch.columns.scope')}</th>
                                <th>{copy('batch.columns.state')}</th>
                                <th>{copy('batch.columns.sources')}</th>
                                <th>{copy('batch.columns.tasks')}</th>
                                <th>{copy('batch.columns.succeeded')}</th>
                                <th>{copy('batch.columns.failed')}</th>
                                <th>{copy('batch.columns.skipped')}</th>
                                <th>{copy('batch.columns.items')}</th>
                                <th>{copy('batch.columns.startedAt')}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {batches.map(batch => (
                                <tr key={batch.id}>
                                    <td>{batch.scopeKey}</td>
                                    <td>
                                        <span className="tv-scale-page__badge">{batchStateLabel(batch.state)}</span>
                                    </td>
                                    <td>{batch.sourceCount}</td>
                                    <td>{batch.taskCount}</td>
                                    <td>{batch.successCount}</td>
                                    <td>{batch.failureCount}</td>
                                    <td>{batch.skippedCount}</td>
                                    <td>{batch.itemsIngested}/{batch.itemsTotal}</td>
                                    <td>{new Date(batch.startedAt).toLocaleString()}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                ) : null}
            </section>

            <section className="tv-scale-section" aria-labelledby="tv-scale-overview-title">
                <h2 id="tv-scale-overview-title">{copy('overview.title')}</h2>
                <p className="tv-scale-section__hint">{copy('overview.hint')}</p>
                {overviewError ? <p className="tv-scale-page__error" role="alert">{overviewError}</p> : null}
                {!overviewError && overview ? (
                    <>
                        {overview.items.length === 0 ? (
                            <p className="tv-scale-page__empty">{copy('overview.empty')}</p>
                        ) : (
                            <table className="tv-scale-table">
                                <thead>
                                    <tr>
                                        <th>{copy('overview.columns.scope')}</th>
                                        <th>{copy('overview.columns.kind')}</th>
                                        <th>{copy('overview.columns.currency')}</th>
                                        <th>{copy('overview.columns.entries')}</th>
                                        <th>{copy('overview.columns.amount')}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {overview.items.map(item => (
                                        <tr key={`${item.scopeType}:${item.scopeKey}:${item.costKind}:${item.currency}`}>
                                            <td>{item.scopeKey}</td>
                                            <td>{item.costKind}</td>
                                            <td>{item.currency}</td>
                                            <td>{item.entries}</td>
                                            <td>{item.amount}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        )}
                        <ul className="tv-scale-totals">
                            {overview.totals.map(total => (
                                <li key={total.currency}>
                                    <span>{total.currency}</span>
                                    <span>{total.entries}</span>
                                    <span>{total.amount}</span>
                                </li>
                            ))}
                        </ul>
                    </>
                ) : null}
            </section>
        </div>
    );
}

export default ResourceScalePage;
