import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiActionError } from '../../services/apiActionError';
import { processingApi, type AssetSet, type VideoTask } from '../../services/resourceProcessingApi';
import { Button } from '../ui/Button';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import type { ProcessingActions } from './ResourceProcessingDialog';

interface VideoProps {
    candidateId: string;
    assets: AssetSet;
    adSets: AssetSet[];
    actions: ProcessingActions;
    onNavigate: (section: 'scan' | 'materials') => void;
    onComplete: () => void;
}

function indexedMp4(file: AssetSet['files'][number]) {
    return !!file.fileId && file.sizeBytes > 0 && /\.mp4$/i.test(file.relativePath);
}

export function ResourceVideoForm({ candidateId, assets, adSets, actions, onNavigate, onComplete }: VideoProps) {
    const { t } = useTranslation();
    const storageKey = `resource-video:${assets.assetSetId}`;
    const [taskId, setTaskId] = useState(() => sessionStorage.getItem(storageKey));
    const [failure, setFailure] = useState<string>();
    const [offline, setOffline] = useState(false);
    const [source] = assets.files;
    const canProcess = assets.kind === 'CLEANED' && assets.files.length === 1 && source.role === 'FILE' && indexedMp4(source);
    const clips = adSets.flatMap(set => set.files.filter(file => file.role === 'AD_INSERT' && indexedMp4(file))
        .map(file => ({ ...file, version: set.version })));

    function receive(task: VideoTask) {
        setOffline(false);
        if (task.state === 'QUEUED' || task.state === 'RUNNING') {
            setTaskId(task.processingTaskId);
            sessionStorage.setItem(storageKey, task.processingTaskId);
            return;
        }
        sessionStorage.removeItem(storageKey);
        setTaskId(null);
        if (task.state === 'READY' && task.outputAssetSetId) onComplete();
        else setFailure(task.lastErrorCode || task.state);
    }

    useEffect(() => {
        if (!taskId) return;
        const controller = new AbortController();
        const { signal } = controller;
        let timer: number;
        async function poll(id: string) {
            try {
                const task = await processingApi.videoStatus(id, signal);
                if (signal.aborted) return;
                receive(task);
                if (task.state === 'QUEUED' || task.state === 'RUNNING') timer = window.setTimeout(() => void poll(id), 2000);
            } catch (error) {
                if (signal.aborted) return;
                if (error instanceof ApiActionError && error.status === 404) {
                    sessionStorage.removeItem(storageKey);
                    setTaskId(null);
                    setFailure('TASK_NOT_FOUND');
                    return;
                }
                setOffline(true);
                timer = window.setTimeout(() => void poll(id), 5000);
            }
        }
        void poll(taskId);
        return () => { controller.abort(); window.clearTimeout(timer); };
    }, [taskId, storageKey]);

    if (taskId) return <div className="rp-stack">
        <p className="op-actions" role="status"><IndeterminateSpinner size="sm" label={t('resourceReview.loading')} />
            {t(offline ? 'resourceReview.processing.reconnecting' : 'resourceReview.processing.pending')}</p>
        <div className="rp-footer"><Button variant="destructive-outline" onClick={() => actions.run(async () => {
            receive(await processingApi.cancelVideo(taskId));
        })}>{t('resourceReview.processing.cancelVideo')}</Button></div>
    </div>;
    return <section className="rp-stack">
        <p className="op-help">{t('resourceReview.processing.videoHelp')}</p>
        {failure && <p role="alert" className="resource-distribution-error">
            {t(failure === 'CANCELLED' ? 'resourceReview.processing.cancelled' : 'resourceReview.processing.videoFailed', { code: failure })}
        </p>}
        {assets.kind === 'ORIGINAL' && <div className="rp-footer">
            <span className="op-help">{t('resourceReview.processing.cleanFirst')}</span>
            <Button onClick={() => onNavigate('scan')}>{t('resourceReview.processing.scan')}</Button>
        </div>}
        {canProcess && (!clips.length ? <div className="rp-footer">
            <span className="op-help">{t('resourceReview.processing.registerFirst')}</span>
            <Button onClick={() => onNavigate('materials')}>{t('resourceReview.processing.materials')}</Button>
        </div> : <form className="rp-stack" onSubmit={event => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            setFailure(undefined);
            actions.run(async () => {
                receive(await processingApi.composeVideo(candidateId, assets.assetSetId, String(data.get('clip')), Number(data.get('seconds'))));
            });
        }}>
            <strong><bdi>{source.relativePath}</bdi></strong>
            <label className="op-field">{t('resourceReview.processing.clip')}
                <select name="clip" className="op-input" required defaultValue="">
                    <option value="" disabled>{t('resourceReview.processing.clip')}</option>
                    {clips.map(clip => <option key={clip.assetId} value={clip.assetId} disabled={source.sizeBytes + clip.sizeBytes > 64 * 1024 * 1024}>
                        v{clip.version} · {clip.relativePath}
                    </option>)}
                </select>
            </label>
            <label className="op-field">{t('resourceReview.processing.seconds')}
                <input className="op-input" type="number" min="0.001" max="119.999" step="0.001" name="seconds" required />
            </label>
            <p className="resource-queue-warning">{t('resourceReview.processing.versionWarning')}</p>
            <div className="rp-footer"><Button type="submit">{t('resourceReview.processing.compose')}</Button></div>
        </form>)}
    </section>;
}
