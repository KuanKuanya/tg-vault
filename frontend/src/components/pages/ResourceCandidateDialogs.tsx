import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ResourceCandidate, ResourceCandidateUpdate } from '../../services/resourceApi';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { X } from '../ui/icons';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { CandidateSources } from './CandidateSources';
import { cleanCandidateText } from './candidateSourceTools';
import { confidenceOf, dateOf } from './resourceCandidateFormat';

interface DialogProps {
    candidate: ResourceCandidate;
    busy: boolean;
    error: string | null;
    onClose: () => void;
}

interface EditorProps extends DialogProps {
    source: string;
    onSave: (input: ResourceCandidateUpdate) => void;
}

export function CandidateEditor({ candidate, source, busy, error, onClose, onSave }: EditorProps) {
    const { t } = useTranslation();
    const [draft, setDraft] = useState({
        title: candidate.title || '',
        description: candidate.description || candidate.summary || '',
        category: candidate.category || '',
        tags: (candidate.tags || []).join(', '),
        version: candidate.version || '',
        platform: candidate.platform || '',
    });
    const [beforeCleanup, setBeforeCleanup] = useState<Pick<typeof draft, 'title' | 'description'> | null>(null);
    const cleaned = {
        title: cleanCandidateText(draft.title) || draft.title,
        description: cleanCandidateText(draft.description),
    };
    const changed = cleaned.title !== draft.title || cleaned.description !== draft.description;
    const toggleCleanup = () => {
        setDraft({ ...draft, ...(beforeCleanup ?? cleaned) });
        setBeforeCleanup(beforeCleanup ? null : { title: draft.title, description: draft.description });
    };
    const raw = candidate.rawContent;
    const payload = raw?.payload && Object.keys(raw.payload).length ? JSON.stringify(raw.payload, null, 2) : '—';
    const save = () => onSave({
        ...draft,
        status: candidate.status,
        expectedReviewVersion: candidate.reviewVersion,
        tags: draft.tags.split(',').map(tag => tag.trim()).filter(Boolean),
        resourceType: candidate.resourceType || undefined,
        releaseYear: candidate.releaseYear == null ? null : Number(candidate.releaseYear),
    });
    const input = (field: Exclude<keyof typeof draft, 'description'>) => (
        <label key={field} className="op-field">
            <span>{t(`resourceReview.fields.${field}`)}</span>
            <input className="tv-field op-input" value={draft[field]} disabled={busy}
                onChange={event => {
                    if (field === 'title') setBeforeCleanup(null);
                    setDraft({ ...draft, [field]: event.target.value });
                }} />
        </label>
    );
    return (
        <Dialog open onClose={onClose} closeOnEscape={!busy} closeOnBackdrop={!busy}
            labelledBy="resource-candidate-editor-title" className="resource-candidate-dialog">
            <div className="tv-modal-header">
                <div className="tv-modal-heading">
                    <h2 id="resource-candidate-editor-title" className="tv-modal-title">{t('resourceReview.editor.title')}</h2>
                    <p className="tv-modal-description">{candidate.id}</p>
                </div>
                <Button variant="ghost" size="icon" onClick={onClose} disabled={busy} aria-label={t('resourceReview.actions.close')}>
                    <X className="h-5 w-5" />
                </Button>
            </div>
            <div className="tv-modal-body resource-candidate-editor-layout">
                <section className="resource-candidate-context">
                    <h3>{t('resourceReview.editor.sourceTitle')}</h3>
                    <dl>
                        <div><dt>{t('resourceReview.editor.source')}</dt><dd>{source}</dd></div>
                        <div><dt>{t('resourceReview.editor.capturedAt')}</dt><dd>{dateOf(raw?.capturedAt, t('resourceReview.timeUnknown'))}</dd></div>
                        <div><dt>{t('resourceReview.editor.confidence')}</dt><dd>{confidenceOf(candidate.confidence, t('resourceReview.unknown'))}</dd></div>
                    </dl>
                    <CandidateSources candidate={candidate} />
                    <h4>{t('resourceReview.editor.rawContent')}</h4>
                    <pre>{raw?.body || raw?.title || t('resourceReview.noRawContent')}</pre>
                    <details className="resource-candidate-raw">
                        <summary>{t('resourceReview.editor.payload')}</summary>
                        <pre>{payload}</pre>
                    </details>
                </section>
                <section className="resource-candidate-form">
                    {input('title')}
                    <label className="op-field">
                        <span>{t('resourceReview.fields.description')}</span>
                        <textarea className="tv-field op-input" rows={5} value={draft.description} disabled={busy}
                            onChange={event => {
                                setBeforeCleanup(null);
                                setDraft({ ...draft, description: event.target.value });
                            }} />
                    </label>
                    <details className="resource-candidate-raw resource-copy-cleanup">
                        <summary>{t('resourceReview.copyCleanup.preview')}</summary>
                        <p>{t('resourceReview.copyCleanup.help')}</p>
                        {beforeCleanup ? <p role="status">{t('resourceReview.copyCleanup.applied')}</p> : changed ? <>
                            <strong>{cleaned.title}</strong>
                            <p>{cleaned.description || t('resourceReview.copyCleanup.empty')}</p>
                        </> : <p>{t('resourceReview.copyCleanup.noChange')}</p>}
                        {(beforeCleanup || changed) && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={toggleCleanup}>
                            {t(beforeCleanup ? 'resourceReview.copyCleanup.undo' : 'resourceReview.copyCleanup.apply')}
                        </Button>}
                    </details>
                    <div className="resource-candidate-form-grid">
                        {input('category')}{input('version')}{input('platform')}{input('tags')}
                    </div>
                    {error && <p role="alert" className="resource-distribution-error">{error}</p>}
                </section>
            </div>
            <div className="tv-modal-footer">
                <Button variant="outline" className="tv-modal-action" onClick={onClose} disabled={busy}>{t('resourceReview.actions.cancel')}</Button>
                <Button className="tv-modal-action" onClick={save} disabled={busy || !draft.title.trim()}>
                    {busy && <IndeterminateSpinner label={t('resourceReview.saving')} size="sm" />}
                    {t('resourceReview.actions.save')}
                </Button>
            </div>
        </Dialog>
    );
}

export function CandidateRejectDialog({ candidate, busy, error, onClose, onReject }: DialogProps & { onReject: (reason?: string) => void }) {
    const { t } = useTranslation();
    const [reason, setReason] = useState('');
    return (
        <Dialog open onClose={onClose} closeOnEscape={!busy} closeOnBackdrop={!busy}
            labelledBy="resource-candidate-reject-title" className="max-w-md">
            <div className="tv-modal-header">
                <div className="tv-modal-heading">
                    <h2 id="resource-candidate-reject-title" className="tv-modal-title">{t('resourceReview.reject.title')}</h2>
                    <p className="tv-modal-description">{candidate.title || t('resourceReview.untitled')}</p>
                </div>
                <Button variant="ghost" size="icon" onClick={onClose} disabled={busy} aria-label={t('resourceReview.actions.close')}>
                    <X className="h-5 w-5" />
                </Button>
            </div>
            <div className="tv-modal-body resource-candidate-form">
                <label className="op-field">
                    <span>{t('resourceReview.reject.reason')}</span>
                    <textarea className="tv-field op-input" rows={4} value={reason} disabled={busy}
                        onChange={event => setReason(event.target.value)} placeholder={t('resourceReview.reject.placeholder')} />
                </label>
                {error && <p role="alert" className="resource-distribution-error">{error}</p>}
            </div>
            <div className="tv-modal-footer">
                <Button variant="outline" className="tv-modal-action" onClick={onClose} disabled={busy}>{t('resourceReview.actions.cancel')}</Button>
                <Button variant="destructive" className="tv-modal-action" onClick={() => onReject(reason.trim() || undefined)} disabled={busy}>
                    {busy && <IndeterminateSpinner label={t('resourceReview.rejecting')} size="sm" />}
                    {t('resourceReview.actions.confirmReject')}
                </Button>
            </div>
        </Dialog>
    );
}
