import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ResourceCandidate } from '../../services/resourceApi';
import { Button } from '../ui/Button';
import { Copy, ExternalLink } from '../ui/icons';
import { collectedShares, type CollectedShare } from './candidateSourceTools';

export function CandidateSourceCounts({ candidate }: { candidate: ResourceCandidate }) {
    const { t } = useTranslation();
    const shares = useMemo(() => collectedShares(candidate), [candidate]);
    if (!shares.length) return null;
    return <>
        {(['quark', 'baidu'] as const).map(provider => {
            const total = shares.filter(share => share.provider === provider).length;
            return total ? <span key={provider} className="op-badge op-badge--info">
                {t('resourceReview.collected.count', { provider: t(`resourceReview.distribution.${provider}`), total })}
            </span> : null;
        })}
    </>;
}

function ShareRow({ share }: { share: CollectedShare }) {
    const { t } = useTranslation();
    const [notice, setNotice] = useState<'linkCopied' | 'codeCopied' | 'copyFailed' | null>(null);
    const copy = async (value: string, success: 'linkCopied' | 'codeCopied') => {
        try {
            await navigator.clipboard.writeText(value);
            setNotice(success);
        } catch {
            setNotice('copyFailed');
        }
    };
    const { provider, url, code, conflict } = share;
    return <li>
        <strong>{t(`resourceReview.distribution.${provider}`)}</strong>
        <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
            {url} <ExternalLink className="inline h-4 w-4" aria-hidden="true" />
        </a>
        <div className="op-actions">
            <Button type="button" size="sm" variant="outline" onClick={() => void copy(url, 'linkCopied')}>
                <Copy className="h-4 w-4" />{t('resourceReview.collected.copyLink')}
            </Button>
            {code && <Button type="button" size="sm" variant="outline" onClick={() => void copy(code, 'codeCopied')}>
                <Copy className="h-4 w-4" />{t('resourceReview.collected.copyCode', { code })}
            </Button>}
        </div>
        {conflict && <p className="resource-distribution-error">{t('resourceReview.collected.conflict')}</p>}
        {notice && <p role="status" className={notice === 'copyFailed' ? 'resource-distribution-error' : 'op-help'}>
            {t(`resourceReview.collected.${notice}`)}
        </p>}
    </li>;
}

export function CandidateSources({ candidate }: { candidate: ResourceCandidate }) {
    const { t } = useTranslation();
    const shares = useMemo(() => collectedShares(candidate), [candidate]);
    return <section className="resource-collected">
        <h4>{t('resourceReview.collected.title')}</h4>
        <p className="op-help">{t(shares.length ? 'resourceReview.collected.help' : 'resourceReview.collected.none')}</p>
        {shares.length > 0 && <ul>{shares.map(share => <ShareRow key={share.url} share={share} />)}</ul>}
    </section>;
}
