import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatBytes } from '../../services/formatBytes';
import { fileApi } from '../../services/api';
import type { ResourceCandidate } from '../../services/resourceApi';
import { processingApi, type LocalFile } from '../../services/resourceProcessingApi';
import { Button } from '../ui/Button';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { Search, X } from '../ui/icons';
import type { ProcessingActions } from './ResourceProcessingDialog';

type SelectedFile = LocalFile & { relativePath: string };
const maxBytes = 64 * 1024 * 1024;

function validPaths(files: SelectedFile[]) {
    const keys = files.map(file => file.relativePath.replaceAll('\\', '/').toUpperCase().normalize('NFC'));
    const paths = new Set(keys);
    return keys.length === paths.size && keys.every(path => {
        if (/[<>:"|?*]/.test(path) || path.split('/').some(part => !part || /[. ]$/.test(part))) return false;
        return !keys.some(other => other.startsWith(`${path}/`));
    });
}

export function AssetImporter({ candidate, purpose, actions }: {
    candidate: ResourceCandidate; purpose: 'CONTENT' | 'AD_INSERT'; actions: ProcessingActions;
}) {
    const { t } = useTranslation();
    const [query, setQuery] = useState('');
    const [filter, setFilter] = useState({ search: '', offset: 0 });
    const [page, setPage] = useState<{ items: LocalFile[]; hasMore: boolean } | null>();
    const [selected, setSelected] = useState<SelectedFile[]>([]);
    const picker = useRef<HTMLInputElement>(null);
    const [uploadNotice, setUploadNotice] = useState('');
    const total = selected.reduce((sum, file) => sum + file.sizeBytes, 0);
    const valid = validPaths(selected);
    const remove = (fileId: string) => setSelected(selected.filter(file => file.fileId !== fileId));

    function upload(files: File[]) {
        if (!files.length) return;
        if (selected.length + files.length > 100 || files.reduce((sum, file) => sum + file.size, total) > maxBytes) {
            setUploadNotice(t('resourceReview.processing.uploadLimit'));
            return;
        }
        actions.run(async () => {
            try {
                for (const [index, file] of files.entries()) {
                    setUploadNotice(t('resourceReview.processing.uploading', { index: index + 1, total: files.length }));
                    const result = await fileApi.uploadFile(file, `resources/${candidate.id}/${purpose}`, undefined, undefined,
                        { provider: 'local', accountId: null });
                    const stored = result.file;
                    if (!result.success || !stored?.id) throw new Error('Upload failed');
                    setSelected(previous => previous.some(item => item.fileId === stored.id) ? previous : [...previous, {
                        fileId: stored.id, name: stored.name, sizeBytes: Number(stored.size), relativePath: file.name,
                    }]);
                }
            } finally {
                setUploadNotice('');
                setFilter(previous => ({ ...previous, offset: 0 }));
            }
        });
    }

    useEffect(() => {
        const controller = new AbortController();
        setPage(undefined);
        void processingApi.files(filter.search, filter.offset, controller.signal).then(result => {
            if (!controller.signal.aborted) setPage(result);
        }).catch(() => { if (!controller.signal.aborted) setPage(null); });
        return () => controller.abort();
    }, [filter]);

    return <section className="rp-stack">
        <div className="rp-footer">
            <p className="op-help">{t(purpose === 'CONTENT' ? 'resourceReview.processing.importHelp' : 'resourceReview.processing.materialHelp')}</p>
            <input type="file" hidden multiple ref={picker} onChange={event => {
                upload(Array.from(event.target.files ?? []));
                event.target.value = '';
            }} />
            <Button type="button" variant="outline" onClick={() => picker.current?.click()}>{t('resourceReview.processing.upload')}</Button>
        </div>
        {uploadNotice && <p role="status" className="op-help">{uploadNotice}</p>}
        <form className="rp-search" onSubmit={event => { event.preventDefault(); setFilter({ search: query.trim(), offset: 0 }); }}>
            <input type="search" className="op-input" aria-label={t('resourceReview.processing.search')} placeholder={t('resourceReview.processing.search')}
                value={query} onChange={event => setQuery(event.target.value)} />
            <Button type="submit" variant="outline"><Search className="h-4 w-4" />{t('resourceReview.actions.search')}</Button>
        </form>
        {page === undefined ? <IndeterminateSpinner label={t('resourceReview.loading')} />
            : !page ? <p className="resource-distribution-error" role="alert">{t('resourceReview.processing.loadError')}</p>
            : !page.items.length ? <p className="op-help">{t('resourceReview.processing.noFiles')}</p>
            : <div className="rp-list rp-list-short">{page.items.map(file => {
                const checked = selected.some(item => item.fileId === file.fileId);
                return <label key={file.fileId} className="rp-row">
                    <input type="checkbox" checked={checked} disabled={!checked && (selected.length >= 100 || total + file.sizeBytes > maxBytes)}
                        onChange={() => checked ? remove(file.fileId) : setSelected([...selected, { ...file, relativePath: file.name }])} />
                    <bdi>{file.name}</bdi><small>{formatBytes(file.sizeBytes)}</small>
                </label>;
            })}</div>}
        {(filter.offset > 0 || page?.hasMore) && <div className="op-actions">
            <Button variant="outline" size="sm" disabled={!filter.offset || page === undefined}
                onClick={() => setFilter({ ...filter, offset: filter.offset - 30 })}>{t('resourceReview.processing.previous')}</Button>
            <Button variant="outline" size="sm" disabled={!page?.hasMore}
                onClick={() => setFilter({ ...filter, offset: filter.offset + 30 })}>{t('resourceReview.processing.next')}</Button>
        </div>}
        {selected.length > 0 && <>
            <p className="op-help">{t('resourceReview.processing.pathHelp')}</p>
            <div className="rp-list rp-list-short">{selected.map(file => <div key={file.fileId} className="rp-row">
                <label className="op-field">{file.name}
                    <input className="op-input" required maxLength={2048} value={file.relativePath}
                        onChange={event => setSelected(selected.map(item => item.fileId === file.fileId
                            ? { ...item, relativePath: event.target.value } : item))} />
                </label>
                <Button size="icon" variant="ghost" aria-label={t('resourceReview.processing.remove', { name: file.name })}
                    onClick={() => remove(file.fileId)}><X className="h-4 w-4" /></Button>
            </div>)}</div>
            {!valid && <p role="alert" className="resource-distribution-error">{t('resourceReview.processing.invalidPaths')}</p>}
        </>}
        <div className="rp-footer">
            <span className="op-help">{selected.length} / 100 · {formatBytes(total)} / 64 MiB</span>
            <Button disabled={!valid || !selected.length} onClick={() => actions.run(async () => {
                const result = await processingApi.importFiles(candidate, purpose, selected);
                actions.updated(result.version, purpose);
            })}>{t(purpose === 'CONTENT' ? 'resourceReview.processing.import' : 'resourceReview.processing.register')}</Button>
        </div>
    </section>;
}
