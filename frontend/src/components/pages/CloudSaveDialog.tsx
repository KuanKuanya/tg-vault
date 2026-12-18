import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cloudSaveApi, type Drive, type SaveOverview, type SavePreview } from '../../services/cloudSaveApi';
import type { ResourceCandidate, ResourceSource } from '../../services/resourceApi';
import { ApiActionError } from '../../services/apiActionError';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Cloud, Folder, RefreshCw, X } from '../ui/icons';
import { dateOf } from './resourceCandidateFormat';
import { CloudDriveAccount } from './CloudDriveAccount';
import './CloudSaveDialog.css';

type Props = { candidates: ResourceCandidate[]; sources: ResourceSource[]; sourceId: string; onClose: () => void };
type View = 'batch' | 'auto' | 'tasks';
const drives: Drive[] = ['quark', 'baidu'];

function preferredDrive(candidates: ResourceCandidate[]): Drive {
    const sources = candidates.length === 1 ? candidates[0].normalizedData?.sources : null;
    if (Array.isArray(sources)) {
        for (const item of sources) {
            if (typeof item?.url !== 'string') continue;
            if (/^https?:\/\/pan\.baidu\.com\//.test(item.url)) return 'baidu';
            if (/^https?:\/\/pan\.quark\.cn\//.test(item.url)) return 'quark';
        }
    }
    return 'quark';
}

export function CloudSaveDialog({ candidates, sources, sourceId, onClose }: Props) {
    const { t } = useTranslation();
    const [view, setView] = useState<View>('batch');
    const [provider, setProvider] = useState<Drive>(() => preferredDrive(candidates));
    const [folder, setFolder] = useState('/TG Vault');
    const [source, setSource] = useState(sourceId || (candidates.length === 1 ? candidates[0].sourceId || '' : ''));
    const [ids, setIds] = useState(() => candidates.length === 1 ? [candidates[0].id] : []);
    const [preview, setPreview] = useState<SavePreview>();
    const [overview, setOverview] = useState<SaveOverview>();
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const [attention, setAttention] = useState(false);
    const [offset, setOffset] = useState(0);
    const [revision, setRevision] = useState(0);
    const refresh = () => setRevision(current => current + 1);
    const account = overview?.accounts[provider];
    const telegram = sources.filter(item => item.kind === 'telegram' && item.enabled !== false);
    const rule = overview?.rules.find(item => item.sourceId === source && item.provider === provider);
    const ruleChanged = !!rule && (rule.folder !== folder || rule.account !== account);
    const batch = { ids, folder, provider };
    const counts = overview?.counts ?? {};
    const active = (counts.pending ?? 0) + (counts.running ?? 0);
    const issues = (counts.failed ?? 0) + (counts.unknown ?? 0);
    const validFolder = /^(?:\/[\p{L}\p{N}_-][\p{L}\p{N}_ -]*)+$/u.test(folder.trim()) && !folder.includes(' /');
    const label = (key: string) => t(`resourceAutomation.cloudSave.${key}`);
    const clear = () => { setError(''); setNotice(''); setPreview(undefined); };

    useEffect(() => {
        const controller = new AbortController();
        let timer: number | undefined;
        const load = async () => {
            try {
                const data = await cloudSaveApi.list(offset, attention, controller.signal);
                if (controller.signal.aborted) return;
                setOverview(data);
                if (view === 'tasks' && !data.tasks.length && offset) setOffset(0);
                if (view === 'tasks' && (data.counts.pending || data.counts.running)) timer = window.setTimeout(load, 4000);
            } catch {
                if (!controller.signal.aborted) setError('failed');
            }
        };
        void load();
        return () => { controller.abort(); window.clearTimeout(timer); };
    }, [revision, attention, offset, view]);

    async function perform(operation: () => Promise<void>) {
        if (busy) return;
        setBusy(true);
        setNotice('');
        setError('');
        try {
            await operation();
        } catch (cause) {
            setPreview(undefined);
            setError(cause instanceof ApiActionError && cause.status === 409 ? 'conflict' : 'failed');
        } finally {
            setBusy(false);
            refresh();
        }
    }

    const submit = () => perform(async () => {
        if (!preview) return setPreview(await cloudSaveApi.preview(batch));
        const result = await cloudSaveApi.submit(batch, preview.token);
        setPreview(undefined);
        setNotice(t('resourceAutomation.cloudSave.queued', { count: result.queued }));
        setOffset(0);
        setAttention(false);
        setView('tasks');
    });

    return <Dialog open labelledBy="cloud-save-title" onClose={onClose} closeOnEscape={!busy} closeOnBackdrop={!busy} className="cloud-save">
        <div className="tv-modal-header">
            <span className="tv-modal-icon"><Cloud size={21} /></span>
            <div className="tv-modal-heading"><h2 className="tv-modal-title" id="cloud-save-title">{label('title')}</h2></div>
            <Button variant="ghost" size="icon" disabled={busy} aria-label={t('resourceReview.actions.close')} onClick={onClose}><X size={18} /></Button>
        </div>
        <div className="tv-modal-body tv-operations" aria-busy={busy}>
            <div className="cloud-save-tabs">
                {(['batch', 'auto', 'tasks'] as const).map(tab => <button key={tab} disabled={busy} aria-pressed={view === tab}
                    onClick={() => { clear(); setView(tab); }}>{label(tab)}{tab === 'tasks' && issues > 0 && <span className="op-badge op-badge--warning">{issues}</span>}</button>)}
            </div>
            {error && <div className="op-notice op-notice--danger" role="alert">{label(error)}<Button variant="outline" disabled={busy} onClick={() => { clear(); refresh(); }}>{label('refresh')}</Button></div>}
            {notice && <div className="op-notice op-notice--success" role="status">{notice}</div>}
            {!overview && !error && <p role="status">{t('resourceReview.loading')}</p>}
            {overview && view !== 'tasks' && <>
                <fieldset disabled={busy} className="cloud-save-target">
                    {view === 'auto' && <label className="op-field"><span>{label('source')}</span>
                        <select className="tv-field op-input" value={source} onChange={event => { clear(); setSource(event.target.value); }}>
                            <option value="">{label('selectSource')}</option>
                            {telegram.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                        </select></label>}
                    <label className="op-field"><span>{label('account')}</span>
                        <select className="tv-field op-input" value={provider} onChange={event => { clear(); setProvider(event.target.value as Drive); }}>
                            {drives.map(drive => <option key={drive} value={drive}>{label(drive)} · {overview.accounts[drive] || label(overview.connections?.[drive]?.status || 'offline')}</option>)}
                        </select></label>
                    <label className="op-field"><span><Folder size={15} /> {label('folder')}</span>
                        <input className="tv-field op-input" value={folder} maxLength={120} aria-invalid={!validFolder} onChange={event => { clear(); setFolder(event.target.value); }} /></label>
                </fieldset>
                {!validFolder && <p role="alert" className="resource-distribution-error">{label('invalidFolder')}</p>}
                <CloudDriveAccount key={provider} provider={provider} connection={overview.connections?.[provider]} disabled={busy}
                    onChange={() => { clear(); refresh(); }} />
                <p className="op-help">{label(view === 'auto' ? 'autoHelp' : 'batchHelp')}</p>
                {view === 'batch' && !preview && <>
                    <div className="cloud-save-line"><strong>{t('resourceAutomation.cloudSave.selected', { count: ids.length, total: candidates.length })}</strong>
                        <Button variant="ghost" disabled={busy || !candidates.length} onClick={() => setIds(ids.length === candidates.length ? [] : candidates.map(item => item.id))}>
                            {label(ids.length === candidates.length ? 'none' : 'all')}</Button></div>
                    <div className="cloud-save-list">{candidates.map(item => <label key={item.id}>
                        <input type="checkbox" checked={ids.includes(item.id)} disabled={busy} onChange={event => setIds(event.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id))} />
                        <span>{item.title}</span>
                    </label>)}</div>
                </>}
                {view === 'batch' && preview && <section aria-live="polite">
                    <strong>{t('resourceAutomation.cloudSave.ready', { count: preview.items.length })}</strong>
                    {(preview.relayed ?? 0) > 0 && <p className="op-help">{t('resourceAutomation.cloudSave.previewRelayed', { count: preview.relayed })}</p>}
                    <p className="op-help">{t('resourceAutomation.cloudSave.skipped', { ...preview.skipped, existing: preview.existing })}</p>
                    {!!preview.items.length && <div className="cloud-save-list">{preview.items.map(item => <div key={item.id}><Folder size={16} />{item.folder}
                        {item.relay && <span className="op-help"> · {t('resourceAutomation.cloudSave.relayVia', { provider: label(item.relay.provider) })}</span>}</div>)}</div>}
                </section>}
                {view === 'auto' && <section>
                    <strong>{label('rules')} · {overview.rules.length}</strong>
                    {overview.rules.map(item => <div className="cloud-save-line" key={item.revision}>
                        <div>{sources.find(entry => entry.id === item.sourceId)?.name || item.sourceId}<p className="op-help">{label(item.provider)} · {item.account} · {item.folder}</p></div>
                        <Button variant="destructive-outline" disabled={busy} onClick={() => void perform(async () => {
                        await cloudSaveApi.disable(item.sourceId, item.provider, item.revision); setNotice(label('disabled'));
                        })}>{label('disable')}</Button>
                    </div>)}
                </section>}
            </>}
            {overview && view === 'tasks' && <>
                <div className="cloud-save-line"><strong>{t('resourceAutomation.cloudSave.summary', { active, completed: counts.completed ?? 0, issues })}</strong>
                    <Button variant="ghost" size="icon" aria-label={label('refresh')} disabled={busy} onClick={() => { clear(); refresh(); }}><RefreshCw size={18} /></Button></div>
                <label className="cloud-save-check"><input type="checkbox" checked={attention} onChange={event => { setAttention(event.target.checked); setOffset(0); }} />{label('attention')}</label>
                {!overview.tasks.length && <p className="resource-queue-warning">{label('empty')}</p>}
                <div className="cloud-save-list cloud-save-tasks">{overview.tasks.map(task => {
                    const operation = task.status === 'failed' ? 'retry' : task.status === 'unknown' ? 'unknown'
                        : task.status === 'pending' && ['waiting', 'recheck'].includes(task.stage) ? 'cancel' : null;
                    return <article key={task.id}>
                        <div><strong>{task.title || t('resourceReview.untitled')}</strong>
                            <p className="op-help">{task.relayProvider
                                ? t('resourceAutomation.cloudSave.relayRoute', { source: label(task.relayProvider), target: label(task.provider) })
                                : label(task.provider)} · {task.account} · {task.folder}</p>
                            <p className="op-help">{label(task.automatic ? 'auto' : 'batch')} · {dateOf(task.updatedAt, '')}</p>
                            {task.error && <p className="resource-distribution-error">{label(`error.${task.error}`)}</p>}
                            {task.status === 'unknown' && <p role="note" className="op-help">{label('manualResolution')}</p>}
                        </div>
                        <div className="cloud-save-state"><span className={`op-badge op-badge--${task.status === 'completed' ? 'success' : task.error ? 'warning' : 'info'}`}>{label(`state.${task.status}`)}</span>
                            {operation === 'unknown' && <>
                                <Button variant="outline" disabled={busy} onClick={() => void perform(async () => {
                                    await cloudSaveApi.update(task.id, 'recheck'); setNotice(label('updated'));
                                })}>{label('recheck')}</Button>
                                <Button variant="outline" disabled={busy} onClick={() => void perform(async () => {
                                    await cloudSaveApi.update(task.id, 'complete'); setNotice(label('confirmedSaved'));
                                })}>{label('confirmSaved')}</Button>
                                <Button variant="destructive-outline" disabled={busy} onClick={() => void perform(async () => {
                                    await cloudSaveApi.update(task.id, 'retry'); setNotice(label('confirmedRetry'));
                                })}>{label('confirmAbsentRetry')}</Button>
                            </>}
                            {operation && operation !== 'unknown' && <Button variant="outline" disabled={busy} onClick={() => void perform(async () => {
                                await cloudSaveApi.update(task.id, operation); setNotice(label('updated'));
                            })}>{label(operation)}</Button>}</div>
                    </article>;
                })}</div>
            </>}
        </div>
        {overview && <div className="tv-modal-footer">
            {view === 'batch' && <>
                {preview && <Button variant="outline" disabled={busy} onClick={clear}>{label('back')}</Button>}
                <Button disabled={busy || !ids.length || !validFolder || (!!preview && (!account || !preview.items.length))} onClick={() => void submit()}>
                    {busy ? label('working') : preview ? t('resourceAutomation.cloudSave.confirm', { count: preview.items.length }) : label('preview')}</Button>
            </>}
            {view === 'auto' && <Button disabled={busy || !account || !telegram.some(item => item.id === source) || !validFolder || (!!rule && !ruleChanged)}
                onClick={() => void perform(async () => {
                    if (!account) return;
                    await cloudSaveApi.enable({ sourceId: source, provider, account, folder }); setNotice(label(rule ? 'ruleUpdated' : 'enabled'));
                })}>{label(rule ? (ruleChanged ? 'updateRule' : 'already') : 'enable')}</Button>}
            {view === 'tasks' && <>
                <Button variant="outline" disabled={busy || !offset} onClick={() => setOffset(offset - 20)}>{label('prev')}</Button>
                <Button variant="outline" disabled={busy || !overview.more} onClick={() => setOffset(offset + 20)}>{label('next')}</Button>
            </>}
        </div>}
    </Dialog>;
}
