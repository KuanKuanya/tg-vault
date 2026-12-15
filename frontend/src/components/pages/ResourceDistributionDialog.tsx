import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiActionError } from '../../services/apiActionError';
import resourceApi, { type ResourceDistributionPlan, type ResourceDistributionSummary } from '../../services/resourceApi';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { ListChecks, X } from '../ui/icons';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { dateOf } from './resourceCandidateFormat';

export function DistributionDialog({ onClose, initialPlanId }: { onClose: () => void; initialPlanId: string }) {
    const { t } = useTranslation();
    const [planId, setPlanId] = useState('');
    const [plan, setPlan] = useState<ResourceDistributionPlan | null>(null);
    const [recent, setRecent] = useState<ResourceDistributionSummary[] | null>();
    const [loading, setLoading] = useState(false);
    const [workerEnabled, setWorkerEnabled] = useState<boolean>();
    const [updating, setUpdating] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const pending = useRef<AbortController | null>(null);
    useEffect(() => {
        const controller = new AbortController();
        void resourceApi.listRecentDistributionPlans(controller.signal).then(result => {
            if (!controller.signal.aborted) {
                setRecent(result.items);
                setWorkerEnabled(result.workerEnabled);
            }
        }).catch(() => {
            if (!controller.signal.aborted) setRecent(null);
        });
        return () => {
            controller.abort();
            pending.current?.abort();
        };
    }, []);

    const lookup = async (id: string, background = false) => {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
            setError(t('resourceReview.distribution.invalid'));
            return;
        }
        pending.current?.abort();
        const controller = new AbortController();
        pending.current = controller;
        setPlanId(id);
        if (plan?.planId !== id) setPlan(null);
        if (!background) setLoading(true);
        setError(null);
        try {
            const result = await resourceApi.getDistributionPlan(id, controller.signal);
            if (!controller.signal.aborted) {
                setPlan(result);
                setWorkerEnabled(result.workerEnabled);
            }
        } catch (cause) {
            if (controller.signal.aborted) return;
            setPlan(null);
            setError(t(cause instanceof ApiActionError && cause.status === 404
                ? 'resourceReview.distribution.notFound' : 'resourceReview.distribution.failed'));
        } finally {
            if (!controller.signal.aborted) setLoading(false);
        }
    };

    useEffect(() => {
        if (initialPlanId) void lookup(initialPlanId);
    }, [initialPlanId]);

    useEffect(() => {
        if (!plan?.workerEnabled || loading || updating || !['QUEUED', 'RUNNING', 'PARTIAL_READY'].includes(plan.state)) return;
        if (!plan.targets.some(target => target.managed && !['READY', 'BROKEN', 'FAILED_FINAL'].includes(target.state))) return;
        const timer = window.setTimeout(() => void lookup(plan.planId, true), 2500);
        return () => window.clearTimeout(timer);
    }, [plan, updating, loading]);

    async function updateShare(targetId: string, action: 'check' | 'repair') {
        if (!plan || updating || loading) return;
        pending.current?.abort();
        setUpdating(true);
        setError(null);
        try {
            await resourceApi.updateShare(targetId, action);
            await lookup(plan.planId);
        } catch (cause) {
            await lookup(plan.planId);
            setError(cause instanceof ApiActionError ? cause.message : t('resourceReview.processing.failed'));
        } finally {
            setUpdating(false);
        }
    }

    const label = (state: string) => t(`resourceReview.distribution.state.${state}`, { defaultValue: state });
    return (
        <Dialog open onClose={onClose} closeOnEscape={!updating} closeOnBackdrop={!updating} labelledBy="distribution-title" className="resource-distribution-dialog">
            <div className="tv-modal-header">
                <span className="tv-modal-icon"><ListChecks className="h-5 w-5" /></span>
                <div className="tv-modal-heading"><h2 className="tv-modal-title" id="distribution-title">{t('resourceReview.distribution.title')}</h2></div>
                <Button variant="ghost" size="icon" disabled={updating} onClick={onClose} aria-label={t('resourceReview.actions.close')}><X className="h-4 w-4" /></Button>
            </div>
            <div className="tv-modal-body resource-candidate-form">
                {workerEnabled !== undefined && <p className="resource-queue-warning" role="status">
                    {t(workerEnabled ? 'resourceReview.processing.demo' : 'resourceReview.processing.disabled')}
                </p>}
                <section className="resource-distribution-recent" aria-labelledby="distribution-recent" aria-busy={recent === undefined}>
                    <h3 id="distribution-recent" className="resource-candidate-raw-label">{t('resourceReview.distribution.recent')}</h3>
                    {recent === undefined ? <IndeterminateSpinner size="sm" label={t('resourceReview.loading')} />
                        : recent === null ? <p role="status">{t('resourceReview.distribution.recentFailed')}</p>
                        : recent.length === 0 ? <p>{t('resourceReview.distribution.recentEmpty')}</p>
                        : <ul>{recent.map(item => {
                            const detail = plan?.planId === item.planId ? plan : null;
                            return <li key={item.planId}>
                                <button type="button" disabled={updating} aria-pressed={planId.trim().toLowerCase() === item.planId}
                                    onClick={() => void lookup(item.planId)}>
                                    <strong title={item.title}>{item.title || t('resourceReview.untitled')}</strong>
                                    <span className="op-badge">{label(detail?.state ?? item.state)}</span>
                                    <span className="resource-distribution-summary">
                                        <time dateTime={item.createdAt}>{dateOf(item.createdAt, t('resourceReview.timeUnknown'))}</time>
                                        <span>{t('resourceReview.distribution.version', { version: item.assetSetVersion })}</span>
                                        <span>{t('resourceReview.distribution.readyTargets', {
                                            ready: detail?.targets.filter(target => target.state === 'READY').length ?? item.readyTargets,
                                            total: detail?.targets.length ?? item.totalTargets,
                                        })}</span>
                                    </span>
                                </button>
                            </li>;
                        })}</ul>}
                </section>
                <form className="resource-distribution-search" onSubmit={event => { event.preventDefault(); void lookup(planId.trim()); }}>
                    <label className="op-field">
                        <span>{t('resourceReview.distribution.planId')}</span>
                        <input className="tv-field op-input" value={planId} required disabled={loading || updating} autoComplete="off" spellCheck={false}
                            onChange={event => { pending.current?.abort(); setPlanId(event.target.value); setError(null); setPlan(null); }} />
                    </label>
                    <Button type="submit" className="op-action" disabled={loading || updating || !planId.trim()}>
                        {(loading || updating) && <IndeterminateSpinner size="sm" label={t('resourceReview.loading')} />}
                        {t(plan ? 'resourceReview.actions.refresh' : 'resourceReview.actions.search')}
                    </Button>
                </form>
                {error && <p role="alert" className="resource-distribution-error">{error}</p>}
                <div aria-live="polite" aria-busy={loading} className="resource-candidate-form">
                    {plan && <>
                        <div className="op-actions">
                            <span className="op-badge op-badge--info">{label(plan.state)}</span>
                            <span>{t('resourceReview.distribution.version', { version: plan.assetSetVersion })}</span>
                        </div>
                        {plan.targets.length === 0 && <p>{t('resourceReview.distribution.noTargets')}</p>}
                        {plan.targets.map(target => {
                            const provider = t(`resourceReview.distribution.${target.provider}`);
                            const health = target.shareHealth;
                            const repair = target.state === 'BROKEN' && health?.state !== 'CHECK_FAILED';
                            return (
                                <section key={target.targetId} className="resource-candidate-context">
                                    <div className="resource-candidate-heading">
                                        <h3>{provider}</h3>
                                        <span className="op-badge">{label(target.state)} · {target.progress}%</span>
                                    </div>
                                    <progress className="resource-distribution-progress" aria-label={provider} value={target.progress} max={100} />
                                    <dl>
                                        <div><dt>{t('resourceReview.distribution.health')}</dt><dd>{label(health?.state ?? 'UNCHECKED')}</dd></div>
                                        {health?.lastCheckedAt && <div><dt>{t('resourceReview.distribution.checked')}</dt><dd>{dateOf(health.lastCheckedAt, t('resourceReview.timeUnknown'))}</dd></div>}
                                        {target.lastErrorCode && <div><dt>{t('resourceReview.distribution.error')}</dt><dd><code className="resource-distribution-error">{target.lastErrorCode}</code></dd></div>}
                                    </dl>
                                    {plan.workerEnabled && target.managed && (target.state === 'READY' || repair) && <div className="rp-footer mt-3">
                                        <Button size="sm" variant="outline" disabled={updating || loading}
                                            onClick={() => void updateShare(target.targetId, repair ? 'repair' : 'check')}>
                                            {t(repair ? 'resourceReview.processing.repair' : 'resourceReview.processing.check')}
                                        </Button>
                                    </div>}
                                </section>
                            );
                        })}
                    </>}
                </div>
            </div>
        </Dialog>
    );
}
