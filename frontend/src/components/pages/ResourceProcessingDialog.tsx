import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiActionError } from '../../services/apiActionError';
import { formatBytes } from '../../services/formatBytes';
import resourceApi, { type DistributionRuntime, type ResourceCandidate } from '../../services/resourceApi';
import { processingApi, type AssetInventory, type AssetSet } from '../../services/resourceProcessingApi';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { ArrowRight, CheckCircle2, Package, RefreshCw, X } from '../ui/icons';
import { AssetImporter } from './ResourceAssetImporter';
import { CandidateSources } from './CandidateSources';
import { ManualShareForm, DownloadAssets } from './ManualShareForm';
import { AdInsertion, AdScan } from './ResourceAdProcessing';
import { ResourceVideoForm } from './ResourceVideoForm';
import './ResourceProcessingDialog.css';

const sections = ['files', 'scan', 'materials', 'insert', 'video', 'distribute'] as const;
type Section = typeof sections[number];

export interface ProcessingActions {
    run: (action: () => Promise<void>) => void;
    updated: (version: number, result: 'CONTENT' | 'AD_INSERT' | 'CLEANED' | 'BRANDED') => void;
}

interface ProcessingProps {
    candidate: ResourceCandidate;
    onClose: () => void;
    onPlanCreated: (id: string) => void;
}

export function ResourceProcessingDialog({ candidate, onClose, onPlanCreated }: ProcessingProps) {
    const { t } = useTranslation();
    const [inventory, setInventory] = useState<AssetInventory>();
    const [revision, setRevision] = useState(0);
    const [section, setSection] = useState<Section>('files');
    const [materialReturn, setMaterialReturn] = useState<'video' | 'insert'>('insert');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();
    const [notice, setNotice] = useState<string>();
    const body = useRef<HTMLDivElement>(null);
    const current = inventory?.current;
    const nextSection = current?.kind === 'ORIGINAL' ? 'scan' : current?.kind === 'CLEANED'
        ? inventory?.adSets.length ? 'insert' : 'materials' : 'distribute';

    useEffect(() => {
        body.current?.scrollTo({ top: 0 });
    }, [section, revision]);

    useEffect(() => {
        const controller = new AbortController();
        void processingApi.inventory(candidate.id, controller.signal).then(result => {
            if (!controller.signal.aborted) setInventory(result);
        }).catch(() => {
            if (!controller.signal.aborted) setError(t('resourceReview.processing.loadError'));
        });
        return () => controller.abort();
    }, [candidate.id, revision, t]);

    function navigate(next: Section) {
        if (next === 'materials') setMaterialReturn(section === 'video' ? 'video' : 'insert');
        setSection(next);
        setError(undefined);
        setNotice(undefined);
    }

    function refresh(next: Section = section, message?: string) {
        navigate(next);
        setInventory(undefined);
        setNotice(message);
        setRevision(previous => previous + 1);
    }

    const actions: ProcessingActions = {
        async run(action) {
            if (busy) return;
            setBusy(true);
            setError(undefined);
            setNotice(undefined);
            try {
                await action();
            } catch (cause) {
                if (cause instanceof ApiActionError) {
                    const fallback = [404, 409].includes(cause.status) ? t('resourceReview.processing.stale') : cause.message;
                    setError(cause.code ? t(`resourceReview.processing.errors.${cause.code}`, { defaultValue: fallback }) : fallback);
                } else {
                    setError(t('resourceReview.processing.failed'));
                }
            } finally {
                setBusy(false);
            }
        },
        updated(version, result) {
            const material = result === 'AD_INSERT';
            if (material) {
                refresh(current?.kind === 'ORIGINAL' ? 'scan' : materialReturn, t('resourceReview.processing.registered', { version }));
                return;
            }
            refresh(result === 'CONTENT' ? 'scan' : 'files', t('resourceReview.processing.created', { version }));
        },
    };

    return <Dialog open onClose={onClose} closeOnBackdrop={false} closeOnEscape={!busy}
        labelledBy="processing-title" className="resource-processing">
        <div className="tv-modal-header">
            <span className="tv-modal-icon"><Package className="h-5 w-5" /></span>
            <div className="tv-modal-heading">
                <h2 className="tv-modal-title" id="processing-title">{t('resourceReview.processing.title')}</h2>
                <p className="tv-modal-description" title={candidate.title}>{candidate.title}</p>
            </div>
            <Button variant="ghost" size="icon" disabled={busy} onClick={() => refresh()} aria-label={t('resourceReview.actions.refresh')}><RefreshCw className="h-4 w-4" /></Button>
            <Button variant="ghost" size="icon" disabled={busy} onClick={onClose} aria-label={t('resourceReview.actions.close')}><X className="h-4 w-4" /></Button>
        </div>
        {busy && <div className="rp-status"><IndeterminateSpinner size="sm" label={t('resourceReview.loading')} /></div>}
        {error && <div className="rp-status op-notice op-notice--danger" role="alert">{error}
            <Button variant="outline" size="sm" disabled={busy} onClick={() => refresh()}>{t('resourceReview.actions.refresh')}</Button>
        </div>}
        {notice && !error && <div className="rp-status op-tone-success" role="status"><CheckCircle2 className="h-4 w-4" />{notice}</div>}
        <div className="tv-modal-body" ref={body} aria-busy={busy}>
            {!inventory && !error && <IndeterminateSpinner label={t('resourceReview.loading')} />}
            {inventory && <fieldset className="rp-stack" disabled={busy}>
                {current && <>
                    <div className="rp-summary">
                        <strong>{t('resourceReview.distribution.version', { version: current.version })}</strong>
                        <span className="op-badge op-badge--success">{t(`resourceReview.processing.${current.kind}`)}</span>
                        <span>{t('resourceReview.processing.total', { total: current.files.length })} · {formatBytes(current.files.reduce((total, file) => total + file.sizeBytes, 0))}</span>
                    </div>
                    <div className="rp-tabs" role="group" aria-label={t('resourceReview.processing.title')}>
                        {sections.map(value => <button type="button" key={value} aria-pressed={section === value}
                            onClick={() => { if (section !== value) navigate(value); }}>
                            {t(`resourceReview.processing.${value}`)}
                        </button>)}
                    </div>
                </>}
                {!current && <>
                    <CandidateSources candidate={candidate} />
                    <p className="op-help">{t('resourceReview.processing.collectHelp')}</p>
                    <AssetImporter candidate={candidate} actions={actions} purpose="CONTENT" />
                </>}
                {current && section === 'files' && <>
                    <FileList assets={current} />
                    {current.files.length <= 2000 && <div className="rp-footer">
                        {current.kind !== 'ORIGINAL' && <DownloadAssets candidate={candidate} assets={current} actions={actions} />}
                        {nextSection !== 'distribute' && <Button variant="outline" onClick={() => navigate('distribute')}>
                            {t('resourceReview.processing.distribute')}
                        </Button>}
                        <Button onClick={() => navigate(nextSection)}>
                            {t(`resourceReview.processing.${nextSection}`)}<ArrowRight aria-hidden="true" />
                        </Button>
                    </div>}
                </>}
                {current && section === 'materials' && <>
                    <AssetImporter candidate={candidate} actions={actions} purpose="AD_INSERT" />
                    {inventory.adSets.map(set => <details key={set.assetSetId}>
                        <summary>{t('resourceReview.processing.materialVersion', { version: set.version })} · {t('resourceReview.processing.total', { total: set.files.length })}</summary>
                        <FileList assets={set} />
                    </details>)}
                </>}
                {current && current.files.length > 2000 && ['scan', 'insert', 'distribute'].includes(section)
                    && <p className="op-help">{t('resourceReview.processing.tooMany')}</p>}
                {current && current.files.length <= 2000 && section === 'scan' && <AdScan assets={current} actions={actions} />}
                {current && current.files.length <= 2000 && section === 'insert' && (current.kind === 'ORIGINAL' || !inventory.adSets.length
                    ? <div className="op-empty op-empty--compact">
                        <p>{t(current.kind === 'ORIGINAL' ? 'resourceReview.processing.cleanFirst' : 'resourceReview.processing.registerFirst')}</p>
                        <Button onClick={() => navigate(current.kind === 'ORIGINAL' ? 'scan' : 'materials')}>
                            {t(current.kind === 'ORIGINAL' ? 'resourceReview.processing.scan' : 'resourceReview.processing.materials')}<ArrowRight aria-hidden="true" />
                        </Button>
                    </div>
                    : <AdInsertion assets={current} adSets={inventory.adSets} candidateId={candidate.id} actions={actions} />)}
                {current && section === 'video' && <ResourceVideoForm assets={current} adSets={inventory.adSets} candidateId={candidate.id}
                    actions={actions} onNavigate={navigate} onComplete={() => refresh('files', t('resourceReview.processing.videoDone'))} />}
                {current && current.files.length <= 2000 && section === 'distribute' && <DistributionForm
                    assets={current} actions={actions} candidate={candidate} registration={inventory.manualShares}
                    onSaved={withdrawn => refresh('distribute', t(withdrawn ? 'resourceReview.processing.withdrawn' : 'resourceReview.processing.saved'))}
                    onPlanCreated={onPlanCreated} />}
            </fieldset>}
        </div>
    </Dialog>;
}

function FileList({ assets }: { assets: AssetSet }) {
    const { t } = useTranslation();
    return <ul className="rp-list">{assets.files.map(file => <li className="rp-row" key={file.assetId}>
        <bdi>{file.relativePath}</bdi>
        {file.role === 'AD_INSERT' && <span className="op-badge">{t('resourceReview.processing.material')}</span>}
        <small>{formatBytes(file.sizeBytes)}</small>
    </li>)}</ul>;
}

function DistributionForm({ candidate, assets, actions, registration, onSaved, onPlanCreated }: {
    candidate: ResourceCandidate; assets: AssetSet; actions: ProcessingActions; onPlanCreated: (id: string) => void;
    registration: AssetInventory['manualShares']; onSaved: (withdrawn: boolean) => void;
}) {
    const { t } = useTranslation();
    const candidateId = candidate.id;
    const [runtime, setRuntime] = useState<DistributionRuntime | null>();
    const [selected, setSelected] = useState<string[]>([]);
    const [folder, setFolder] = useState(`/tg-vault/${candidateId}/v${assets.version}`);
    const [allRequired, setAllRequired] = useState(true);
    const [key, setKey] = useState(() => crypto.randomUUID());
    useEffect(() => {
        const controller = new AbortController();
        void resourceApi.listRecentDistributionPlans(controller.signal).then(result => {
            if (!controller.signal.aborted) setRuntime(result);
        }).catch(() => { if (!controller.signal.aborted) setRuntime(null); });
        return () => controller.abort();
    }, []);
    if (runtime === undefined) return <IndeterminateSpinner label={t('resourceReview.loading')} />;
    if (!runtime) return <p role="alert">{t('resourceReview.distribution.failed')}</p>;
    if (runtime.mode === 'disabled') return <ManualShareForm candidate={candidate} assets={assets} actions={actions}
        registration={registration} onSaved={onSaved} />;
    if (!runtime.workerEnabled || !runtime.accounts.length) {
        return <p>{t('resourceReview.processing.disabled')}</p>;
    }
    if (assets.files.some(file => !file.fileId)) return <p>{t('resourceReview.processing.localOnly')}</p>;
    return <form className="rp-stack" onChange={() => setKey(crypto.randomUUID())} onSubmit={event => {
        event.preventDefault();
        const targets = runtime.accounts.filter(account => selected.includes(account.id));
        actions.run(async () => {
            const plan = await resourceApi.createDistributionPlan(candidateId, assets.assetSetId, targets, folder,
                allRequired ? 'ALL_READY' : 'ANY_READY', key);
            onPlanCreated(plan.planId);
        });
    }}>
        <p className="resource-queue-warning">{t('resourceReview.processing.demo')}</p>
        <div className="rp-list">{runtime.accounts.map(account => <label className="rp-row" key={account.id}>
            <input type="checkbox" checked={selected.includes(account.id)} disabled={!selected.includes(account.id) && selected.length >= 2}
                onChange={event => setSelected(event.target.checked ? [...selected, account.id] : selected.filter(id => id !== account.id))} />
            <span>{t(`resourceReview.distribution.${account.provider}`)} · {account.name}</span>
        </label>)}</div>
        <label className="op-field">{t('resourceReview.processing.folder')}
            <input className="op-input" required maxLength={1000} pattern="/.*" value={folder} onChange={event => setFolder(event.target.value)} />
        </label>
        <label className="op-field">{t('resourceReview.processing.publishPolicy')}
            <select className="op-input" value={allRequired ? 'all' : 'any'} onChange={event => setAllRequired(event.target.value === 'all')}>
                <option value="all">{t('resourceReview.processing.allReady')}</option>
                <option value="any">{t('resourceReview.processing.anyReady')}</option>
            </select>
        </label>
        <div className="rp-footer"><Button type="submit" disabled={!selected.length}>{t('resourceReview.processing.create')}</Button></div>
    </form>;
}
