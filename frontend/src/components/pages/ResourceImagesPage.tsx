import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiActionError } from '../../services/apiActionError';
import { aiApi } from '../../services/resourceAiApi';
import {
    resourceImagesApi,
    type GalleryManifest,
    type ImageAnalysis,
    type ImageBlob,
    type ImageDuplicateCluster,
    type ImagePreview,
    type ImageReviewState,
    type ImageUsage,
} from '../../services/resourceImagesApi';
import { Button } from '../ui/Button';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { CheckCircle, Eye, EyeOff, Image as ImageIcon, ListChecks, Package, Play, RefreshCw, ShieldAlert, Star } from '../ui/icons';
import { dateOf } from './resourceCandidateFormat';
import './ResourceImagesPage.css';

type ActionError = { message: string; code: string | null; detail: string | null };

type BatchResult = { considered: number; enqueued: number; skipped: number };

type UsageDetail = {
    usage: ImageUsage;
    blob: ImageBlob;
    analyses: ImageAnalysis[];
    previews: ImagePreview[];
};

const REVIEW_STATES: readonly ImageReviewState[] = ['approved', 'rejected', 'quarantined'];

/**
 * 授权范围转成可读文本。
 *
 * 后端 `authorization_scope` 是 jsonb，可能返回对象；
 * 直接把对象交给 React 渲染会抛「Objects are not valid as a React child」导致整页白屏，
 * 所以这里一律先转成字符串。
 */
function scopeText(scope: ImageUsage['authorizationScope']): string | null {
    if (scope === null || scope === undefined) return null;
    if (typeof scope === 'string') return scope.trim() ? scope : null;
    const entries = Object.entries(scope);
    if (!entries.length) return null;
    return entries
        .map(([key, value]) => `${key}=${value === null || value === undefined ? '' : (typeof value === 'object' ? JSON.stringify(value) : String(value))}`)
        .join(' · ');
}

export function ResourceImagesPage() {
    const { t, i18n } = useTranslation();
    const copy = useCallback((key: string, options?: Record<string, unknown>) => t(`resourceImages.${key}`, options), [t]);
    /** 已知错误码映射到本地文案；没有对应文案时返回 null，由调用方回退到后端原文。 */
    const errorCopy = useCallback((code: string | null | undefined): string | null => {
        if (!code) return null;
        const key = `resourceImages.errors.${code}`;
        return i18n.exists(key) ? t(key) : null;
    }, [i18n, t]);

    const [usages, setUsages] = useState<ImageUsage[]>([]);
    const [usageTotal, setUsageTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [listError, setListError] = useState<string | null>(null);
    const [actionError, setActionError] = useState<ActionError | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [refreshKey, setRefreshKey] = useState(0);

    const [filterSource, setFilterSource] = useState('');
    const [filterReviewState, setFilterReviewState] = useState('');
    const [filterImageRole, setFilterImageRole] = useState('');
    const [filterEdition, setFilterEdition] = useState('');
    const [filterCandidate, setFilterCandidate] = useState('');

    const [reviewReason, setReviewReason] = useState('');
    const [selectedUsageId, setSelectedUsageId] = useState<string | null>(null);
    const [detail, setDetail] = useState<UsageDetail | null>(null);
    const [blobUsages, setBlobUsages] = useState<ImageUsage[] | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [detailError, setDetailError] = useState<string | null>(null);

    const [coverEdition, setCoverEdition] = useState('');
    const [coverUrl, setCoverUrl] = useState<string | null>(null);
    const [previewVariant, setPreviewVariant] = useState('thumbnail');
    const [previewMaxEdge, setPreviewMaxEdge] = useState('1024');
    const [revokeReason, setRevokeReason] = useState('');

    const [batchReviewState, setBatchReviewState] = useState<ImageReviewState>('approved');
    const [batchReason, setBatchReason] = useState('');
    const [batchDryRun, setBatchDryRun] = useState(true);
    const [batchResult, setBatchResult] = useState<BatchResult | null>(null);

    const [galleryEdition, setGalleryEdition] = useState('');
    const [galleryGroupKey, setGalleryGroupKey] = useState('default');
    const [galleryUsageIds, setGalleryUsageIds] = useState<string[]>([]);
    const [galleryManifest, setGalleryManifest] = useState<GalleryManifest | null>(null);
    const [galleryAssetSetId, setGalleryAssetSetId] = useState('');

    const [duplicateImageId, setDuplicateImageId] = useState('');
    const [duplicates, setDuplicates] = useState<ImageDuplicateCluster[]>([]);
    const [duplicatesLoaded, setDuplicatesLoaded] = useState(false);

    const loadUsages = useCallback(async (signal?: AbortSignal) => {
        setLoading(true);
        setListError(null);
        try {
            const result = await resourceImagesApi.listUsages({
                sourceId: filterSource.trim() || undefined,
                candidateId: filterCandidate.trim() || undefined,
                editionId: filterEdition.trim() || undefined,
                reviewState: filterReviewState.trim() || undefined,
                imageRole: filterImageRole.trim() || undefined,
                limit: 100,
            }, signal);
            if (signal?.aborted) return;
            setUsages(result.items);
            setUsageTotal(result.total);
        } catch (cause) {
            if (signal?.aborted) return;
            setUsages([]);
            setUsageTotal(0);
            setListError(describe(cause, copy('loadError'), errorCopy).message);
        } finally {
            if (!signal?.aborted) setLoading(false);
        }
    }, [copy, errorCopy, filterCandidate, filterEdition, filterImageRole, filterReviewState, filterSource]);

    useEffect(() => {
        const controller = new AbortController();
        void loadUsages(controller.signal);
        return () => controller.abort();
    }, [loadUsages, refreshKey]);

    /** 同一物理内容在当前列表范围内的使用数；详情面板会读取后端给出的完整使用关系。 */
    const blobUsageCounts = useMemo(() => {
        const counts = new Map<string, number>();
        for (const usage of usages) {
            if (!usage.blobId) continue;
            counts.set(usage.blobId, (counts.get(usage.blobId) ?? 0) + 1);
        }
        return counts;
    }, [usages]);

    const openDetail = useCallback(async (usage: ImageUsage) => {
        setSelectedUsageId(usage.id);
        setDetail(null);
        setBlobUsages(null);
        setDetailError(null);
        setDetailLoading(true);
        try {
            const result = await resourceImagesApi.getUsage(usage.id);
            setDetail(result);
            if (result.blob?.id) {
                try {
                    const blob = await resourceImagesApi.getBlob(result.blob.id);
                    setBlobUsages(blob.usages ?? []);
                } catch {
                    setBlobUsages(null);
                }
            }
        } catch (cause) {
            setDetailError(describe(cause, copy('loadError'), errorCopy).message);
        } finally {
            setDetailLoading(false);
        }
    }, [copy, errorCopy]);

    const reviewUsage = useCallback(async (usage: ImageUsage, reviewState: ImageReviewState) => {
        setActionError(null);
        setNotice(null);
        const reason = reviewReason.trim();
        if (!reason) {
            setActionError({ message: copy('reviewReasonRequired'), code: null, detail: null });
            return;
        }
        setBusy(true);
        try {
            const result = await resourceImagesApi.reviewUsage(usage.id, { reviewState, reason });
            setUsages(current => current.map(item => (item.id === result.usage.id ? result.usage : item)));
            setDetail(current => (current && current.usage.id === result.usage.id ? { ...current, usage: result.usage } : current));
            setNotice(copy('reviewed', { state: reviewLabel(reviewState, copy) }));
            setRefreshKey(value => value + 1);
        } catch (cause) {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        } finally {
            setBusy(false);
        }
    }, [copy, errorCopy, reviewReason]);

    const setCover = useCallback(async (usage: ImageUsage) => {
        setActionError(null);
        setNotice(null);
        const editionId = coverEdition.trim();
        if (!editionId) {
            setActionError({ message: copy('coverEditionRequired'), code: null, detail: null });
            return;
        }
        setBusy(true);
        try {
            const result = await resourceImagesApi.setCover(usage.id, { editionId });
            setUsages(current => current.map(item => (item.id === result.usage.id ? result.usage : item)));
            setCoverUrl(result.coverUrl);
            setNotice(copy('coverDone'));
        } catch (cause) {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        } finally {
            setBusy(false);
        }
    }, [copy, coverEdition, errorCopy]);

    const issuePreview = useCallback(async (usage: ImageUsage) => {
        setActionError(null);
        setNotice(null);
        const maxEdge = Number.parseInt(previewMaxEdge, 10);
        if (!Number.isFinite(maxEdge) || maxEdge <= 0) {
            setActionError({ message: copy('issuePreviewMaxEdgeInvalid'), code: null, detail: null });
            return;
        }
        setBusy(true);
        try {
            const result = await resourceImagesApi.issuePreview(usage.id, { variant: previewVariant.trim() || 'thumbnail', maxEdge });
            setDetail(current => (current && current.usage.id === usage.id ? { ...current, previews: [...current.previews, result.preview] } : current));
            setNotice(copy('previewIssuedDone'));
        } catch (cause) {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        } finally {
            setBusy(false);
        }
    }, [copy, errorCopy, previewMaxEdge, previewVariant]);

    const revokePreview = useCallback(async (preview: ImagePreview) => {
        setActionError(null);
        setNotice(null);
        const reason = revokeReason.trim();
        if (!reason) {
            setActionError({ message: copy('revokePreviewReasonRequired'), code: null, detail: null });
            return;
        }
        setBusy(true);
        try {
            const result = await resourceImagesApi.revokePreview(preview.id, { reason });
            setDetail(current => (current
                ? { ...current, previews: current.previews.map(item => (item.id === result.preview.id ? result.preview : item)) }
                : current));
            setNotice(copy('previewRevokedDone'));
        } catch (cause) {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        } finally {
            setBusy(false);
        }
    }, [copy, errorCopy, revokeReason]);

    /**
     * P1-03：发起图片视觉分析。
     *
     * 页面只负责发起（入队 AI 任务）；真实模型调用、结果回写与采纳都在服务端完成。
     * 服务端拒绝时原样透传后端文案，不在前端臆造结论。
     */
    const startAnalysis = useCallback(async (usage: ImageUsage) => {
        setActionError(null);
        setNotice(null);
        setBusy(true);
        try {
            await aiApi.enqueueTask({ targetType: 'image_usage', targetId: usage.id, task: 'image_analyze' });
            setNotice(copy('analysisEnqueued'));
            setRefreshKey(value => value + 1);
        } catch (cause) {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        } finally {
            setBusy(false);
        }
    }, [copy, errorCopy]);

    const adoptAnalysis = useCallback(async (analysis: ImageAnalysis, usageId: string) => {        setActionError(null);
        setNotice(null);
        setBusy(true);
        try {
            const result = await resourceImagesApi.adoptAnalysis(analysis.id, { usageId });
            setUsages(current => current.map(item => (item.id === result.usage.id ? result.usage : item)));
            setDetail(current => (current && current.usage.id === result.usage.id ? { ...current, usage: result.usage } : current));
            setNotice(copy('adopted'));
        } catch (cause) {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        } finally {
            setBusy(false);
        }
    }, [copy, errorCopy]);

    /** 批量审核：默认预演，预演只统计条数，不会修改任何使用关系。 */
    const runBatchReview = useCallback(async () => {
        setActionError(null);
        setNotice(null);
        setBatchResult(null);
        const reason = batchReason.trim();
        if (!reason) {
            setActionError({ message: copy('batchNeedReason'), code: null, detail: null });
            return;
        }
        if (!usages.length) {
            setActionError({ message: copy('batchNothing'), code: null, detail: null });
            return;
        }
        setBusy(true);
        try {
            if (batchDryRun) {
                setBatchResult({ considered: usages.length, enqueued: 0, skipped: usages.length });
                setNotice(copy('batchDryRunDone', { considered: usages.length }));
                return;
            }
            let enqueued = 0;
            let skipped = 0;
            let firstFailure: ActionError | null = null;
            for (const usage of usages) {
                try {
                    const result = await resourceImagesApi.reviewUsage(usage.id, { reviewState: batchReviewState, reason });
                    enqueued += 1;
                    setUsages(current => current.map(item => (item.id === result.usage.id ? result.usage : item)));
                } catch (cause) {
                    skipped += 1;
                    if (!firstFailure) firstFailure = describe(cause, copy('actionFailed'), errorCopy);
                }
            }
            setBatchResult({ considered: usages.length, enqueued, skipped });
            if (firstFailure) setActionError(firstFailure);
            else setNotice(copy('batchDone', { considered: usages.length, enqueued, skipped }));
            setRefreshKey(value => value + 1);
        } finally {
            setBusy(false);
        }
    }, [batchDryRun, batchReason, batchReviewState, copy, errorCopy, usages]);

    const createGallery = useCallback(async () => {
        setActionError(null);
        setNotice(null);
        setGalleryManifest(null);
        const editionId = galleryEdition.trim();
        if (!editionId) {
            setActionError({ message: copy('galleryEditionRequired'), code: null, detail: null });
            return;
        }
        if (!galleryUsageIds.length) {
            setActionError({ message: copy('galleryUsagesRequired'), code: null, detail: null });
            return;
        }
        setBusy(true);
        try {
            const result = await resourceImagesApi.createGallery({
                editionId,
                groupKey: galleryGroupKey.trim() || 'default',
                usageIds: galleryUsageIds,
            });
            setGalleryAssetSetId(result.assetSetId);
            setGalleryManifest(result.manifest);
            setNotice(copy('galleryCreated', { id: result.assetSetId }));
        } catch (cause) {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        } finally {
            setBusy(false);
        }
    }, [copy, errorCopy, galleryEdition, galleryGroupKey, galleryUsageIds]);

    const loadDuplicates = useCallback(async () => {
        setActionError(null);
        setDuplicates([]);
        setDuplicatesLoaded(false);
        const imageId = duplicateImageId.trim();
        if (!imageId) {
            setActionError({ message: copy('duplicatesImageRequired'), code: null, detail: null });
            return;
        }
        setBusy(true);
        try {
            const result = await resourceImagesApi.listDuplicates({ imageId, clusterKind: 'IMAGE' });
            setDuplicates(result.items);
            setDuplicatesLoaded(true);
        } catch (cause) {
            setActionError(describe(cause, copy('actionFailed'), errorCopy));
        } finally {
            setBusy(false);
        }
    }, [copy, duplicateImageId, errorCopy]);

    const renderActionError = () => actionError && (
        <div className="op-notice op-notice--danger" role="alert">
            <span>{actionError.message}</span>
            {actionError.code && <span className="op-badge op-badge--danger">{actionError.code}</span>}
        </div>
    );

    const approvedUsages = useMemo(() => usages.filter(usage => usage.reviewState === 'approved'), [usages]);

    return <section className="resource-images-page tv-operations" aria-labelledby="resource-images-title">
        <header className="op-page-heading">
            <div>
                <span className="op-eyebrow"><ImageIcon size={15} /> {copy('eyebrow')}</span>
                <h1 id="resource-images-title">{copy('title')}</h1>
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
        {actionError?.detail && <p className="op-help resource-images-error-detail">{actionError.detail}</p>}
        {listError && <p role="alert" className="op-notice op-notice--danger">{listError}</p>}

        <section className="tv-panel op-panel" aria-labelledby="resource-images-filter-title">
            <div className="op-section-heading">
                <div>
                    <h2 id="resource-images-filter-title"><ListChecks className="h-4 w-4" />{copy('filterTitle')}</h2>
                    <p>{copy('filterHint')}</p>
                </div>
            </div>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{copy('filterSource')}
                    <input className="op-input" value={filterSource} onChange={event => setFilterSource(event.target.value)} />
                </label>
                <label className="op-field">{copy('filterReviewState')}
                    <select className="op-input" value={filterReviewState} onChange={event => setFilterReviewState(event.target.value)}>
                        <option value="">{copy('unknown')}</option>
                        <option value="approved">{copy('reviewApproved')}</option>
                        <option value="rejected">{copy('reviewRejected')}</option>
                        <option value="quarantined">{copy('reviewQuarantined')}</option>
                        <option value="pending">{copy('reviewPending')}</option>
                    </select>
                </label>
                <label className="op-field">{copy('filterImageRole')}
                    <input className="op-input" value={filterImageRole} onChange={event => setFilterImageRole(event.target.value)} />
                </label>
                <label className="op-field">{copy('filterEdition')}
                    <input className="op-input" value={filterEdition} onChange={event => setFilterEdition(event.target.value)} />
                </label>
                <label className="op-field">{copy('filterCandidate')}
                    <input className="op-input" value={filterCandidate} onChange={event => setFilterCandidate(event.target.value)} />
                </label>
            </div>
            <div className="op-actions">
                <Button variant="outline" disabled={loading} onClick={() => setRefreshKey(value => value + 1)}>{copy('filterApply')}</Button>
                <Button variant="ghost" disabled={loading} onClick={() => {
                    setFilterSource(''); setFilterReviewState(''); setFilterImageRole(''); setFilterEdition(''); setFilterCandidate('');
                }}>{copy('filterReset')}</Button>
            </div>
        </section>

        <section className="tv-panel op-panel" aria-labelledby="resource-images-usage-title">
            <div className="op-section-heading">
                <div>
                    <h2 id="resource-images-usage-title"><ImageIcon className="h-4 w-4" />{copy('usageTitle')}</h2>
                    <p>{copy('usageHint')}</p>
                </div>
            </div>
            <p className="op-help">{copy('usageTotal', { count: usageTotal })}</p>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{copy('reviewReason')}
                    <input className="op-input" value={reviewReason} onChange={event => setReviewReason(event.target.value)} />
                </label>
            </div>
            <p className="op-help">{copy('reviewReasonHint')}</p>
            <p className="op-help">{copy('physicalCountHint')}</p>
            {loading ? <div className="op-empty op-empty--compact">
                <IndeterminateSpinner label={copy('loading')} size="md" />
            </div> : usages.length === 0 ? <div className="op-empty op-empty--compact">
                <ImageIcon className="h-7 w-7" /><p>{copy('empty')}</p>
            </div> : <div className="op-table-scroll">
                <table className="op-table">
                    <thead><tr>
                        <th scope="col">{copy('columnUsage')}</th>
                        <th scope="col">{copy('columnSource')}</th>
                        <th scope="col">{copy('columnRole')}</th>
                        <th scope="col">{copy('columnReview')}</th>
                        <th scope="col">{copy('columnPhysical')}</th>
                        <th scope="col">{copy('columnActions')}</th>
                    </tr></thead>
                    <tbody>{usages.map(usage => {
                        const usageCount = usage.blobId ? (blobUsageCounts.get(usage.blobId) ?? 1) : 1;
                        return <tr key={usage.id}>
                            <td>
                                <code>{usage.id}</code>
                                {usage.blobId && <div className="op-cell-meta">{copy('detailBlob')}: <code>{usage.blobId}</code></div>}
                                {usage.editionId && <div className="op-cell-meta">{copy('filterEdition')}: {usage.editionId}</div>}
                            </td>
                            <td>
                                {usage.sourceKind ?? usage.sourceId ?? copy('unknown')}
                                {scopeText(usage.authorizationScope) ? <div className="op-cell-meta">{scopeText(usage.authorizationScope)}</div> : null}
                            </td>
                            <td>{usage.imageRole ?? copy('unknown')}</td>
                            <td>
                                <span className={`op-badge ${reviewBadgeClass(usage.reviewState)}`}>
                                    {reviewLabel(usage.reviewState, copy)}
                                </span>
                            </td>
                            <td>{copy('physicalCount', { count: usageCount })}</td>
                            <td>
                                <div className="op-actions">
                                    <Button size="sm" variant="outline" disabled={busy}
                                        onClick={() => void openDetail(usage)}>{copy('detailButton')}</Button>
                                    <Button size="sm" variant="outline" disabled={busy}
                                        onClick={() => void reviewUsage(usage, 'approved')}>
                                        <CheckCircle className="h-4 w-4" />{copy('approve')}
                                    </Button>
                                    <Button size="sm" variant="outline" disabled={busy}
                                        onClick={() => void reviewUsage(usage, 'rejected')}>{copy('reject')}</Button>
                                    <Button size="sm" variant="outline" disabled={busy}
                                        onClick={() => void reviewUsage(usage, 'quarantined')}>
                                        <ShieldAlert className="h-4 w-4" />{copy('quarantine')}
                                    </Button>
                                </div>
                            </td>
                        </tr>;
                    })}</tbody>
                </table>
            </div>}
        </section>

        <section className="tv-panel op-panel" aria-labelledby="resource-images-detail-title">
            <div className="op-section-heading">
                <div>
                    <h2 id="resource-images-detail-title"><Eye className="h-4 w-4" />{copy('detailTitle')}</h2>
                    <p>{copy('detailHint')}</p>
                </div>
            </div>
            {!selectedUsageId ? <div className="op-empty op-empty--compact">
                <Eye className="h-7 w-7" /><p>{copy('empty')}</p>
            </div> : detailLoading ? <div className="op-empty op-empty--compact">
                <IndeterminateSpinner label={copy('loading')} size="sm" />
            </div> : detailError ? <p role="alert" className="op-notice op-notice--danger">{detailError}</p> : detail && <>
                <div className="resource-candidate-context">
                    <h4>{copy('detailBlob')}</h4>
                    <dl>
                        <div><dt>{copy('columnUsage')}</dt><dd>{detail.usage.id}</dd></div>
                        <div><dt>{copy('detailSha256')}</dt><dd>{detail.blob?.sha256 ?? copy('unknown')}</dd></div>
                        <div><dt>{copy('detailPhash')}</dt><dd>{detail.blob?.phash ?? copy('unknown')}</dd></div>
                        <div><dt>{copy('detailDimensions')}</dt><dd>{`${detail.blob?.width ?? copy('unknown')} × ${detail.blob?.height ?? copy('unknown')}`}</dd></div>
                        <div><dt>{copy('detailFormat')}</dt><dd>{detail.blob?.format ?? copy('unknown')}</dd></div>
                        <div><dt>{copy('detailBytes')}</dt><dd>{detail.blob?.sizeBytes ?? copy('unknown')}</dd></div>
                        <div><dt>{copy('detailScope')}</dt><dd>{scopeText(detail.usage.authorizationScope) ?? copy('unknown')}</dd></div>
                        <div><dt>{copy('detailGroup')}</dt><dd>{detail.usage.groupKey ?? copy('unknown')}</dd></div>
                        <div><dt>{copy('detailSortOrder')}</dt><dd>{detail.usage.sortOrder ?? copy('unknown')}</dd></div>
                        <div><dt>{copy('detailCreatedAt')}</dt><dd>{dateOf(detail.usage.createdAt, copy('unknown'))}</dd></div>
                    </dl>
                    <h4>{copy('blobUsagesTitle')}</h4>
                    <p className="op-help">{copy('blobUsagesHint')}</p>
                    {blobUsages ? <ul className="resource-images-usages">
                        {blobUsages.map(item => <li key={item.id}>
                            <code>{item.id}</code>
                            <span className="op-badge">{item.sourceKind ?? item.sourceId ?? copy('unknown')}</span>
                            <span className={`op-badge ${reviewBadgeClass(item.reviewState)}`}>{reviewLabel(item.reviewState, copy)}</span>
                        </li>)}
                    </ul> : <p className="op-help">{copy('physicalCountUnknown')}</p>}
                </div>

                <h3>{copy('reviewTitle')}</h3>
                <p className="op-help">{copy('reviewHint')}</p>
                <div className="op-actions">
                    {REVIEW_STATES.map(state => <Button key={state} size="sm" variant="outline" disabled={busy}
                        onClick={() => void reviewUsage(detail.usage, state)}>
                        {copy(state === 'approved' ? 'approve' : state === 'rejected' ? 'reject' : 'quarantine')}
                    </Button>)}
                </div>

                <h3>{copy('analysesTitle')}</h3>
                <p className="op-help">{copy('analysesHint')}</p>
                <div className="op-actions">
                    <Button size="sm" variant="outline" disabled={busy}
                        onClick={() => void startAnalysis(detail.usage)}>
                        <Play className="h-4 w-4" />{copy('startAnalysis')}
                    </Button>
                </div>
                {!detail.analyses.length ? <p className="op-help">{copy('analysesEmpty')}</p> : detail.analyses.map(analysis => <article className="resource-images-item" key={analysis.id}>
                    <div>
                        <strong>{analysis.model ?? copy('unknown')}</strong>
                        <span className="op-cell-meta">{copy('analysisState')}: {analysis.state ?? copy('unknown')}</span>
                        <span className="op-cell-meta">{copy('analysisVersion')}: {analysis.schemaVersion ?? copy('unknown')} · {analysis.taxonomyVersion ?? copy('unknown')}</span>
                        {analysis.summary && <span className="op-cell-meta">{analysis.summary}</span>}
                        {analysis.labels?.length ? <span className="op-cell-meta">{copy('analysisLabels')}: {analysis.labels.join(', ')}</span> : null}
                        {analysis.flags?.length ? <span className="op-cell-meta">{copy('analysisFlags')}: {analysis.flags.join(', ')}</span> : null}
                    </div>
                    <Button size="sm" variant="outline" disabled={busy}
                        onClick={() => void adoptAnalysis(analysis, detail.usage.id)}>{copy('adopt')}</Button>
                </article>)}

                <h3>{copy('previewsTitle')}</h3>
                <p className="op-help">{copy('previewsHint')}</p>
                <div className="resource-candidate-form-grid">
                    <label className="op-field">{copy('revokePreviewReason')}
                        <input className="op-input" value={revokeReason} onChange={event => setRevokeReason(event.target.value)} />
                    </label>
                </div>
                {!detail.previews.length ? <p className="op-help">{copy('previewsEmpty')}</p> : detail.previews.map(preview => <article className="resource-images-item" key={preview.id}>
                    <div>
                        <strong>{preview.variant ?? copy('unknown')}</strong>
                        <span className="op-cell-meta">{copy('previewMaxEdge')}: {preview.maxEdge ?? copy('unknown')}</span>
                        <span className="op-cell-meta">{copy('previewIssued')}: {dateOf(preview.createdAt, copy('unknown'))}</span>
                        {preview.revokedAt && <span className="op-cell-meta op-tone-warning">{copy('previewRevoked')}: {dateOf(preview.revokedAt, copy('unknown'))}</span>}
                        {preview.url && <a className="op-cell-meta" href={preview.url} target="_blank" rel="noopener noreferrer">{preview.url}</a>}
                    </div>
                    <Button size="sm" variant="outline" disabled={busy}
                        onClick={() => void revokePreview(preview)}>
                        <EyeOff className="h-4 w-4" />{copy('revokePreview')}
                    </Button>
                </article>)}
                <div className="resource-candidate-form-grid">
                    <label className="op-field">{copy('issuePreviewVariant')}
                        <input className="op-input" value={previewVariant} onChange={event => setPreviewVariant(event.target.value)} />
                    </label>
                    <label className="op-field">{copy('issuePreviewMaxEdge')}
                        <input className="op-input" inputMode="numeric" value={previewMaxEdge} onChange={event => setPreviewMaxEdge(event.target.value)} />
                    </label>
                </div>
                <div className="op-actions">
                    <Button variant="outline" disabled={busy} onClick={() => void issuePreview(detail.usage)}>
                        <Play className="h-4 w-4" />{copy('issuePreview')}
                    </Button>
                </div>

                <h3>{copy('coverTitle')}</h3>
                <div className="resource-candidate-form-grid">
                    <label className="op-field">{copy('coverEdition')}
                        <input className="op-input" value={coverEdition} onChange={event => setCoverEdition(event.target.value)} />
                    </label>
                </div>
                <div className="op-actions">
                    <Button variant="outline" disabled={busy} onClick={() => void setCover(detail.usage)}>
                        <Star className="h-4 w-4" />{copy('coverSubmit')}
                    </Button>
                </div>
                {coverUrl && <p className="op-help">
                    {copy('coverUrlLabel')}: <a href={coverUrl} target="_blank" rel="noopener noreferrer">{coverUrl}</a>
                </p>}
            </>}
        </section>

        <section className="tv-panel op-panel" aria-labelledby="resource-images-batch-title">
            <div className="op-section-heading">
                <div>
                    <h2 id="resource-images-batch-title"><ListChecks className="h-4 w-4" />{copy('batchTitle')}</h2>
                    <p>{copy('batchHint')}</p>
                </div>
            </div>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{copy('batchReviewState')}
                    <select className="op-input" value={batchReviewState} onChange={event => setBatchReviewState(event.target.value as ImageReviewState)}>
                        <option value="approved">{copy('reviewApproved')}</option>
                        <option value="rejected">{copy('reviewRejected')}</option>
                        <option value="quarantined">{copy('reviewQuarantined')}</option>
                    </select>
                </label>
                <label className="op-field">{copy('batchReason')}
                    <input className="op-input" value={batchReason} onChange={event => setBatchReason(event.target.value)} />
                </label>
            </div>
            <label className="op-field">
                <span><input type="checkbox" checked={batchDryRun} onChange={event => setBatchDryRun(event.target.checked)} />
                    {copy('batchDryRun')}</span>
            </label>
            <div className="op-actions">
                <Button disabled={busy} onClick={() => void runBatchReview()}>{copy('batchSubmit')}</Button>
            </div>
            {batchResult && <div className="resource-images-result">
                <dl className="resource-images-facts">
                    <div><dt>{copy('batchConsidered')}</dt><dd>{batchResult.considered}</dd></div>
                    <div><dt>{copy('batchEnqueued')}</dt><dd>{batchResult.enqueued}</dd></div>
                    <div><dt>{copy('batchSkipped')}</dt><dd>{batchResult.skipped}</dd></div>
                </dl>
                <p className="op-help">{batchDryRun
                    ? copy('batchDryRunDone', { considered: batchResult.considered })
                    : copy('batchDone', { considered: batchResult.considered, enqueued: batchResult.enqueued, skipped: batchResult.skipped })}</p>
            </div>}
        </section>

        <section className="tv-panel op-panel" aria-labelledby="resource-images-gallery-title">
            <div className="op-section-heading">
                <div>
                    <h2 id="resource-images-gallery-title"><Package className="h-4 w-4" />{copy('galleryTitle')}</h2>
                    <p>{copy('galleryHint')}</p>
                </div>
            </div>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{copy('galleryEdition')}
                    <input className="op-input" value={galleryEdition} onChange={event => setGalleryEdition(event.target.value)} />
                </label>
                <label className="op-field">{copy('galleryGroupKey')}
                    <input className="op-input" value={galleryGroupKey} onChange={event => setGalleryGroupKey(event.target.value)} />
                </label>
            </div>
            <p className="op-help">{copy('galleryUsagesHint')}</p>
            <ul className="resource-images-picker">
                {usages.map(usage => <li key={usage.id}>
                    <label>
                        <input type="checkbox" disabled={usage.reviewState !== 'approved'}
                            checked={galleryUsageIds.includes(usage.id)}
                            onChange={event => setGalleryUsageIds(current => (event.target.checked
                                ? [...current, usage.id]
                                : current.filter(id => id !== usage.id)))} />
                        <code>{usage.id}</code>
                        <span className={`op-badge ${reviewBadgeClass(usage.reviewState)}`}>{reviewLabel(usage.reviewState, copy)}</span>
                    </label>
                </li>)}
            </ul>
            {!approvedUsages.length && <p className="op-help">{copy('galleryEmpty')}</p>}
            <div className="op-actions">
                <Button disabled={busy || !galleryUsageIds.length} onClick={() => void createGallery()}>{copy('gallerySubmit')}</Button>
            </div>
            {galleryManifest && <div className="resource-images-result">
                <h3>{copy('galleryManifestTitle')}</h3>
                <p className="op-help">{copy('galleryAssetSetId')}: <code>{galleryAssetSetId}</code></p>
                <div className="op-table-scroll">
                    <table className="op-table">
                        <thead><tr>
                            <th scope="col">{copy('galleryOrder')}</th>
                            <th scope="col">{copy('galleryEntryPath')}</th>
                            <th scope="col">{copy('galleryEntryRole')}</th>
                            <th scope="col">{copy('galleryEntrySource')}</th>
                            <th scope="col">{copy('galleryEntryDerivative')}</th>
                        </tr></thead>
                        <tbody>{galleryManifest.entries.map((entry, index) => <tr key={`${entry.usageId}-${index}`}>
                            <td>{index + 1}</td>
                            <td><code>{entry.relativePath}</code></td>
                            <td>{entry.role}</td>
                            <td>{entry.sourceKind ?? copy('unknown')}</td>
                            <td>{entry.derivativeOf ?? copy('unknown')}</td>
                        </tr>)}</tbody>
                    </table>
                </div>
            </div>}
        </section>

        <section className="tv-panel op-panel" aria-labelledby="resource-images-duplicates-title">
            <div className="op-section-heading">
                <div>
                    <h2 id="resource-images-duplicates-title"><ShieldAlert className="h-4 w-4" />{copy('duplicatesTitle')}</h2>
                    <p>{copy('duplicatesHint')}</p>
                </div>
            </div>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{copy('detailBlob')}
                    <input className="op-input" value={duplicateImageId} onChange={event => setDuplicateImageId(event.target.value)} />
                </label>
            </div>
            <div className="op-actions">
                <Button variant="outline" disabled={busy} onClick={() => void loadDuplicates()}>{copy('filterApply')}</Button>
            </div>
            {!duplicatesLoaded ? <p className="op-help">{copy('duplicatesEmpty')}</p> : duplicates.length === 0 ? <div className="op-empty op-empty--compact">
                <ShieldAlert className="h-7 w-7" /><p>{copy('duplicatesEmpty')}</p>
            </div> : <div className="op-table-scroll">
                <table className="op-table">
                    <thead><tr>
                        <th scope="col">{copy('duplicatesRepresentative')}</th>
                        <th scope="col">{copy('duplicatesMembers')}</th>
                        <th scope="col">{copy('duplicatesUsageCount')}</th>
                        <th scope="col">{copy('duplicatesReason')}</th>
                    </tr></thead>
                    <tbody>{duplicates.map((cluster, index) => <tr key={cluster.id ?? index}>
                        <td><code>{cluster.representativeBlobId ?? copy('unknown')}</code></td>
                        <td>{cluster.memberBlobIds?.length ? cluster.memberBlobIds.join(', ') : copy('unknown')}</td>
                        <td>{cluster.usageCount ?? copy('unknown')}</td>
                        <td>{cluster.reason ?? copy('unknown')}</td>
                    </tr>)}</tbody>
                </table>
            </div>}
        </section>
    </section>;
}

type CopyFn = (key: string, options?: Record<string, unknown>) => string;

/** 审核状态文案：未知状态原样展示后端字符串，不臆造结论。 */
function reviewLabel(state: string | null | undefined, copy: CopyFn): string {
    if (!state) return copy('reviewNone');
    if (state === 'approved') return copy('reviewApproved');
    if (state === 'rejected') return copy('reviewRejected');
    if (state === 'quarantined') return copy('reviewQuarantined');
    if (state === 'pending') return copy('reviewPending');
    return state;
}

function reviewBadgeClass(state: string | null | undefined): string {
    if (state === 'approved') return 'op-badge--success';
    if (state === 'rejected') return 'op-badge--danger';
    if (state === 'quarantined') return 'op-badge--warning';
    return '';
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
