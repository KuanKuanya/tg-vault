import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, CheckCircle, CircleHelp, Cloud, ExternalLink, Gauge, ListChecks, RefreshCw, ShieldCheck, Sparkles } from '../ui/icons';
import { Button } from '../ui/Button';
import { cloudSaveApi, type SaveOverview } from '../../services/cloudSaveApi';
import { ApiActionError } from '../../services/apiActionError';
import resourceApi, {
    type ActionReceiptItem,
    type ExecutionOperationItem,
    type MetricSnapshotItem,
    type OperationsMetricValue,
    type OperationsOverview,
    type OperationIncidentItem,
    type PublicationBindingItem,
    type ReconciliationBlockItem,
    type ResourceCandidateStatus,
    type ResourceDistributionSummary,
    type ResourceLifecycleItem,
    type ResourceSource,
    type ShareHealthStateItem,
    type StoragePressure,
    type TakedownClosureItem,
    type TakedownEmergencyItem,
    type TakedownRequestItem,
} from '../../services/resourceApi';
import { CloudDriveAccount } from './CloudDriveAccount';
import './ResourceOperationsPage.css';

type Snapshot = {
    sources: ResourceSource[];
    candidates: Partial<Record<ResourceCandidateStatus, number>>;
    distribution: { mode: 'active' | 'demo' | 'disabled'; workerEnabled: boolean; accounts: { id: string; name: string; provider: 'baidu' | 'quark' }[]; items: ResourceDistributionSummary[] };
    publish: { items: { state: string }[]; workerEnabled: boolean };
};

/** 分发与发布读模型：绑定、待核实事项与共用执行台账。 */
type PublicationSnapshot = {
    bindings: PublicationBindingItem[];
    blocks: ReconciliationBlockItem[];
    operations: ExecutionOperationItem[];
    /** 读取失败的模块要单独显示「数据暂不可用」，其余模块照常可用。 */
    failed: string[];
};

/** M3 自动维护读模型：指标看板、运维事件、分享健康、生命周期与存储压力。 */
type MaintenanceSnapshot = {
    overview: OperationsOverview | null;
    incidents: OperationIncidentItem[];
    shareHealth: ShareHealthStateItem[];
    lifecycle: ResourceLifecycleItem[];
    storage: StoragePressure | null;
    /** 投诉下架闭环：逐项处置进度、冻结状态与时长。 */
    takedownClosure: TakedownClosureItem[];
    /** 已固化的指标快照：口径可回溯。 */
    metricSnapshots: MetricSnapshotItem[];
    /** 操作收据：离开页面后可凭原收据继续查看进度。 */
    actionReceipts: ActionReceiptItem[];
    /** P0-03：紧急关闭后仍待对账的远端写入。 */
    emergencyItems: TakedownEmergencyItem[];
    failed: string[];
};

type Props = { onNavigate: (category: string) => void };

const PENDING_OPERATION_STATES = ['reserved', 'sending', 'unknown', 'reconciling'];

/**
 * 可发起紧急关闭的工单状态（与 `resource_takedown_requests.state` 一致）。
 *
 * 已终结的工单（已下架 / 已拒绝 / 已关闭 / 已紧急关闭）不再重复处置；
 * 工单非终结但动作明确未完成时，服务端会以稳定错误码阻断，页面原样展示该原因。
 */
const EMERGENCY_CLOSABLE_STATES = ['open', 'verified', 'frozen', 'takedown_in_progress'];

/**
 * 展示服务端返回的真实原因（不臆造成功/失败结论）。
 *
 * 409/404 等场景必须把后端的 `error` 文案透出来，不能折叠成通用提示。
 */
function actionErrorText(error: unknown, fallback: string): string {
    if (error instanceof ApiActionError && error.message) return error.message;
    if (error instanceof Error && error.message) return error.message;
    return fallback;
}

/** 指标缺失时的占位：显示「未知」，不得用 0 冒充。 */const unknownMetric: OperationsMetricValue = {
    key: 'unknown',
    label: '',
    value: null,
    numerator: null,
    denominator: null,
    unit: 'count',
    dataStatus: 'unavailable',
    reasonCode: 'METRIC_SOURCE_UNAVAILABLE',
    detail: {},
};

/** 指标取值格式化：未知（null 或数据源不可用）显示「未知」，不得填 0。 */
function formatMetric(metric: OperationsMetricValue, t: (key: string, options?: Record<string, unknown>) => string): string {
    if (metric.dataStatus !== 'fresh' || metric.value === null) {
        return t('resourceAutomation.maintenance.unknownValue');
    }
    if (metric.unit === 'ratio') {
        return t('resourceAutomation.maintenance.metricRatio', { value: (metric.value * 100).toFixed(1) });
    }
    if (metric.unit === 'bytes') {
        const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
        let value = metric.value;
        let index = 0;
        while (value >= 1024 && index < units.length - 1) {
            value /= 1024;
            index += 1;
        }
        return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
    }
    return t('resourceAutomation.maintenance.metricCount', {
        value: metric.value,
        unit: t(`resourceAutomation.maintenance.metricUnit.${metric.unit}`),
    });
}

export function ResourceOperationsPage({ onNavigate }: Props) {
    const { t, i18n } = useTranslation();
    const [data, setData] = useState<Snapshot | null>(null);
    const [cloud, setCloud] = useState<SaveOverview | null>(null);
    const [publication, setPublication] = useState<PublicationSnapshot | null>(null);
    const [maintenance, setMaintenance] = useState<MaintenanceSnapshot | null>(null);
    const [failed, setFailed] = useState(false);
    const [loading, setLoading] = useState(false);
    const [refreshKey, setRefreshKey] = useState(0);
    const [resolvingBlockId, setResolvingBlockId] = useState<string | null>(null);
    const [resolutionText, setResolutionText] = useState('');
    const [actionError, setActionError] = useState<string | null>(null);
    const [incidentActionId, setIncidentActionId] = useState<string | null>(null);
    const [incidentNote, setIncidentNote] = useState('');
    /** M3 高水位恢复：必须人工确认，恢复前服务端会再核验是否已降回安全线。 */
    const [storageAction, setStorageAction] = useState<'idle' | 'running'>('idle');
    const [storageNotice, setStorageNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
    /** P1-06 投诉处置：紧急关闭（工单级）与待对账条目处置（条目级）。 */
    const [emergencyRequestId, setEmergencyRequestId] = useState<string | null>(null);
    const [emergencyReason, setEmergencyReason] = useState('');
    const [emergencyItemId, setEmergencyItemId] = useState<string | null>(null);
    const [emergencyItemNote, setEmergencyItemNote] = useState('');
    /** P1-06 收据处置：凭收据键回查进度。 */
    const [receiptKey, setReceiptKey] = useState('');
    const [receiptDetail, setReceiptDetail] = useState<ActionReceiptItem | null>(null);
    /** P1-05 投诉工单：登记与四步推进（核实 / 执行 / 驳回 / 关闭）。 */
    const [takedownRequests, setTakedownRequests] = useState<TakedownRequestItem[]>([]);
    const [complaintScopeType, setComplaintScopeType] = useState('candidate');
    const [complaintScopeId, setComplaintScopeId] = useState('');
    const [complaintOrigin, setComplaintOrigin] = useState('rights_holder');
    const [complaintReasonCode, setComplaintReasonCode] = useState('');
    const [takedownNoteRequestId, setTakedownNoteRequestId] = useState<string | null>(null);
    const [takedownNote, setTakedownNote] = useState('');
    const copy = (key: string, options?: Record<string, unknown>) => t(`resourceAutomation.operations.${key}`, options);
    const pub = (key: string, options?: Record<string, unknown>) => t(`resourceAutomation.publication.${key}`, options);
    const maint = (key: string, options?: Record<string, unknown>) => t(`resourceAutomation.maintenance.${key}`, options);

    const load = useCallback(async (signal: AbortSignal) => {
        setLoading(true);
        const statuses: ResourceCandidateStatus[] = ['draft', 'reviewing', 'approved', 'published', 'publish_failed'];
        const results = await Promise.allSettled([
            resourceApi.listSources(signal),
            cloudSaveApi.list(0, false, signal).then(value => {
                if (!signal.aborted) setCloud(value);
            }),
            Promise.all(statuses.map(status => resourceApi.listCandidates({ status, limit: 1 }, signal))),
            resourceApi.listRecentDistributionPlans(signal),
            resourceApi.listRecentPublishEvents(signal),
            // 分发与发布模块各自独立读取：其中一个失败不影响其余模块。
            Promise.allSettled([
                resourceApi.listPublicationBindings(signal),
                resourceApi.listReconciliationBlocks(signal),
                resourceApi.listExecutionOperations(signal),
            ]),
            // 自动维护模块同样独立读取：指标、事件、分享健康、生命周期与存储压力互不影响。
            Promise.allSettled([
                resourceApi.getOperationsOverview(signal),
                resourceApi.listIncidents(signal),
                resourceApi.listShareHealth(signal),
                resourceApi.getStoragePressure(signal),
                resourceApi.listResourceLifecycle(signal),
                resourceApi.listTakedownClosure(signal),
                resourceApi.listMetricSnapshots(signal),
                resourceApi.listActionReceipts(signal),
                // P0-03：紧急关闭后仍待对账的远端写入（独立读取，失败不影响其它模块）。
                resourceApi.listTakedownEmergencyItems(signal),
                // P1-05：投诉工单列表（登记与四步推进的入口，失败不影响其它模块）。
                resourceApi.listTakedownRequests(signal),
            ]),
        ]);
        if (signal.aborted) return;
        if (results.every(result => result.status === 'rejected')) {
            setFailed(true);
            setLoading(false);
            return;
        }
        const sources = results[0].status === 'fulfilled' ? results[0].value : [];
        const candidatePages = results[2].status === 'fulfilled' ? results[2].value : [];
        const distribution = results[3].status === 'fulfilled' ? results[3].value : null;
        const publish = results[4].status === 'fulfilled' ? results[4].value : null;
        if (results[5].status === 'fulfilled') {
            const [bindings, blocks, operations] = results[5].value;
            const moduleFailed: string[] = [];
            if (bindings.status === 'rejected') moduleFailed.push('bindings');
            if (blocks.status === 'rejected') moduleFailed.push('blocks');
            if (operations.status === 'rejected') moduleFailed.push('operations');
            setPublication({
                bindings: bindings.status === 'fulfilled' ? bindings.value : [],
                blocks: blocks.status === 'fulfilled' ? blocks.value : [],
                operations: operations.status === 'fulfilled' ? operations.value : [],
                failed: moduleFailed,
            });
        } else {
            setPublication({ bindings: [], blocks: [], operations: [], failed: ['bindings', 'blocks', 'operations'] });
        }
        if (results[6].status === 'fulfilled') {
            const [overview, incidents, shareHealth, storage, lifecycle, takedownClosure, metricSnapshots, actionReceipts, emergencyItems, takedownRequests] = results[6].value;
            const moduleFailed: string[] = [];
            if (overview.status === 'rejected') moduleFailed.push('metrics');
            if (incidents.status === 'rejected') moduleFailed.push('incidents');
            if (shareHealth.status === 'rejected') moduleFailed.push('shareHealth');
            if (storage.status === 'rejected') moduleFailed.push('storage');
            if (lifecycle.status === 'rejected') moduleFailed.push('lifecycle');
            if (takedownClosure.status === 'rejected') moduleFailed.push('takedownClosure');
            if (metricSnapshots.status === 'rejected') moduleFailed.push('metricSnapshots');
            if (actionReceipts.status === 'rejected') moduleFailed.push('actionReceipts');
            if (emergencyItems.status === 'rejected') moduleFailed.push('emergencyItems');
            if (takedownRequests.status === 'rejected') moduleFailed.push('takedownRequests');
            setTakedownRequests(takedownRequests.status === 'fulfilled' ? takedownRequests.value : []);
            setMaintenance({
                overview: overview.status === 'fulfilled' ? overview.value : null,
                incidents: incidents.status === 'fulfilled' ? incidents.value : [],
                shareHealth: shareHealth.status === 'fulfilled' ? shareHealth.value : [],
                lifecycle: lifecycle.status === 'fulfilled' ? lifecycle.value : [],
                storage: storage.status === 'fulfilled' ? storage.value : null,
                takedownClosure: takedownClosure.status === 'fulfilled' ? takedownClosure.value : [],
                metricSnapshots: metricSnapshots.status === 'fulfilled' ? metricSnapshots.value : [],
                actionReceipts: actionReceipts.status === 'fulfilled' ? actionReceipts.value : [],
                emergencyItems: emergencyItems.status === 'fulfilled' ? emergencyItems.value : [],
                failed: moduleFailed,
            });
        } else {
            setMaintenance({ overview: null, incidents: [], shareHealth: [], lifecycle: [], storage: null,
                takedownClosure: [], metricSnapshots: [], actionReceipts: [], emergencyItems: [],
                failed: ['metrics', 'incidents', 'shareHealth', 'storage', 'lifecycle', 'takedownClosure', 'metricSnapshots', 'actionReceipts', 'emergencyItems'] });
        }
        if (distribution && publish) {
            setData({
                sources,
                candidates: Object.fromEntries(statuses.map((status, index) => [status, candidatePages[index]?.total ?? 0])),
                distribution,
                publish,
            });
            setFailed(results.some(result => result.status === 'rejected'));
        } else setFailed(true);
        setLoading(false);
    }, []);

    useEffect(() => {
        const controller = new AbortController();
        void load(controller.signal);
        return () => controller.abort();
    }, [load, refreshKey]);

    const resolveBlock = useCallback(async (blockId: string) => {
        const resolution = resolutionText.trim();
        if (!resolution) {
            setActionError(pub('resolutionRequired'));
            return;
        }
        setActionError(null);
        try {
            await resourceApi.resolveReconciliationBlock(blockId, resolution);
            setResolvingBlockId(null);
            setResolutionText('');
            setRefreshKey(value => value + 1);
        } catch {
            setActionError(pub('resolveFailed'));
        }
    }, [pub, resolutionText]);

    /** 接手事件：只推进处置流程，不改变业务状态。 */
    const acknowledgeIncident = useCallback(async (incidentId: string) => {
        setActionError(null);
        try {
            await resourceApi.acknowledgeIncident(incidentId, incidentNote.trim() || undefined);
            setIncidentActionId(null);
            setIncidentNote('');
            setRefreshKey(value => value + 1);
        } catch {
            setActionError(maint('actionFailed'));
        }
    }, [maint, incidentNote]);

    /**
     * 确认恢复：服务端按业务事实回读核验是否真的恢复；
     * 这里填写的说明只作运营备注，不能代替服务端核验。
     */
    const recoverIncident = useCallback(async (incidentId: string) => {
        const note = incidentNote.trim();
        if (!note) {
            setActionError(maint('recoverEvidenceRequired'));
            return;
        }
        setActionError(null);
        try {
            await resourceApi.recoverIncident(incidentId, { note });
            setIncidentActionId(null);
            setIncidentNote('');
            setRefreshKey(value => value + 1);
        } catch {
            setActionError(maint('actionFailed'));
        }
    }, [maint, incidentNote]);

    /**
     * 投诉处置：紧急关闭下架工单（P0-03）。
     * 只有「结果未知」的远端写入可以留待对账；其它情况服务端会明确阻断。
     */
    const emergencyCloseTakedown = useCallback(async (requestId: string) => {
        const reason = emergencyReason.trim();
        if (!reason) {
            setActionError(maint('emergencyReasonRequired'));
            return;
        }
        setActionError(null);
        try {
            await resourceApi.emergencyCloseTakedown(requestId, reason);
            setEmergencyRequestId(null);
            setEmergencyReason('');
            setRefreshKey(value => value + 1);
        } catch (error) {
            setActionError(actionErrorText(error, maint('actionFailed')));
        }
    }, [emergencyReason, maint]);

    /** 投诉处置：处置一条待对账条目（已对账 / 接受未知结果）。 */
    const resolveEmergencyItem = useCallback(async (itemId: string, state: 'reconciled' | 'accepted') => {
        const note = emergencyItemNote.trim();
        if (!note) {
            setActionError(maint('emergencyNoteRequired'));
            return;
        }
        setActionError(null);
        try {
            await resourceApi.resolveTakedownEmergencyItem(itemId, { note, state });
            setEmergencyItemId(null);
            setEmergencyItemNote('');
            setRefreshKey(value => value + 1);
        } catch (error) {
            setActionError(actionErrorText(error, maint('actionFailed')));
        }
    }, [emergencyItemNote, maint]);

    /** 收据处置：凭收据键回查操作进度（不重复提交已发出的操作）。 */
    const lookupReceipt = useCallback(async (key: string) => {
        const value = key.trim();
        if (!value) {
            setActionError(maint('receiptKeyRequired'));
            return;
        }
        setActionError(null);
        try {
            setReceiptDetail(await resourceApi.getActionReceipt(value));
        } catch (error) {
            setReceiptDetail(null);
            setActionError(actionErrorText(error, maint('actionFailed')));
        }
    }, [maint]);

    /**
     * P1-05 投诉登记：同一范围 + 同一原因重复投诉由服务端幂等返回既有工单。
     */
    const createComplaint = useCallback(async () => {
        const scopeId = complaintScopeId.trim();
        const origin = complaintOrigin.trim();
        const reasonCode = complaintReasonCode.trim();
        if (!scopeId || !origin || !reasonCode) {
            setActionError(maint('takedownCreateRequired'));
            return;
        }
        setActionError(null);
        try {
            await resourceApi.createTakedownRequest({
                scopeType: complaintScopeType,
                scopeId,
                origin,
                reasonCode,
            });
            setComplaintScopeId('');
            setComplaintOrigin('rights_holder');
            setComplaintReasonCode('');
            setRefreshKey(value => value + 1);
        } catch (error) {
            setActionError(actionErrorText(error, maint('actionFailed')));
        }
    }, [complaintOrigin, complaintReasonCode, complaintScopeId, complaintScopeType, maint]);

    /**
     * P1-05 投诉四步推进：核实（核实即冻结）→ 执行下架 → 驳回 / 关闭。
     *
     * 服务端是唯一权威：失败时透传后端文案，不在前端臆造结论。
     */
    const advanceComplaint = useCallback(async (
        requestId: string,
        step: 'verify' | 'execute' | 'reject' | 'close',
    ) => {
        const note = takedownNote.trim();
        if ((step === 'reject' || step === 'close') && !note) {
            setActionError(maint('takedownNoteRequired'));
            return;
        }
        setActionError(null);
        try {
            if (step === 'verify') await resourceApi.verifyTakedownRequest(requestId, { note: note || null });
            else if (step === 'execute') await resourceApi.executeTakedownRequest(requestId);
            else if (step === 'reject') await resourceApi.rejectTakedownRequest(requestId, { note });
            else await resourceApi.closeTakedownRequest(requestId, { note: note || null });
            setTakedownNoteRequestId(null);
            setTakedownNote('');
            setRefreshKey(value => value + 1);
        } catch (error) {
            setActionError(actionErrorText(error, maint('actionFailed')));
        }
    }, [maint, takedownNote]);

    /**
     * 恢复写入：高水位只暂停新的写入，降回安全线以下后必须人工确认。
     * 失败原因直接展示服务端返回的文案，不在前端臆造结论。
     */    const resumeStorageWrites = useCallback(async () => {
        setStorageAction('running');
        setStorageNotice(null);
        try {
            const volume = await resourceApi.resumeStorageWrites('default');
            setStorageNotice({ kind: 'ok', text: maint('resumeWritesDone', { ratio: (volume.usageRatio * 100).toFixed(1) }) });
            setRefreshKey(value => value + 1);
        } catch (error) {
            const code = error instanceof ApiActionError ? error.code : undefined;
            const key = code ? `resourceAutomation.maintenance.storageErrors.${code}` : '';
            if (key && i18n.exists(key)) setStorageNotice({ kind: 'error', text: t(key) });
            else if (error instanceof ApiActionError) setStorageNotice({ kind: 'error', text: error.message });
            else setStorageNotice({ kind: 'error', text: maint('resumeWritesFailed') });
        } finally {
            setStorageAction('idle');
        }
    }, [i18n, maint, t]);

    const enabledSources = data?.sources.filter(source => source.kind === 'telegram' && source.enabled !== false).length ?? 0;
    const drivesConfigured = !!cloud?.accounts.quark || !!cloud?.accounts.baidu;
    const distributionReady = data?.distribution.mode === 'active' && data.distribution.workerEnabled && data.distribution.accounts.length > 0;
    const haloReady = data?.publish.workerEnabled === true;
    const issues = (cloud?.counts.failed ?? 0) + (cloud?.counts.unknown ?? 0)
        + (data?.publish.items.filter(item => item.state === 'failed' || item.state === 'dead').length ?? 0);

    return <section className="resource-operations-page tv-operations" aria-labelledby="resource-operations-title">
        <header className="op-page-heading">
            <div><span className="op-eyebrow"><ListChecks size={15} /> {copy('eyebrow')}</span>
                <h1 id="resource-operations-title">{copy('title')}</h1><p>{copy('intro')}</p></div>
            <div className="op-actions"><Button variant="outline" disabled={loading} onClick={() => setRefreshKey(value => value + 1)}><RefreshCw size={16} />{copy('refresh')}</Button></div>
        </header>

        {failed && <div className="op-notice op-notice--danger" role="alert">{copy('loadError')}</div>}

        <div className="resource-operations-bottom">
            <section className="tv-panel op-panel resource-operations-setup">
                <div className="op-section-heading"><div><h2><Cloud size={17} />{copy('driveLoginTitle')}</h2><p>{copy('driveLoginIntro')}</p></div></div>
                {!cloud && !failed && <p role="status">{copy('loading')}</p>}
                {cloud && (['quark', 'baidu'] as const).map(provider => <CloudDriveAccount key={provider} provider={provider}
                    connection={cloud.connections?.[provider]} onChange={() => setRefreshKey(value => value + 1)} />)}
            </section>
            <section className="tv-panel op-panel resource-operations-checks">
                <div className="op-section-heading"><div><h2><ShieldCheck size={17} />{copy('goLiveTitle')}</h2><p>{copy('goLiveIntro')}</p></div></div>
                <ul>
                    <li><CheckCircle size={17} /><span>{copy('goLiveCheck1')}</span></li>
                    <li><CheckCircle size={17} /><span>{copy('goLiveCheck2')}</span></li>
                    <li><CheckCircle size={17} /><span>{copy('goLiveCheck3')}</span></li>
                    <li className={issues ? 'is-warning' : ''}><CircleHelp size={17} /><span>{copy('attentionCount', { count: issues })}</span></li>
                </ul>
                <Button variant="link" onClick={() => onNavigate('resource-automation')}><Sparkles size={16} />{copy('aiSettings')}<ExternalLink size={14} /></Button>
            </section>
        </div>

        <section className="resource-operations-flow" aria-label={copy('flowLabel')}>
            <article className="tv-panel op-panel resource-operations-step">
                <span className="resource-operations-number">01</span><div><h2>{copy('collection')}</h2><p>{copy('collectionHelp')}</p>
                    <div className="resource-operations-status">{data ? copy('enabledSources', { count: enabledSources }) : copy('loading')}</div>
                    <Button size="sm" variant="outline" onClick={() => onNavigate('subscriptions')}>{copy('manageSources')}<ArrowRight size={15} /></Button>
                </div>
            </article>
            <article className="tv-panel op-panel resource-operations-step">
                <span className="resource-operations-number">02</span><div><h2>{copy('privateCopy')}</h2><p>{copy('privateCopyHelp')}</p>
                    <div className={`resource-operations-status ${cloud && !drivesConfigured ? 'is-warning' : ''}`}>{cloud ? drivesConfigured ? copy('driveConfigured', { quark: cloud.accounts.quark || copy('notConfigured'), baidu: cloud.accounts.baidu || copy('notConfigured') }) : copy('driveMissing') : copy('loading')}</div>
                    <Button size="sm" variant="outline" onClick={() => onNavigate('resource-candidates')}>{copy('openCandidates')}<ArrowRight size={15} /></Button>
                </div>
            </article>
            <article className="tv-panel op-panel resource-operations-step">
                <span className="resource-operations-number">03</span><div><h2>{copy('reviewAndProcess')}</h2><p>{copy('reviewHelp')}</p>
                    <div className="resource-operations-status">{data ? copy('candidateCounts', { draft: data.candidates.draft ?? 0, approved: data.candidates.approved ?? 0 }) : copy('loading')}</div>
                    <Button size="sm" variant="outline" onClick={() => onNavigate('resource-candidates')}>{copy('reviewCandidates')}<ArrowRight size={15} /></Button>
                </div>
            </article>
            <article className="tv-panel op-panel resource-operations-step">
                <span className="resource-operations-number">04</span><div><h2>{copy('distribute')}</h2><p>{copy('distributeHelp')}</p>
                    <div className={`resource-operations-status ${data && !distributionReady ? 'is-warning' : ''}`}>{data ? copy(distributionReady ? 'distributionReady' : data.distribution.mode === 'demo' ? 'distributionDemo' : 'distributionMissing', { count: data.distribution.accounts.length }) : copy('loading')}</div>
                    <Button size="sm" variant="outline" onClick={() => onNavigate('resource-candidates')}>{copy('openDistribution')}<ArrowRight size={15} /></Button>
                </div>
            </article>
            <article className="tv-panel op-panel resource-operations-step">
                <span className="resource-operations-number">05</span><div><h2>{copy('publish')}</h2><p>{copy('publishHelp')}</p>
                    <div className={`resource-operations-status ${data && !haloReady ? 'is-warning' : ''}`}>{data ? copy(haloReady ? 'haloImportReady' : 'haloMissing') : copy('loading')}</div>
                    <Button size="sm" variant="outline" onClick={() => onNavigate('resource-candidates')}>{copy('openPublishing')}<ArrowRight size={15} /></Button>
                </div>
            </article>
        </section>

        <section className="tv-panel op-panel resource-operations-publication" aria-labelledby="resource-operations-publication-title">
            <div className="op-section-heading">
                <div><h2 id="resource-operations-publication-title"><ShieldCheck size={17} />{pub('title')}</h2><p>{pub('intro')}</p></div>
                <Button variant="outline" size="sm" disabled={loading} onClick={() => setRefreshKey(value => value + 1)}><RefreshCw size={15} />{pub('refresh')}</Button>
            </div>

            {!publication && !failed && <p role="status">{copy('loading')}</p>}
            {publication?.failed.includes('bindings') && <div className="op-notice op-notice--danger" role="alert">{pub('bindingsUnavailable')}</div>}

            {publication && <div className="op-fact-row">
                <div className="op-fact"><span>{pub('factBindings')}</span><strong>{publication.bindings.length}</strong></div>
                <div className={`op-fact ${publication.bindings.some(item => item.manualUnpublished) ? 'is-warning' : ''}`}>
                    <span>{pub('factManualUnpublished')}</span><strong>{publication.bindings.filter(item => item.manualUnpublished).length}</strong></div>
                <div className={`op-fact ${publication.blocks.some(item => item.state === 'open') ? 'is-warning' : ''}`}>
                    <span>{pub('factOpenBlocks')}</span><strong>{publication.blocks.filter(item => item.state === 'open').length}</strong></div>
                <div className={`op-fact ${publication.operations.some(item => PENDING_OPERATION_STATES.includes(item.state)) ? 'is-warning' : ''}`}>
                    <span>{pub('factPendingWrites')}</span><strong>{publication.operations.filter(item => PENDING_OPERATION_STATES.includes(item.state)).length}</strong></div>
            </div>}

            {actionError && <div className="op-notice op-notice--danger" role="alert">{actionError}</div>}

            {publication && publication.blocks.filter(item => item.state === 'open').length > 0 && <div className="op-pending-list">
                <h3>{pub('pendingTitle')}</h3>
                <p className="op-hint">{pub('pendingHint')}</p>
                {publication.blocks.filter(item => item.state === 'open').map(block => <article className="op-pending-item" key={block.id}>
                    <div><strong>{pub('blockReason')}</strong><p>{block.reason}</p>
                        <span className="op-meta">{pub('blockMeta', { event: block.outboxEventId, next: block.nextCheckAt ? new Date(block.nextCheckAt).toLocaleString() : pub('notScheduled') })}</span>
                    </div>
                    {resolvingBlockId === block.id
                        ? <div className="op-resolve-form">
                            <label htmlFor={`resolve-${block.id}`}>{pub('resolutionLabel')}</label>
                            <input id={`resolve-${block.id}`} value={resolutionText} onChange={event => setResolutionText(event.target.value)} placeholder={pub('resolutionPlaceholder')} />
                            <div className="op-actions">
                                <Button size="sm" onClick={() => void resolveBlock(block.id)}>{pub('resolveConfirm')}</Button>
                                <Button size="sm" variant="outline" onClick={() => { setResolvingBlockId(null); setResolutionText(''); }}>{pub('cancel')}</Button>
                            </div>
                        </div>
                        : <Button size="sm" variant="outline" onClick={() => { setResolvingBlockId(block.id); setResolutionText(''); }}>{pub('resolve')}</Button>}
                </article>)}
            </div>}

            {publication && publication.operations.filter(item => PENDING_OPERATION_STATES.includes(item.state)).length > 0 && <div className="op-pending-list">
                <h3>{pub('pendingWritesTitle')}</h3>
                <p className="op-hint">{pub('pendingWritesHint')}</p>
                <ul className="op-compact-list">
                    {publication.operations.filter(item => PENDING_OPERATION_STATES.includes(item.state)).map(operation => <li key={operation.id}>
                        <strong>{operation.action}</strong><span className="op-meta">{pub('operationMeta', { state: operation.state, owner: operation.owner, error: operation.lastErrorCode ?? pub('noError') })}</span>
                    </li>)}
                </ul>
            </div>}

            {publication && !publication.failed.includes('bindings') && publication.bindings.length > 0 && <div className="op-binding-list">
                <h3>{pub('bindingsTitle')}</h3>
                <ul className="op-compact-list">
                    {publication.bindings.map(binding => <li key={binding.id}>
                        <strong>{binding.haloName ?? binding.externalKey}</strong>
                        <span className="op-meta">{pub('bindingMeta', {
                            site: binding.siteKey,
                            revision: `${binding.appliedRevision} / ${binding.publishRevision}`,
                            download: binding.downloadEnabled === null ? pub('unknown') : binding.downloadEnabled ? pub('enabled') : pub('disabled'),
                        })}</span>
                        {binding.manualUnpublished && <span className="op-tag op-tag--warning">{pub('manualUnpublished')}</span>}
                        {binding.pendingStepCount > 0 && <span className="op-tag">{pub('pendingSteps', { count: binding.pendingStepCount })}</span>}
                    </li>)}
                </ul>
            </div>}
        </section>

        <section className="tv-panel op-panel resource-operations-maintenance" aria-labelledby="resource-operations-maintenance-title">
            <div className="op-section-heading">
                <div><h2 id="resource-operations-maintenance-title"><Gauge size={17} />{maint('title')}</h2><p>{maint('intro')}</p></div>
                <Button variant="outline" size="sm" disabled={loading} onClick={() => setRefreshKey(value => value + 1)}><RefreshCw size={15} />{maint('refresh')}</Button>
            </div>

            {!maintenance && !failed && <p role="status">{copy('loading')}</p>}
            {maintenance && maintenance.failed.length > 0 && <div className="op-notice op-notice--danger" role="alert">{maint('loadError')}</div>}

            {maintenance && maintenance.overview && <div className="op-fact-row">
                <div className={`op-fact ${maintenance.overview.business.some(metric => metric.key === 'valid_entry_ratio' && metric.value !== null && metric.value < 1) ? 'is-warning' : ''}`}>
                    <span>{maint('factValidEntries')}</span>
                    <strong>{formatMetric(maintenance.overview.business.find(metric => metric.key === 'valid_entry_ratio') ?? unknownMetric, t)}</strong>
                </div>
                <div className={`op-fact ${maintenance.incidents.filter(item => item.state !== 'recovered' && item.state !== 'closed').length > 0 ? 'is-warning' : ''}`}>
                    <span>{maint('factOpenIncidents')}</span>
                    <strong>{maintenance.incidents.filter(item => item.state !== 'recovered' && item.state !== 'closed').length}</strong>
                </div>
                <div className={`op-fact ${maintenance.shareHealth.filter(item => item.entryHidden).length > 0 ? 'is-warning' : ''}`}>
                    <span>{maint('factHiddenEntries')}</span>
                    <strong>{maintenance.shareHealth.filter(item => item.entryHidden).length}</strong>
                </div>
                <div className={`op-fact ${maintenance.storage?.writePaused ? 'is-warning' : ''}`}>
                    <span>{maint('factDiskUsage')}</span>
                    <strong>{maintenance.storage ? (maintenance.storage.usageRatio === null ? maint('unknownValue') : `${(maintenance.storage.usageRatio * 100).toFixed(1)}%`) : maint('unknownValue')}</strong>
                </div>
            </div>}

            {maintenance?.storage?.writePaused && <div className="op-notice op-notice--danger" role="alert">
                <p>{maint('highWatermark')}</p>
                <p className="op-hint">{maint('resumeWritesHint')}</p>
                <div className="op-actions">
                    <Button size="sm" disabled={storageAction === 'running'} onClick={() => void resumeStorageWrites()}>
                        <ShieldCheck size={15} />{storageAction === 'running' ? maint('resumeWritesRunning') : maint('resumeWrites')}
                    </Button>
                </div>
            </div>}

            {storageNotice && <div className={storageNotice.kind === 'error' ? 'op-notice op-notice--danger' : 'op-notice'} role="status">{storageNotice.text}</div>}

            {maintenance?.overview && maintenance.overview.business.length > 0 && <div className="op-metric-block">
                <h3>{maint('metricsTitle')}</h3>
                <div className="op-metric-grid">
                    {maintenance.overview.business.map(metric => <div className="op-metric" key={metric.key}>
                        <span>{metric.label}</span>
                        <strong className={metric.dataStatus === 'fresh' ? '' : 'is-unknown'}>{formatMetric(metric, t)}</strong>
                    </div>)}
                </div>
            </div>}

            {maintenance?.overview && maintenance.overview.sections.length > 0 && <div className="op-metric-block">
                <h3>{maint('technicalTitle')}</h3>
                {maintenance.overview.sections.map(section => <details className="op-metric-section" key={section.key}>
                    <summary>{section.title}</summary>
                    <div className="op-metric-grid">
                        {section.metrics.map(metric => <div className="op-metric" key={metric.key}>
                            <span>{metric.label}</span>
                            <strong className={metric.dataStatus === 'fresh' ? '' : 'is-unknown'}>{formatMetric(metric, t)}</strong>
                        </div>)}
                    </div>
                </details>)}
            </div>}

            {actionError && <div className="op-notice op-notice--danger" role="alert">{actionError}</div>}

            {actionError && <div className="op-notice op-notice--danger" role="alert">{actionError}</div>}

            {/*
              P1-05 投诉工单工作台：登记投诉 + 四步推进（核实 / 执行 / 驳回 / 关闭）。
              工单列表独立读取，失败不影响其它模块；失败原因透传后端文案。
            */}
            <div className="op-binding-list">
                <h3>{maint('takedownRequestsTitle')}</h3>
                <p className="op-hint">{maint('takedownRequestsIntro')}</p>
                <div className="op-resolve-form">
                    <label htmlFor="complaint-scope-type">{maint('takedownScopeTypeLabel')}</label>
                    <select id="complaint-scope-type" value={complaintScopeType} onChange={event => setComplaintScopeType(event.target.value)}>
                        <option value="candidate">candidate</option>
                        <option value="master">master</option>
                        <option value="edition">edition</option>
                        <option value="share">share</option>
                        <option value="source">source</option>
                        <option value="publication">publication</option>
                    </select>
                    <label htmlFor="complaint-scope-id">{maint('takedownScopeIdLabel')}</label>
                    <input id="complaint-scope-id" value={complaintScopeId} onChange={event => setComplaintScopeId(event.target.value)} placeholder={maint('takedownScopeIdPlaceholder')} />
                    <label htmlFor="complaint-origin">{maint('takedownOriginLabel')}</label>
                    {/*
                      P1-05：投诉来源必须与后端枚举一致（rights_holder / operator / platform），
                      此前是自由文本框，页面填任何值都会被后端拒绝（INVALID_INPUT），
                      登记表实际无法完成。改为枚举下拉，后端口径只有这一份。
                    */}
                    <select id="complaint-origin" value={complaintOrigin} onChange={event => setComplaintOrigin(event.target.value)}>
                        <option value="rights_holder">{maint('takedownOriginRightsHolder')}</option>
                        <option value="operator">{maint('takedownOriginOperator')}</option>
                        <option value="platform">{maint('takedownOriginPlatform')}</option>
                    </select>
                    <label htmlFor="complaint-reason">{maint('takedownReasonCodeLabel')}</label>
                    <input id="complaint-reason" value={complaintReasonCode} onChange={event => setComplaintReasonCode(event.target.value)} placeholder={maint('takedownReasonCodePlaceholder')} />
                    <div className="op-actions">
                        <Button size="sm" onClick={() => void createComplaint()}>{maint('takedownCreate')}</Button>
                    </div>
                </div>
                {takedownRequests.length === 0
                    ? <p className="op-meta">{maint('takedownRequestsEmpty')}</p>
                    : <ul className="op-compact-list">
                        {takedownRequests.map(item => <li key={item.id}>
                            <strong>{item.requestNo}</strong>
                            <span className="op-meta">{maint('takedownStateLabel', { state: item.state })}</span>
                            <span className="op-meta">{maint('takedownClosureMeta', {
                                scope: `${item.scopeType}:${item.scopeId}`,
                                reason: item.reasonCode,
                                state: item.origin,
                            })}</span>
                            {takedownNoteRequestId === item.id
                                ? <div className="op-resolve-form">
                                    <label htmlFor={`takedown-note-${item.id}`}>{maint('takedownNoteLabel')}</label>
                                    <input id={`takedown-note-${item.id}`} value={takedownNote} onChange={event => setTakedownNote(event.target.value)} placeholder={maint('takedownNotePlaceholder')} />
                                    <div className="op-actions">
                                        <Button size="sm" onClick={() => void advanceComplaint(item.id, 'reject')}>{maint('takedownReject')}</Button>
                                        <Button size="sm" variant="outline" onClick={() => void advanceComplaint(item.id, 'close')}>{maint('takedownClose')}</Button>
                                        <Button size="sm" variant="outline" onClick={() => { setTakedownNoteRequestId(null); setTakedownNote(''); }}>{pub('cancel')}</Button>
                                    </div>
                                </div>
                                : <div className="op-actions">
                                    {item.state === 'open' && <Button size="sm" variant="outline" onClick={() => void advanceComplaint(item.id, 'verify')}>{maint('takedownVerify')}</Button>}
                                    {item.state === 'frozen' && <Button size="sm" variant="outline" onClick={() => void advanceComplaint(item.id, 'execute')}>{maint('takedownExecute')}</Button>}
                                    {['open', 'verified', 'frozen', 'takedown_in_progress'].includes(item.state)
                                        && <Button size="sm" variant="outline" onClick={() => { setTakedownNoteRequestId(item.id); setTakedownNote(''); }}>{maint('takedownReject')}</Button>}
                                    {/*
                                      P1-05：关闭按钮的可见状态必须与后端状态机一致。
                                      后端只允许 taken_down / rejected / emergency_closed 进入关闭；
                                      此前前端写的是 takedown_complete（后端不存在该状态），
                                      导致「执行下架」成功后页面永远不给「关闭工单」按钮。
                                    */}
                                    {['taken_down', 'rejected', 'emergency_closed'].includes(item.state)
                                        && <Button size="sm" variant="outline" onClick={() => { setTakedownNoteRequestId(item.id); setTakedownNote(''); }}>{maint('takedownClose')}</Button>}
                                </div>}
                        </li>)}
                    </ul>}
            </div>

            {maintenance && maintenance.lifecycle.length > 0 && <div className="op-binding-list">
                <h3>{maint('lifecycleTitle')}</h3>
                <p className="op-hint">{maint('lifecycleIntro')}</p>
                <ul className="op-compact-list">
                    {maintenance.lifecycle.map(item => <li key={item.editionId}>
                        <strong>{item.title}</strong>
                        <span className="op-meta">{maint('lifecycleStage')}：{maint(`stage.${item.stage}`)}</span>
                        {item.onlineRevision !== null && <span className="op-meta">{maint('onlineVersion', { online: item.onlineRevision })}</span>}
                        {item.pendingRevision !== null && item.pendingRevision !== item.onlineRevision
                            && <span className="op-tag op-tag--warning">{maint('pendingVersion', { pending: item.pendingRevision })}</span>}
                        {item.missingEpisodes.length > 0 && <span className="op-tag op-tag--warning">{maint('missingEpisodes', { count: item.missingEpisodes.length })}</span>}
                        {item.takedownOpen && <span className="op-tag op-tag--warning">{maint('takedownTitle')}</span>}
                        {item.blockers.length > 0 && <span className="op-meta">{maint('lifecycleBlockers')}：{item.blockers.join('、')}</span>}
                    </li>)}
                </ul>
            </div>}

            {maintenance && maintenance.incidents.length > 0 && <div className="op-pending-list">
                <h3>{maint('incidentsTitle')}</h3>
                <p className="op-hint">{maint('incidentsIntro')}</p>
                {maintenance.incidents.map(incident => <article className="op-pending-item" key={incident.id}>
                    <div>
                        <strong>{incident.title}</strong>
                        <p className="op-meta">{maint('incidentImpact', { count: incident.memberCount })} · {maint('incidentSince', { date: new Date(incident.firstSeenAt).toLocaleString() })}</p>
                        <span className="op-tag op-tag--warning">{maint(`incidentSeverity.${incident.severity}`)}</span>
                        <span className="op-tag">{maint(`incidentState.${incident.state}`)}</span>
                    </div>
                    {incidentActionId === incident.id
                        ? <div className="op-resolve-form">
                            <label htmlFor={`incident-${incident.id}`}>{maint('recoverHint')}</label>
                            <input id={`incident-${incident.id}`} value={incidentNote} onChange={event => setIncidentNote(event.target.value)} placeholder={maint('recoverPlaceholder')} />
                            <div className="op-actions">
                                <Button size="sm" onClick={() => void recoverIncident(incident.id)}>{maint('recover')}</Button>
                                <Button size="sm" variant="outline" onClick={() => { setIncidentActionId(null); setIncidentNote(''); }}>{pub('cancel')}</Button>
                            </div>
                        </div>
                        : <div className="op-actions">
                            {incident.state === 'open' && <Button size="sm" variant="outline" onClick={() => void acknowledgeIncident(incident.id)}>{maint('acknowledge')}</Button>}
                            {incident.state !== 'recovered' && incident.state !== 'closed' && <Button size="sm" variant="outline" onClick={() => { setIncidentActionId(incident.id); setIncidentNote(''); }}>{maint('recover')}</Button>}
                        </div>}
                </article>)}
            </div>}

            {maintenance && maintenance.shareHealth.length > 0 && <div className="op-binding-list">
                <h3>{maint('shareHealthTitle')}</h3>
                <p className="op-hint">{maint('shareHealthIntro')}</p>
                <ul className="op-compact-list">
                    {maintenance.shareHealth.map(share => <li key={share.shareKey}>
                        <strong>{maint(`shareState.${share.state}`)}</strong>
                        <span className="op-meta">{share.provider ?? share.shareScope} · {share.lastCheckedAt ? new Date(share.lastCheckedAt).toLocaleString() : maint('unknownValue')}</span>
                        {share.entryHidden && <span className="op-tag op-tag--warning">{maint('hiddenEntry')}</span>}
                    </li>)}
                </ul>
            </div>}

            {maintenance && maintenance.takedownClosure.length > 0 && <div className="op-binding-list">
                <h3>{maint('takedownClosureTitle')}</h3>
                <p className="op-hint">{maint('takedownClosureIntro')}</p>
                <ul className="op-compact-list">
                    {maintenance.takedownClosure.map(item => <li key={item.requestId}>
                        <strong>{item.requestNo}</strong>
                        <span className="op-meta">{maint('takedownClosureMeta', {
                            scope: item.scopeType,
                            reason: item.reasonCode,
                            state: item.state,
                        })}</span>
                        <span className="op-meta">{maint('takedownClosureTiming', {
                            freeze: item.minutesToFreeze === null ? maint('unknownValue') : item.minutesToFreeze,
                            takedown: item.minutesToTakedown === null ? maint('unknownValue') : item.minutesToTakedown,
                        })}</span>
                        {item.freezeState === 'frozen' && <span className="op-tag op-tag--warning">{maint('frozenTag')}</span>}
                        {item.actionProgress.map(progress => <span className="op-tag" key={progress.actionType}>
                            {maint('takedownActionProgress', {
                                action: progress.actionType,
                                done: progress.succeeded,
                                failed: progress.failed,
                                pending: progress.pending + progress.unknown + progress.skipped,
                            })}
                        </span>)}
                        {EMERGENCY_CLOSABLE_STATES.includes(item.state) && (emergencyRequestId === item.requestId
                            ? <div className="op-resolve-form">
                                <label htmlFor={`emergency-${item.requestId}`}>{maint('emergencyReasonLabel')}</label>
                                <input id={`emergency-${item.requestId}`} value={emergencyReason} onChange={event => setEmergencyReason(event.target.value)} placeholder={maint('emergencyReasonPlaceholder')} />
                                <div className="op-actions">
                                    <Button size="sm" onClick={() => void emergencyCloseTakedown(item.requestId)}>{maint('emergencyConfirm')}</Button>
                                    <Button size="sm" variant="outline" onClick={() => { setEmergencyRequestId(null); setEmergencyReason(''); }}>{pub('cancel')}</Button>
                                </div>
                            </div>
                            : <Button size="sm" variant="outline" onClick={() => { setEmergencyRequestId(item.requestId); setEmergencyReason(''); }}>{maint('emergencyClose')}</Button>)}
                    </li>)}
                </ul>
            </div>}

            {maintenance && maintenance.emergencyItems.length > 0 && <div className="op-pending-list">
                <h3>{maint('emergencyItemsTitle')}</h3>
                <p className="op-hint">{maint('emergencyItemsIntro')}</p>
                {maintenance.emergencyItems.map(item => <article className="op-pending-item" key={item.id}>
                    <div>
                        <strong>{maint('emergencyItemAction', { action: item.actionType })}</strong>
                        <p className="op-meta">{maint('emergencyItemMeta', {
                            target: item.targetType,
                            reason: item.reasonCode ?? maint('noError'),
                            created: new Date(item.createdAt).toLocaleString(),
                        })}</p>
                        <span className="op-tag op-tag--warning">{maint('emergencyItemState', { state: item.state })}</span>
                    </div>
                    {emergencyItemId === item.id
                        ? <div className="op-resolve-form">
                            <label htmlFor={`emergency-item-${item.id}`}>{maint('emergencyNoteLabel')}</label>
                            <input id={`emergency-item-${item.id}`} value={emergencyItemNote} onChange={event => setEmergencyItemNote(event.target.value)} placeholder={maint('emergencyNotePlaceholder')} />
                            <div className="op-actions">
                                <Button size="sm" onClick={() => void resolveEmergencyItem(item.id, 'reconciled')}>{maint('emergencyReconciled')}</Button>
                                <Button size="sm" variant="outline" onClick={() => void resolveEmergencyItem(item.id, 'accepted')}>{maint('emergencyAccepted')}</Button>
                                <Button size="sm" variant="outline" onClick={() => { setEmergencyItemId(null); setEmergencyItemNote(''); }}>{pub('cancel')}</Button>
                            </div>
                        </div>
                        : <Button size="sm" variant="outline" onClick={() => { setEmergencyItemId(item.id); setEmergencyItemNote(''); }}>{maint('emergencyResolve')}</Button>}
                </article>)}
            </div>}

            {maintenance && maintenance.metricSnapshots.length > 0 && <div className="op-binding-list">
                <h3>{maint('metricSnapshotTitle')}</h3>
                <p className="op-hint">{maint('metricSnapshotIntro')}</p>
                <ul className="op-compact-list">
                    {maintenance.metricSnapshots.map(snapshot => <li key={`${snapshot.snapshotDate}-${snapshot.metricKey}-${snapshot.scopeKey}`}>
                        <strong>{snapshot.metricKey}</strong>
                        <span className="op-meta">{maint('metricSnapshotMeta', {
                            date: snapshot.snapshotDate,
                            scope: snapshot.scopeKey,
                            value: snapshot.value === null ? maint('unknownValue') : snapshot.value,
                            status: snapshot.dataStatus,
                        })}</span>
                    </li>)}
                </ul>
            </div>}

            {maintenance && maintenance.actionReceipts.length > 0 && <div className="op-binding-list">
                <h3>{maint('actionReceiptTitle')}</h3>
                <p className="op-hint">{maint('actionReceiptIntro')}</p>
                <ul className="op-compact-list">
                    {maintenance.actionReceipts.map(receipt => <li key={receipt.id}>
                        <strong>{receipt.actionCode}</strong>
                        <span className="op-meta">{maint('actionReceiptMeta', {
                            state: receipt.state,
                            scope: receipt.scopeType,
                            error: receipt.errorCode ?? pub('noError'),
                            created: new Date(receipt.createdAt).toLocaleString(),
                        })}</span>
                        <span className="op-meta">{maint('actionReceiptCounts', {
                            succeeded: receipt.succeededCount,
                            failed: receipt.failedCount,
                            pending: receipt.pendingCount,
                        })}</span>
                        <div className="op-actions">
                            <Button size="sm" variant="outline" onClick={() => { setReceiptKey(receipt.receiptKey); void lookupReceipt(receipt.receiptKey); }}>{maint('receiptLookup')}</Button>
                        </div>
                    </li>)}
                </ul>
            </div>}

            <div className="op-binding-list">
                <h3>{maint('receiptLookupTitle')}</h3>
                <p className="op-hint">{maint('receiptLookupIntro')}</p>
                <div className="op-resolve-form">
                    <label htmlFor="receipt-key">{maint('receiptKeyLabel')}</label>
                    <input id="receipt-key" value={receiptKey} onChange={event => setReceiptKey(event.target.value)} placeholder={maint('receiptKeyPlaceholder')} />
                    <div className="op-actions">
                        <Button size="sm" onClick={() => void lookupReceipt(receiptKey)}>{maint('receiptLookupConfirm')}</Button>
                    </div>
                </div>
                {receiptDetail && <ul className="op-compact-list">
                    <li>
                        <strong>{receiptDetail.actionCode}</strong>
                        <span className="op-meta">{maint('actionReceiptMeta', {
                            state: receiptDetail.state,
                            scope: receiptDetail.scopeType,
                            error: receiptDetail.errorCode ?? pub('noError'),
                            created: new Date(receiptDetail.createdAt).toLocaleString(),
                        })}</span>
                        <span className="op-meta">{maint('actionReceiptCounts', {
                            succeeded: receiptDetail.succeededCount,
                            failed: receiptDetail.failedCount,
                            pending: receiptDetail.pendingCount,
                        })}</span>
                        {receiptDetail.nextCheckAt && <span className="op-meta">{maint('receiptNextCheck', { date: new Date(receiptDetail.nextCheckAt).toLocaleString() })}</span>}
                    </li>
                </ul>}
            </div>
        </section>

    </section>;
}
