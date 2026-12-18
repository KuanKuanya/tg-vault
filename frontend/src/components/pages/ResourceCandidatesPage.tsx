import './operations.css';
import './ResourceCandidatesPage.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, ChevronLeft, ChevronRight, Cloud, Eye, FileText, Info, ListChecks, Package, RefreshCw, UploadCloud, X, XCircle } from '../ui/icons';
import { CloudSaveDialog } from './CloudSaveDialog';
import { Button } from '../ui/Button';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { API_BASE } from '../../services/config';
import { ApiActionError } from '../../services/apiActionError';
import resourceApi, { type PublishEvent, type ResourceCandidate, type ResourceCandidateStatus, type ResourceSource } from '../../services/resourceApi';
import { CandidateEditor, CandidateRejectDialog } from './ResourceCandidateDialogs';
import { CandidateSourceCounts } from './CandidateSources';
import { AiAssistPanel } from './AiAssistPanel';
import { AiSettingsPanel } from './AiSettingsPanel';
import { BrandAssetsPanel } from './BrandAssetsPanel';
import { DistributionDialog } from './ResourceDistributionDialog';
import { ResourceProcessingDialog } from './ResourceProcessingDialog';
import { confidenceOf, dateOf, previewOf } from './resourceCandidateFormat';
import { retryable, usePublishOutbox } from './usePublishOutbox';

const pageSize = 20;
const statusValues: ResourceCandidateStatus[] = ['draft', 'reviewing', 'approved', 'rejected', 'duplicate', 'published', 'publish_failed'];
type StatusFilter = 'all' | ResourceCandidateStatus;
type ReviewDialog = { mode: 'edit' | 'reject' | 'process'; candidate: ResourceCandidate };

function statusTone(status: ResourceCandidateStatus | PublishEvent['state']) {
    if (['approved', 'published', 'succeeded'].includes(status)) return 'op-badge--success';
    if (['rejected', 'publish_failed', 'failed', 'dead'].includes(status)) return 'op-badge--danger';
    if (['reviewing', 'processing', 'pending'].includes(status)) return 'op-badge--info';
    if (status === 'duplicate') return 'op-badge--warning';
    return '';
}

function CandidateCover({ candidate }: { candidate: ResourceCandidate }) {
    const { t } = useTranslation();
    const [failed, setFailed] = useState(false);
    const media = candidate.normalizedData?.media;
    const mediaCover = media && typeof media === 'object' && 'coverUrl' in media ? media.coverUrl : null;
    const value = candidate.coverUrl || (typeof mediaCover === 'string' ? mediaCover : null);
    const url = value?.trim() && !/^(?:https?:)?\/\//i.test(value) ? `${API_BASE}/${value.replace(/^\//, '')}` : value;
    return (
        <div className="resource-candidate-cover">
            {url && !failed ? <img src={url} alt={candidate.title || t('resourceReview.untitled')}
                loading="lazy" decoding="async" onError={() => setFailed(true)} />
                : <Package className="h-8 w-8" aria-hidden="true" />}
        </div>
    );
}

function PublishStatus({ event }: { event: PublishEvent }) {
    const { t } = useTranslation();
    return (
        <div className="resource-candidate-meta" role="status">
            <span className={`op-badge ${statusTone(event.state)}`}>{t(`resourceReview.outbox.state.${event.state}`)}</span>
            <span>{t('resourceReview.distribution.version', { version: event.asset_set_version })}</span>
            <span>{t('resourceReview.outbox.attempts', { attempts: event.attempts })}</span>
            <time dateTime={event.updated_at}>{dateOf(event.updated_at, t('resourceReview.timeUnknown'))}</time>
            {event.last_error_code && <code className="resource-distribution-error">{event.last_error_code}</code>}
        </div>
    );
}

export function ResourceCandidatesPage() {
    const { t } = useTranslation();
    const [items, setItems] = useState<ResourceCandidate[]>([]);
    const [sources, setSources] = useState<ResourceSource[]>([]);
    const [status, setStatus] = useState<StatusFilter>('all');
    const [sourceId, setSourceId] = useState('');
    const [search, setSearch] = useState('');
    const [query, setQuery] = useState('');
    const [offset, setOffset] = useState(0);
    const results = useRef<HTMLDivElement>(null);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [revision, setRevision] = useState(0);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [dialog, setDialog] = useState<ReviewDialog | null>(null);
    const [distributionPlan, setDistributionPlan] = useState<string | null>(null);
    const [saveItems, setSaveItems] = useState<ResourceCandidate[] | null>(null);
    const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
    const queue = usePublishOutbox(items);
    const busy = saving || queue.submitting;
    const refresh = () => setRevision(current => current + 1);
    const selectedCandidate = useMemo(
        () => items.find(item => item.id === selectedCandidateId) ?? items[0] ?? null,
        [items, selectedCandidateId],
    );
    const statusLabel = (value: ResourceCandidateStatus) => t(`resourceReview.status.${value === 'publish_failed' ? 'publishFailed' : value}`);
    const sourceMap = new Map(sources.map(source => [source.id, source.name]));
    const sourceName = (item: ResourceCandidate) => sourceMap.get(item.sourceId || '') || item.sourceName || t('resourceReview.uncategorized');
    const failures = items.filter(item => item.status === 'publish_failed' || retryable(queue.events.get(item.id)));

    useEffect(() => {
        if (search.trim() === query) return;
        const timer = window.setTimeout(() => {
            setQuery(search.trim());
            setOffset(0);
        }, 300);
        return () => window.clearTimeout(timer);
    }, [search, query]);

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        setLoading(true);
        setError(null);
        void Promise.all([
            resourceApi.listCandidates({ status, sourceId, search: query, offset, limit: pageSize }, signal),
            resourceApi.listSources(signal),
        ]).then(([page, sourceItems]) => {
            if (signal.aborted) return;
            if (offset && offset >= page.total) {
                setOffset(Math.max(0, Math.ceil(page.total / pageSize) - 1) * pageSize);
                return;
            }
            setItems(page.items);
            setTotal(page.total);
            setSources(sourceItems);
        }).catch(cause => {
            if (!signal.aborted) setError(cause instanceof Error ? cause.message : t('resourceReview.errors.load'));
        }).finally(() => {
            if (!signal.aborted) setLoading(false);
        });
        return () => controller.abort();
    }, [query, sourceId, status, offset, revision, t]);

    const resetFilters = () => {
        setOffset(0);
        setStatus('all');
        setSourceId('');
        setSearch('');
        setQuery('');
    };

    const changePage = (next: number) => {
        setOffset(next);
        results.current?.focus({ preventScroll: true });
        results.current?.scrollIntoView({ block: 'start' });
    };

    const changeDialog = (next: ReviewDialog | null) => {
        setActionError(null);
        setDialog(next);
    };
    const review = async (action: 'save' | 'approve' | 'reject', request: () => Promise<ResourceCandidate>) => {
        setSaving(true);
        setActionError(null);
        setNotice(null);
        try {
            const updated = await request();
            setItems(current => current.map(item => item.id === updated.id ? updated : item));
            const message = { save: 'saved', approve: 'approved', reject: 'rejected' }[action];
            setNotice(t(`resourceReview.notices.${message}`));
            setDialog(null);
            if (status !== 'all' && updated.status !== status) refresh();
        } catch (cause) {
            setActionError(cause instanceof ApiActionError && cause.status === 409
                ? t('resourceReview.reviewConflict')
                : cause instanceof Error ? cause.message : t(`resourceReview.errors.${action}`));
        } finally {
            setSaving(false);
        }
    };

    return (
        <main className="tv-operations resource-candidates-page" aria-labelledby="resource-candidates-title">
            <header className="tv-page-header op-page-heading">
                <h1 id="resource-candidates-title">{t('sidebar.resourceCandidates')}</h1>
                <div className="op-actions">
                    <Button className="op-action" disabled={loading || busy} onClick={() => setSaveItems(items)}>
                        <Cloud className="h-4 w-4" />{t('resourceAutomation.cloudSave.title')}
                    </Button>
                    <Button variant="outline" className="op-action" onClick={() => setDistributionPlan('')}>
                        <ListChecks className="h-4 w-4" />{t('resourceReview.distribution.title')}
                    </Button>
                    <Button variant="outline" size="icon" onClick={refresh} disabled={loading || busy}
                        aria-label={t('resourceReview.actions.refresh')} title={t('resourceReview.actions.refresh')}>
                        <RefreshCw className={loading ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
                    </Button>
                </div>
            </header>
            {saveItems && <CloudSaveDialog candidates={saveItems} sources={sources} sourceId={sourceId} onClose={() => setSaveItems(null)} />}
            {distributionPlan !== null && <DistributionDialog initialPlanId={distributionPlan} onClose={() => { setDistributionPlan(null); refresh(); }} />}
            {dialog?.mode === 'process' && <ResourceProcessingDialog candidate={dialog.candidate}
                onClose={() => { changeDialog(null); refresh(); }} onPlanCreated={planId => { changeDialog(null); setDistributionPlan(planId); }} />}
            {dialog?.mode === 'edit' && <CandidateEditor candidate={dialog.candidate} source={sourceName(dialog.candidate)}
                busy={saving} error={actionError} onClose={() => changeDialog(null)}
                onSave={input => void review('save', () => resourceApi.updateCandidate(dialog.candidate.id, input))} />}
            {dialog?.mode === 'reject' && <CandidateRejectDialog candidate={dialog.candidate}
                busy={saving} error={actionError} onClose={() => changeDialog(null)}
                onReject={reason => void review('reject', () => resourceApi.reviewCandidate(dialog.candidate, 'reject', reason))} />}

            <section className="tv-panel resource-candidate-filterbar" aria-label={t('resourceReview.filters.label')}>
                <label className="op-field resource-candidate-search">
                    <span>{t('resourceReview.filters.search')}</span>
                    <input className="tv-field op-input" type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder={t('resourceReview.filters.searchPlaceholder')} />
                </label>
                <label className="op-field">
                    <span>{t('resourceReview.filters.status')}</span>
                    <select className="tv-field op-input" value={status} onChange={event => { setOffset(0); setStatus(event.target.value as StatusFilter); }}>
                        <option value="all">{t('resourceReview.filters.all')}</option>
                        {statusValues.map(value => <option key={value} value={value}>{statusLabel(value)}</option>)}
                    </select>
                </label>
                <label className="op-field">
                    <span>{t('resourceReview.filters.source')}</span>
                    <select className="tv-field op-input" value={sourceId} onChange={event => { setOffset(0); setSourceId(event.target.value); }}>
                        <option value="">{t('resourceReview.filters.allSources')}</option>
                        {sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}
                    </select>
                </label>
                <Button variant="outline" className="op-action resource-candidate-reset" onClick={resetFilters}
                    disabled={status === 'all' && !sourceId && !search}>{t('resourceReview.actions.reset')}</Button>
            </section>

            {notice && <div className="op-notice op-notice--success" role="status">
                <span>{notice}</span>
                <Button variant="ghost" size="icon" onClick={() => setNotice(null)} aria-label={t('resourceReview.actions.closeNotice')}><X className="h-4 w-4" /></Button>
            </div>}
            {!dialog && actionError && <p role="alert" className="op-notice op-notice--danger">{actionError}</p>}
            {items.length > 0 && queue.loadFailed && <p role="alert" className="op-notice op-notice--danger">{t('resourceReview.outbox.loadFailed')}</p>}
            <section className="tv-panel resource-candidate-results" aria-label={t('resourceReview.listLabel')} aria-busy={loading}>
            <div className="op-section-heading resource-candidate-results-heading" tabIndex={-1} ref={results}>
                <h2>{t('resourceReview.results.title')}{!error && !loading && <span className="op-badge">{t('resourceReview.results.count', { count: total })}</span>}</h2>
                {!loading && !error && items.length > 0 && <div className="resource-candidate-stats">
                    <span>{t('resourceReview.stats.page')}</span>
                    {(['draft', 'approved'] as const).map(value => <span key={value}>{statusLabel(value)} <strong>{items.filter(item => item.status === value).length}</strong></span>)}
                    <span className={failures.length ? 'op-tone-danger' : ''}>{statusLabel('publish_failed')} <strong>{failures.length}</strong></span>
                </div>}
            </div>
            {items.length > 0 && !error && queue.workerEnabled === false && !queue.loadFailed &&
                <p role="status" className="resource-queue-hint"><Info className="h-4 w-4 shrink-0" />{t('resourceReview.outbox.disabled')}</p>}
            {loading ? <section className="op-empty">
                <IndeterminateSpinner label={t('resourceReview.loading')} size="md" />
            </section> : error ? <section className="op-empty" role="alert">
                <p>{error}</p><Button variant="outline" size="sm" onClick={refresh}>{t('resourceReview.actions.retry')}</Button>
            </section> : items.length === 0 ? <section className="op-empty">
                <FileText className="h-8 w-8" /><p>{t('resourceReview.empty')}</p>
                <Button variant="outline" size="sm" onClick={resetFilters}>{t('resourceReview.actions.reset')}</Button>
            </section> : <>
                {items.map(candidate => {
                    const event = queue.events.get(candidate.id);
                    const retry = retryable(event) && event?.id !== queue.staleId;
                    const publishReady = candidate.hasManualShares || candidate.hasReadyDistribution;
                    const feedback = queue.feedback?.id === candidate.id ? queue.feedback : null;
                    const raw = candidate.rawContent?.body || candidate.rawContent?.title;
                    return <article className="resource-candidate-card" key={candidate.id}>
                        <CandidateCover candidate={candidate} />
                        <div className="resource-candidate-content">
                            <div className="resource-candidate-heading">
                                <h3>{candidate.title || t('resourceReview.untitled')}</h3>
                                <span className={`op-badge ${statusTone(candidate.status)}`}>{statusLabel(candidate.status)}</span>
                            </div>
                            {(candidate.description || candidate.summary) && <p className="resource-candidate-description">{previewOf(candidate.description || candidate.summary, '')}</p>}
                            <div className="resource-candidate-meta">
                                <span>{sourceName(candidate)}</span>
                                <CandidateSourceCounts candidate={candidate} />
                                {candidate.assetKind && <span className="op-badge">{t(`resourceReview.processing.${candidate.assetKind}`)}</span>}
                                {candidate.hasManualShares && <span className="op-badge op-badge--success">{t('resourceReview.collected.manual')}</span>}
                                {candidate.hasReadyDistribution && <span className="op-badge op-badge--success">{t('resourceReview.collected.distributed')}</span>}
                                <span>{candidate.resourceType && candidate.resourceType !== 'generic' ? candidate.resourceType : t('resourceReview.genericType')}</span>
                                {candidate.category && <span>{candidate.category}</span>}
                                {candidate.confidence != null && <span>{t('resourceReview.meta.confidence')} {confidenceOf(candidate.confidence, t('resourceReview.unknown'))}</span>}
                                <span>{dateOf(candidate.updatedAt || candidate.createdAt, t('resourceReview.timeUnknown'))}</span>
                            </div>
                            {!!candidate.tags?.length && <div className="resource-candidate-tags">
                                {candidate.tags.slice(0, 5).map(tag => <span className="op-badge" key={tag}>{tag}</span>)}
                            </div>}
                            {raw && <details className="resource-candidate-raw">
                                <summary>{t('resourceReview.meta.rawContent')}</summary>
                                <p>{previewOf(raw, '')}</p>
                            </details>}
                            {event && <PublishStatus event={event} />}
                            {candidate.status === 'approved' && !publishReady && <p className="op-help">{t('resourceReview.collected.notReady')}</p>}
                            {feedback?.error && <p role="alert" className="resource-distribution-error">{feedback.text}</p>}
                            {feedback && !feedback.error && event?.state === 'pending' && <p role="status">{feedback.text}</p>}
                        </div>
                        <div className="op-actions resource-candidate-actions">
                            {!['rejected', 'duplicate'].includes(candidate.status) && <Button variant="outline" size="sm" className="op-action" disabled={busy} onClick={() => setSaveItems([candidate])}>
                                <Cloud className="h-4 w-4" />{t('resourceAutomation.cloudSave.single')}
                            </Button>}
                            <Button variant="ghost" size="sm" className="op-action" disabled={busy} onClick={() => changeDialog({ mode: 'edit', candidate })}>
                                <Eye className="h-4 w-4" />{t('resourceReview.actions.viewDetails')}
                            </Button>
                            {['draft', 'reviewing'].includes(candidate.status) && <>
                                <Button size="sm" className="op-action" disabled={busy}
                                    onClick={() => void review('approve', () => resourceApi.reviewCandidate(candidate, 'approve'))}>
                                    <CheckCircle2 className="h-4 w-4" />{t('resourceReview.actions.approve')}
                                </Button>
                                <Button variant="destructive-outline" size="sm" className="op-action" disabled={busy}
                                    onClick={() => changeDialog({ mode: 'reject', candidate })}>
                                    <XCircle className="h-4 w-4" />{t('resourceReview.actions.reject')}
                                </Button>
                            </>}
                            {candidate.status === 'approved' && <Button variant={retry ? 'outline' : 'default'} size="sm" className="op-action" disabled={busy}
                                onClick={() => changeDialog({ mode: 'process', candidate })}>
                                <Package className="h-4 w-4" />{t('resourceReview.processing.title')}
                            </Button>}
                            {candidate.status === 'approved' && <Button variant={retry ? 'default' : 'outline'} size="sm" className="op-action"
                                disabled={!publishReady || busy || event?.state === 'processing' || event?.state === 'pending'} onClick={() => void queue.publish(candidate)}>
                                <UploadCloud className="h-4 w-4" />
                                {t(retry ? 'resourceReview.actions.retryPublish' : 'resourceReview.actions.publish')}
                            </Button>}
                        </div>
                    </article>;
                })}
                {total > pageSize && <nav className="op-pagination" aria-label={t('resourceReview.listLabel')}>
                    <span>{t('tasks.pagination.range', { start: offset + 1, end: offset + items.length, total })}</span>
                    <div className="op-actions">
                        <Button size="icon" variant="outline" aria-label={t('tasks.pagination.previous')} disabled={busy || offset === 0} onClick={() => changePage(offset - pageSize)}><ChevronLeft /></Button>
                        <Button size="icon" variant="outline" aria-label={t('tasks.pagination.next')} disabled={busy || offset + pageSize >= total} onClick={() => changePage(offset + pageSize)}><ChevronRight /></Button>
                    </div>
                </nav>}
            </>}
            </section>

            <AiAssistPanel candidates={items} candidate={selectedCandidate} onSelectCandidate={setSelectedCandidateId} />
            <AiSettingsPanel />
            <BrandAssetsPanel />
        </main>
    );
}

export default ResourceCandidatesPage;
