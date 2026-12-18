import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiActionError } from '../../services/apiActionError';
import {
    brandAssetsApi,
    BRAND_ASSET_TEXT_ROLES,
    type BrandAsset,
    type BrandAssetRole,
    type BrandAssetVersionInput,
    type DisclaimerPreview,
} from '../../services/resourceBrandAssetsApi';
import { Button } from '../ui/Button';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { Eye, Package, RefreshCw } from '../ui/icons';
import { dateOf } from './resourceCandidateFormat';

const roles: BrandAssetRole[] = ['AD_IMAGE', 'AD_VIDEO', 'AD_TEXT', 'DISCLAIMER', 'LOGO'];

/** 后端文案优先：失败时原样展示后端返回的 error，不臆造成功/失败结论。 */
function describeFailure(cause: unknown, fallback: string): string {
    if (cause instanceof ApiActionError) return cause.code ? `${cause.message}（${cause.code}）` : cause.message;
    if (cause instanceof Error && cause.message) return cause.message;
    return fallback;
}

export function BrandAssetsPanel() {
    const { t } = useTranslation();
    const [assets, setAssets] = useState<BrandAsset[]>([]);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [listError, setListError] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    const [assetKey, setAssetKey] = useState('');
    const [role, setRole] = useState<BrandAssetRole>('DISCLAIMER');
    const [language, setLanguage] = useState('zh-CN');
    const [title, setTitle] = useState('');
    const [contentTemplate, setContentTemplate] = useState('');
    const [fileId, setFileId] = useState('');
    const [enableVersion, setEnableVersion] = useState(false);

    const [siteName, setSiteName] = useState('');
    const [contactChannel, setContactChannel] = useState('');
    const [siteKey, setSiteKey] = useState('');
    const [configMissing, setConfigMissing] = useState(false);

    const [preview, setPreview] = useState<DisclaimerPreview | null>(null);
    const [previewError, setPreviewError] = useState<string | null>(null);
    const [previewBusy, setPreviewBusy] = useState(false);

    const textRole = BRAND_ASSET_TEXT_ROLES.includes(role);

    const applyConfig = (config: { siteName: string; contactChannel: string; siteKey: string } | null) => {
        if (!config) {
            setConfigMissing(true);
            return;
        }
        setConfigMissing(false);
        setSiteName(config.siteName);
        setContactChannel(config.contactChannel);
        setSiteKey(config.siteKey);
    };

    const load = (signal?: AbortSignal) => Promise.all([
        brandAssetsApi.listBrandAssets({}, signal),
        brandAssetsApi.getDisclaimerSiteConfig(signal),
    ]);

    useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        void load(controller.signal).then(([list, site]) => {
            if (controller.signal.aborted) return;
            setAssets(list.assets);
            applyConfig(site.config);
            setLoading(false);
        }).catch(cause => {
            if (controller.signal.aborted) return;
            setListError(describeFailure(cause, t('resourceReview.brandAssets.loadError')));
            setLoading(false);
        });
        return () => controller.abort();
    }, [t]);

    const groups = useMemo(() => {
        const map = new Map<string, BrandAsset[]>();
        for (const asset of assets) {
            const versions = map.get(asset.assetKey) ?? [];
            versions.push(asset);
            map.set(asset.assetKey, versions);
        }
        return [...map.entries()].map(([key, versions]) => [key, [...versions].sort((left, right) => right.version - left.version)] as const);
    }, [assets]);

    const refresh = () => {
        setLoading(true);
        setListError(null);
        void load().then(([list, site]) => {
            setAssets(list.assets);
            applyConfig(site.config);
            setLoading(false);
        }).catch(cause => {
            setListError(describeFailure(cause, t('resourceReview.brandAssets.loadError')));
            setLoading(false);
        });
    };

    const createVersion = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setActionError(null);
        setNotice(null);
        setBusy(true);
        const body: BrandAssetVersionInput = {
            assetKey: assetKey.trim(),
            role,
            language: language.trim() || 'zh-CN',
            title: title.trim() || undefined,
            enabled: enableVersion,
        };
        if (textRole) body.contentTemplate = contentTemplate;
        else body.fileId = fileId.trim();
        void brandAssetsApi.createBrandAssetVersion(body).then(result => {
            setAssets(current => [...current, result.asset]
                .sort((left, right) => left.assetKey === right.assetKey ? right.version - left.version : left.assetKey.localeCompare(right.assetKey)));
            setNotice(t('resourceReview.brandAssets.created', { version: result.asset.version }));
            setContentTemplate('');
            setFileId('');
            setTitle('');
            setEnableVersion(false);
        }).catch(cause => {
            setActionError(describeFailure(cause, t('resourceReview.brandAssets.failed')));
        }).finally(() => {
            setBusy(false);
        });
    };

    const setEnabled = (asset: BrandAsset, enable: boolean) => {
        setActionError(null);
        setNotice(null);
        setBusy(true);
        const request = enable ? brandAssetsApi.enableBrandAsset(asset.id) : brandAssetsApi.disableBrandAsset(asset.id);
        void request.then(result => {
            setAssets(current => current.map(item => {
                if (item.id === result.asset.id) return result.asset;
                if (enable && item.assetKey === result.asset.assetKey && item.enabled) return { ...item, enabled: false };
                return item;
            }));
            setNotice(t(enable ? 'resourceReview.brandAssets.enabledNotice' : 'resourceReview.brandAssets.disabledNotice',
                { version: result.asset.version }));
        }).catch(cause => {
            setActionError(describeFailure(cause, t('resourceReview.brandAssets.failed')));
        }).finally(() => {
            setBusy(false);
        });
    };

    const saveSiteConfig = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setActionError(null);
        setNotice(null);
        setBusy(true);
        void brandAssetsApi.setDisclaimerSiteConfig({
            siteName: siteName.trim(),
            contactChannel: contactChannel.trim(),
            siteKey: siteKey.trim() || undefined,
        }).then(result => {
            applyConfig(result.config);
            setNotice(t('resourceReview.brandAssets.configSaved'));
        }).catch(cause => {
            setActionError(describeFailure(cause, t('resourceReview.brandAssets.failed')));
        }).finally(() => {
            setBusy(false);
        });
    };

    const runPreview = (asset: BrandAsset) => {
        setPreview(null);
        setPreviewError(null);
        setPreviewBusy(true);
        void brandAssetsApi.previewDisclaimer({ brandAssetId: asset.id }).then(result => {
            setPreview(result);
        }).catch(cause => {
            setPreviewError(describeFailure(cause, t('resourceReview.brandAssets.failed')));
        }).finally(() => {
            setPreviewBusy(false);
        });
    };

    const roleLabel = (value: BrandAssetRole) => t(`resourceReview.brandAssets.role_${value}`);
    const effectiveWindow = (asset: BrandAsset) => {
        if (!asset.effectiveFrom && !asset.effectiveUntil) return t('resourceReview.brandAssets.effectiveUnset');
        return `${asset.effectiveFrom ? dateOf(asset.effectiveFrom, t('resourceReview.brandAssets.effectiveUnset')) : '—'} → ${asset.effectiveUntil ? dateOf(asset.effectiveUntil, t('resourceReview.brandAssets.effectiveUnset')) : '—'}`;
    };

    return <section className="tv-panel op-panel" aria-labelledby="brand-assets-title">
        <div className="op-section-heading">
            <div>
                <h2 id="brand-assets-title"><Package className="h-4 w-4" />{t('resourceReview.brandAssets.title')}</h2>
                <p>{t('resourceReview.brandAssets.intro')}</p>
            </div>
            <div className="op-actions">
                <Button variant="outline" size="sm" className="op-action" disabled={loading || busy} onClick={refresh}>
                    <RefreshCw className="h-4 w-4" />{t('resourceReview.actions.refresh')}
                </Button>
            </div>
        </div>

        {notice && <p role="status" className="op-notice op-notice--success">{notice}</p>}
        {actionError && <p role="alert" className="resource-distribution-error">{actionError}</p>}
        {listError && <p role="alert" className="op-notice op-notice--danger">{listError}</p>}

        <form className="op-panel" onSubmit={createVersion}>
            <div className="op-section-heading">
                <div>
                    <h3>{t('resourceReview.brandAssets.createTitle')}</h3>
                    <p>{t('resourceReview.brandAssets.createHint')}</p>
                </div>
            </div>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{t('resourceReview.brandAssets.key')}
                    <input className="op-input" required value={assetKey} onChange={event => setAssetKey(event.target.value)}
                        placeholder={t('resourceReview.brandAssets.keyPlaceholder')} />
                </label>
                <label className="op-field">{t('resourceReview.brandAssets.role')}
                    <select className="op-input" value={role} onChange={event => setRole(event.target.value as BrandAssetRole)}>
                        {roles.map(value => <option key={value} value={value}>{roleLabel(value)}</option>)}
                    </select>
                </label>
                <label className="op-field">{t('resourceReview.brandAssets.language')}
                    <input className="op-input" value={language} onChange={event => setLanguage(event.target.value)}
                        placeholder={t('resourceReview.brandAssets.languagePlaceholder')} />
                </label>
                <label className="op-field">{t('resourceReview.brandAssets.assetTitle')}
                    <input className="op-input" value={title} onChange={event => setTitle(event.target.value)} />
                </label>
            </div>
            <p className="op-help">{t('resourceReview.brandAssets.keyHint')}</p>
            {textRole ? <>
                <label className="op-field">{t('resourceReview.brandAssets.template')}
                    <textarea className="op-input" rows={5} required value={contentTemplate}
                        onChange={event => setContentTemplate(event.target.value)} />
                </label>
                <p className="op-help">{t('resourceReview.brandAssets.templateHint')}</p>
            </> : <>
                <label className="op-field">{t('resourceReview.brandAssets.fileId')}
                    <input className="op-input" required value={fileId} onChange={event => setFileId(event.target.value)} />
                </label>
                <p className="op-help">{t('resourceReview.brandAssets.fileIdHint')}</p>
            </>}
            <label className="op-field">
                <span><input type="checkbox" checked={enableVersion} onChange={event => setEnableVersion(event.target.checked)} />
                    {t('resourceReview.brandAssets.enabled')}</span>
            </label>
            <div className="op-actions">
                <Button type="submit" disabled={busy}>{t('resourceReview.brandAssets.create')}</Button>
            </div>
        </form>

        <div className="op-section-heading">
            <div>
                <h3>{t('resourceReview.brandAssets.siteConfigTitle')}</h3>
                <p>{t('resourceReview.brandAssets.siteConfigIntro')}</p>
            </div>
        </div>
        {configMissing && <p role="alert" className="resource-distribution-error">{t('resourceReview.brandAssets.siteConfigMissing')}</p>}
        <form className="op-panel" onSubmit={saveSiteConfig}>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{t('resourceReview.brandAssets.siteName')}
                    <input className="op-input" required value={siteName} onChange={event => setSiteName(event.target.value)} />
                </label>
                <label className="op-field">{t('resourceReview.brandAssets.contactChannel')}
                    <input className="op-input" required value={contactChannel} onChange={event => setContactChannel(event.target.value)} />
                </label>
                <label className="op-field">{t('resourceReview.brandAssets.siteKey')}
                    <input className="op-input" value={siteKey} onChange={event => setSiteKey(event.target.value)} />
                </label>
            </div>
            <p className="op-help">{t('resourceReview.brandAssets.siteKeyHint')}</p>
            <div className="op-actions">
                <Button type="submit" disabled={busy}>{t('resourceReview.brandAssets.saveConfig')}</Button>
            </div>
        </form>

        <div className="op-section-heading">
            <div>
                <h3>{t('resourceReview.brandAssets.versions')}</h3>
                <p>{t('resourceReview.brandAssets.versionsHint')}</p>
            </div>
        </div>
        {loading ? <div className="op-empty op-empty--compact">
            <IndeterminateSpinner label={t('resourceReview.brandAssets.loading')} size="md" />
        </div> : groups.length === 0 ? <div className="op-empty op-empty--compact">
            <Package className="h-7 w-7" /><p>{t('resourceReview.brandAssets.empty')}</p>
        </div> : groups.map(([key, versions]) => <div key={key}>
            <div className="op-section-heading">
                <div><h3>{key}</h3></div>
            </div>
            <div className="op-table-scroll">
                <table className="op-table">
                    <thead><tr>
                        <th scope="col">{t('resourceReview.brandAssets.versionColumn')}</th>
                        <th scope="col">{t('resourceReview.brandAssets.role')}</th>
                        <th scope="col">{t('resourceReview.brandAssets.language')}</th>
                        <th scope="col">{t('resourceReview.brandAssets.effectiveWindow')}</th>
                        <th scope="col">{t('resourceReview.brandAssets.sha256')}</th>
                        <th scope="col">{t('resourceReview.brandAssets.actions')}</th>
                    </tr></thead>
                    <tbody>{versions.map(asset => {
                        const enabledSibling = versions.some(other => other.id !== asset.id && other.enabled);
                        return <tr key={asset.id}>
                            <td>
                                <strong>{t('resourceReview.brandAssets.version', { version: asset.version })}</strong>
                                {asset.enabled
                                    ? <span className="op-badge op-badge--success">{t('resourceReview.brandAssets.enabledState')}</span>
                                    : <span className="op-badge">{t('resourceReview.brandAssets.disabledState')}</span>}
                                {asset.title && <div className="op-cell-meta">{asset.title}</div>}
                            </td>
                            <td>{roleLabel(asset.role)}</td>
                            <td>{asset.language}</td>
                            <td>{effectiveWindow(asset)}</td>
                            <td><code>{asset.sha256 ? asset.sha256.slice(0, 12) : '—'}</code></td>
                            <td>
                                <div className="op-actions">
                                    <Button size="sm" variant="outline" disabled={busy || asset.enabled || enabledSibling}
                                        title={enabledSibling ? t('resourceReview.brandAssets.enabledSiblingHint') : undefined}
                                        onClick={() => setEnabled(asset, true)}>
                                        {t('resourceReview.brandAssets.enable')}</Button>
                                    <Button size="sm" variant="outline" disabled={busy || !asset.enabled}
                                        onClick={() => setEnabled(asset, false)}>
                                        {t('resourceReview.brandAssets.disable')}</Button>
                                    {asset.role === 'DISCLAIMER' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => runPreview(asset)}>
                                        <Eye className="h-4 w-4" />{t('resourceReview.brandAssets.preview')}</Button>}
                                </div>
                            </td>
                        </tr>;
                    })}</tbody>
                </table>
            </div>
        </div>)}

        {previewBusy && <div className="op-empty op-empty--compact">
            <IndeterminateSpinner label={t('resourceReview.brandAssets.loading')} size="sm" />
        </div>}
        {previewError && <p role="alert" className="resource-distribution-error">{previewError}</p>}
        {preview && <div className="resource-candidate-context">
            <h4>{t('resourceReview.brandAssets.previewTitle')}</h4>
            <p>{t('resourceReview.brandAssets.previewVersion', { version: preview.version })}</p>
            <pre>{preview.content}</pre>
            <p className="op-help">{t('resourceReview.brandAssets.previewSha256', { sha256: preview.sha256 })}</p>
            <p className="op-help">{t('resourceReview.brandAssets.previewSize', { size: preview.sizeBytes })}</p>
            <p className="op-help">{t('resourceReview.brandAssets.previewPlaceholders', { placeholders: preview.placeholders.join(', ') || '—' })}</p>
        </div>}
    </section>;
}
