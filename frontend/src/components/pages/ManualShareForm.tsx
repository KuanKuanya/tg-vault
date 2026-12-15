import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ResourceCandidate } from '../../services/resourceApi';
import { processingApi, type AssetInventory, type AssetSet } from '../../services/resourceProcessingApi';
import { Button } from '../ui/Button';
import type { ProcessingActions } from './ResourceProcessingDialog';

interface AssetProps {
    candidate: ResourceCandidate;
    assets: AssetSet;
    actions: ProcessingActions;
}

const domains = { baidu: 'pan.baidu.com', quark: 'pan.quark.cn' };
const providers = ['baidu', 'quark'] as const;

export function DownloadAssets({ candidate, assets, actions }: AssetProps) {
    const { t } = useTranslation();
    return <Button type="button" variant="outline" onClick={() => actions.run(() => processingApi.download(candidate.id, assets))}>
        {t('resourceReview.processing.download')}
    </Button>;
}

export function ManualShareForm({ candidate, assets, actions, registration, onSaved }: AssetProps & {
    registration: AssetInventory['manualShares']; onSaved: (withdrawn: boolean) => void;
}) {
    const { t } = useTranslation();
    const [withdraw, setWithdraw] = useState(false);
    const [confirmed, setConfirmed] = useState(false);
    const [fields, setFields] = useState(() => providers.map(provider => {
        const share = registration?.shares.find(item => item.provider === provider);
        return { provider, url: share?.url ?? '', extractionCode: share?.extractionCode ?? '' };
    }));
    const update = (provider: string, change: { url?: string; extractionCode?: string }) => {
        setConfirmed(false);
        setFields(previous => previous.map(field => field.provider === provider ? { ...field, ...change } : field));
    };
    if (assets.kind === 'ORIGINAL') return <p className="op-help">{t('resourceReview.processing.cleanFirst')}</p>;
    const shares = fields.filter(field => field.url.trim()).map(field => ({
        url: field.url.trim(), extractionCode: field.extractionCode.trim() || undefined,
    }));
    return <form className="rp-stack" autoComplete="off" onSubmit={event => {
        event.preventDefault();
        if (!confirmed || (!withdraw && !shares.length)) return;
        actions.run(async () => {
            await processingApi.replaceShares(candidate, assets.assetSetId, registration?.revision ?? null, withdraw ? [] : shares);
            onSaved(withdraw);
        });
    }}>
        <div className="rp-footer">
            <strong className="op-help">{t('resourceReview.processing.manual')}</strong>
            <DownloadAssets candidate={candidate} assets={assets} actions={actions} />
        </div>
        <p className="op-help">{t('resourceReview.processing.manualHelp')}</p>
        {registration && <p className="resource-queue-warning">{t('resourceReview.processing.validity', {
            date: new Date(registration.expiresAt).toLocaleString(),
        })}</p>}
        {!withdraw && fields.map(({ provider, url, extractionCode }) => <div key={provider} className="rp-share">
            <label className="op-field">{t(`resourceReview.distribution.${provider}`)}
                <input className="op-input" type="url" value={url} required={!!extractionCode} maxLength={256}
                    pattern={`https://${domains[provider].replaceAll('.', '\\.')}/s/.*`}
                    placeholder={`https://${domains[provider]}/s/…`} onChange={event => update(provider, { url: event.target.value })} />
            </label>
            <label className="op-field">{t('resourceReview.processing.code')}
                <input className="op-input" value={extractionCode} maxLength={4} pattern="[A-Za-z0-9]{4}"
                    onChange={event => update(provider, { extractionCode: event.target.value })} />
            </label>
        </div>)}
        <label className="rp-row">
            <input type="checkbox" required checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
            {t(withdraw ? 'resourceReview.processing.withdrawConfirm' : 'resourceReview.processing.confirmShares')}
        </label>
        <div className="rp-footer">
            {registration && <Button type="button" variant="outline" onClick={() => { setWithdraw(!withdraw); setConfirmed(false); }}>
                {t(withdraw ? 'resourceReview.processing.cancelWithdraw' : 'resourceReview.processing.withdraw')}
            </Button>}
            <Button type="submit" disabled={!confirmed || (!withdraw && !shares.length)}>
                {t(withdraw ? 'resourceReview.processing.withdrawNow' : 'resourceReview.processing.saveShares')}
            </Button>
        </div>
    </form>;
}
