import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import fileApi from '../../services/api';
import { TELEGRAM_RESOURCE_TYPES } from '../../services/apiTypes';
import type { StorageAccount, TelegramAdFilterMode, TelegramResourceCollectionConfig, TelegramSubscription, TelegramSubscriptionConfig, TelegramSubscriptionFileFilterMode, TelegramSubscriptionFileType } from '../../services/apiTypes';
import { errorMessage } from '../../services/unknownError';
import { ApiActionError, isUnauthorizedError } from '../../services/apiActionError';
import { SubscriptionFileTypeFields } from './SubscriptionFileTypeFields';

const PROVIDERS: Record<string, string> = {
    google_drive: 'Google Drive', onedrive: 'OneDrive', s3: 'S3', aliyun_oss: 'OSS', webdav: 'WebDAV', openlist: 'OpenList',
};

const DEFAULT_RESOURCE_COLLECTION_CONFIG: TelegramResourceCollectionConfig = {
    enabled: false,
    parserProfile: 'auto',
    includeKeywords: [],
    excludeKeywords: [],
    resourceTypes: [],
    captureMedia: true,
    splitCatalogMessages: true,
    preserveUnknownLinks: true,
};

function parseKeywordList(value: string): string[] {
    return value.split(/[,，\n]/).map(item => item.trim()).filter(Boolean).slice(0, 50);
}

export function SubscriptionEditor({ target, template, onClose, onSaved, onUnauthorized }: {
    target: TelegramSubscription | null;
    template?: TelegramSubscription;
    onClose: () => void;
    onSaved: (subscription: TelegramSubscription) => Promise<void>;
    onUnauthorized?: () => void;
}) {
    const { t } = useTranslation();
    const initial = target || template;
    const [source, setSource] = useState(target?.source_original || target?.source || '');
    const [userId, setUserId] = useState(String(initial?.user_id || ''));
    const [folder, setFolder] = useState(initial?.folder_override || '');
    const [destination, setDestination] = useState(initial?.target_mode === 'fixed' ? initial.target_account_id || (initial.target_provider === 'local' ? 'local' : '') : 'follow_global');
    const [mode, setMode] = useState<TelegramAdFilterMode>(initial?.ad_filter_mode || 'off');
    const [fileFilterMode, setFileFilterMode] = useState<TelegramSubscriptionFileFilterMode>(initial?.file_filter_mode || 'all');
    const [fileFilterTypes, setFileFilterTypes] = useState<TelegramSubscriptionFileType[]>(initial?.file_filter_types || []);
    const [imageMinWidth, setImageMinWidth] = useState(initial?.image_min_width ? String(initial.image_min_width) : '');
    const [imageMinHeight, setImageMinHeight] = useState(initial?.image_min_height ? String(initial.image_min_height) : '');
    const [backfillEnabled, setBackfillEnabled] = useState(true);
    const [backfillDays, setBackfillDays] = useState('7');
    const [recipients, setRecipients] = useState<Array<{ userId: string }>>([]);
    const [accounts, setAccounts] = useState<StorageAccount[]>([]);
    const [loading, setLoading] = useState(true);
    const [optionsReady, setOptionsReady] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const lock = useRef(false);
    const [attempt, setAttempt] = useState(0);
    const [savedSubscription, setSavedSubscription] = useState<TelegramSubscription | null>(null);
    const [resourceConfig, setResourceConfig] = useState<TelegramResourceCollectionConfig>(DEFAULT_RESOURCE_COLLECTION_CONFIG);
    const [includeKeywords, setIncludeKeywords] = useState('');
    const [excludeKeywords, setExcludeKeywords] = useState('');
    const currentTarget = target || savedSubscription;
    const creating = currentTarget === null;

    useEffect(() => {
        let live = true;
        setLoading(true); setOptionsReady(false); setError(null);
        const resourcePromise = initial ? fileApi.getSubscriptionResourceCollection(initial.id) : Promise.resolve(null);
        void Promise.all([fileApi.getAccounts(), target ? Promise.resolve(null) : fileApi.getSubscriptionOptions(), resourcePromise])
            .then(([storage, options, resource]) => {
                if (!live) return;
                const nextRecipients = options?.recipients || [];
                setAccounts(storage); setRecipients(nextRecipients);
                if (!target) setUserId(current => nextRecipients.some(recipient => recipient.userId === current) ? current : nextRecipients[0]?.userId || '');
                const config = resource?.config ?? DEFAULT_RESOURCE_COLLECTION_CONFIG;
                setResourceConfig(config);
                setIncludeKeywords(config.includeKeywords.join(', '));
                setExcludeKeywords(config.excludeKeywords.join(', '));
                setOptionsReady(true);
                setLoading(false);
            }).catch(caught => {
                if (!live) return;
                if (isUnauthorizedError(caught)) onUnauthorized?.();
                setError(errorMessage(caught, t('subscriptionCenter.editor.loadFailed')));
                setLoading(false);
            });
        return () => { live = false; };
    }, [attempt, initial, target, onUnauthorized, t]);

    const account = accounts.find(item => item.id === destination);
    const destinationAvailable = destination === 'follow_global' || destination === 'local' || !!account;
    const backfillValid = !creating || !backfillEnabled || (/^\d+$/.test(backfillDays) && Number(backfillDays) >= 1 && Number(backfillDays) <= 3650);
    const imageQualityValid = (imageMinWidth === '' && imageMinHeight === '') || (/^\d+$/.test(imageMinWidth) && /^\d+$/.test(imageMinHeight) && Number(imageMinWidth) > 0 && Number(imageMinHeight) > 0);
    const ready = optionsReady && !loading && destinationAvailable && imageQualityValid && (fileFilterMode === 'all' || fileFilterTypes.length > 0)
        && backfillValid
        && (!creating || (!!source.trim() && recipients.some(recipient => recipient.userId === userId)));
    const close = () => { if (!lock.current) onClose(); };
    const save = async () => {
        if (lock.current || !ready) return;
        lock.current = true; setSaving(true); setError(null);
        const config: TelegramSubscriptionConfig = {
            folderOverride: folder.trim() || null,
            targetMode: destination === 'follow_global' ? 'follow_global' : 'fixed',
            targetProvider: destination === 'local' ? 'local' : account?.type || null,
            targetAccountId: account?.id || null,
            adFilterMode: mode,
            fileFilterMode,
            fileFilterTypes: fileFilterMode === 'all' ? [] : fileFilterTypes,
            imageMinWidth: imageMinWidth ? Number(imageMinWidth) : null,
            imageMinHeight: imageMinHeight ? Number(imageMinHeight) : null,
        };
        const resourceCollection: TelegramResourceCollectionConfig = {
            ...resourceConfig,
            includeKeywords: parseKeywordList(includeKeywords),
            excludeKeywords: parseKeywordList(excludeKeywords),
        };
        try {
            const subscription = currentTarget
                ? await fileApi.updateSubscriptionConfig(currentTarget.id, config)
                : await fileApi.createSubscription({
                    ...config, source: source.trim(), userId, createOnly: template ? true : undefined,
                    backfillDays: backfillEnabled ? Number(backfillDays) : null,
                });
            if (!currentTarget) setSavedSubscription(subscription);
            await fileApi.updateSubscriptionResourceCollection(subscription.id, resourceCollection);
            await onSaved(subscription);
        } catch (caught) {
            if (isUnauthorizedError(caught)) onUnauthorized?.();
            setError(caught instanceof ApiActionError && caught.code === 'SUBSCRIPTION_EXISTS'
                ? t('subscriptionCenter.editor.duplicateSource') : errorMessage(caught, t('subscriptionCenter.editor.saveFailed')));
        } finally { lock.current = false; setSaving(false); }
    };

    return <Dialog open onClose={close} labelledBy="subscription-editor-title" describedBy="subscription-editor-description" closeOnEscape={!saving} closeOnBackdrop={!saving} className="w-full max-w-xl">
        <form onSubmit={event => { event.preventDefault(); void save(); }}>
            <div className="tv-modal-header"><div className="tv-modal-heading">
                <h3 id="subscription-editor-title" className="tv-modal-title">{t(creating ? 'subscriptionCenter.editor.add' : 'subscriptionCenter.editor.edit')}</h3>
                <p id="subscription-editor-description" className="tv-modal-description">{creating && template ? t('subscriptionCenter.editor.templateHint', { name: template.title || template.source }) : t(creating ? 'subscriptionCenter.editor.createHint' : 'subscriptionCenter.editor.editHint')}</p>
            </div></div>
            <div className="tv-modal-body space-y-4">
                <label className="op-field"><span>{t('subscriptionCenter.editor.source')}</span><input className="tv-field op-input" value={source} onChange={event => setSource(event.target.value)} placeholder="https://t.me/channel" required readOnly={!creating} disabled={saving} /></label>
                {creating ? <label className="op-field"><span>{t('subscriptionCenter.editor.recipient')}</span><select className="tv-field op-input" value={userId} onChange={event => setUserId(event.target.value)} disabled={saving || loading} required>
                    {!recipients.length && <option value="">{t('subscriptionCenter.editor.noRecipients')}</option>}
                    {recipients.map(recipient => <option key={recipient.userId} value={recipient.userId}>{recipient.userId}</option>)}
                </select><small className="op-help">{t('subscriptionCenter.editor.recipientHint')}</small></label> : <p className="op-help">{t('subscriptionCenter.editor.owner', { userId })}</p>}
                {creating && !loading && recipients.length === 0 && <p className="op-help">{t('subscriptionCenter.editor.recipientRequired')} <a className="underline" href="/settings/telegram">{t('subscriptionCenter.editor.connectionSettings')}</a></p>}
                <label className="op-field"><span>{t('subscriptionCenter.editor.destination')}</span><select className="tv-field op-input" value={destination} onChange={event => setDestination(event.target.value)} disabled={saving || loading} required>
                    <option value="follow_global">{t('subscriptionCenter.editor.followGlobal')}</option>
                    <option value="local">{t('subscriptionCenter.editor.local')}</option>
                    {accounts.filter(item => item.type !== 'local').map(item => <option key={item.id} value={item.id}>{PROVIDERS[item.type] || item.type} / {item.name}</option>)}
                    {!destinationAvailable && <option value={destination} disabled>{t('subscriptionCenter.editor.destinationMissing')}</option>}
                </select><small className="op-help">{t(destination === 'follow_global'
                    ? 'subscriptionCenter.editor.destinationHintFollowGlobal'
                    : destination === 'local'
                        ? 'subscriptionCenter.editor.destinationHintLocal'
                        : 'subscriptionCenter.editor.destinationHintFixed')}</small></label>
                <label className="op-field"><span>{t('subscriptionCenter.editor.folder')}</span><input className="tv-field op-input" value={folder} onChange={event => setFolder(event.target.value)} placeholder={t('subscriptionCenter.editor.folderPlaceholder')} disabled={saving} /><small className="op-help">{t('subscriptionCenter.editor.folderHint')}</small></label>
                {creating && <div className="space-y-2 rounded-md border border-border p-3">
                    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={backfillEnabled} onChange={event => setBackfillEnabled(event.target.checked)} disabled={saving} /><span>{t('subscriptionCenter.editor.backfillEnabled')}</span></label>
                    {backfillEnabled && <label className="op-field"><span>{t('subscriptionCenter.editor.backfillDays')}</span><input className="tv-field op-input" type="number" min="1" max="3650" value={backfillDays} onChange={event => setBackfillDays(event.target.value)} disabled={saving} required /><small className="op-help">{t('subscriptionCenter.editor.backfillHint')}</small></label>}
                </div>}
                <section className="space-y-3 rounded-md border border-border p-3">
                    <div><h4 className="font-semibold">{t('subscriptionCenter.resourceCollection.title')}</h4><p className="op-help">{t('subscriptionCenter.resourceCollection.description')}</p></div>
                    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={resourceConfig.enabled} onChange={event => setResourceConfig(current => ({ ...current, enabled: event.target.checked }))} disabled={saving} /><span>{t('subscriptionCenter.resourceCollection.enabled')}</span></label>
                    {resourceConfig.enabled && <>
                        <label className="op-field"><span>{t('subscriptionCenter.resourceCollection.includeKeywords')}</span><input className="tv-field op-input" value={includeKeywords} onChange={event => setIncludeKeywords(event.target.value)} placeholder={t('subscriptionCenter.resourceCollection.keywordsPlaceholder')} disabled={saving} /><small className="op-help">{t('subscriptionCenter.resourceCollection.keywordsHint')}</small></label>
                        <label className="op-field"><span>{t('subscriptionCenter.resourceCollection.excludeKeywords')}</span><input className="tv-field op-input" value={excludeKeywords} onChange={event => setExcludeKeywords(event.target.value)} placeholder={t('subscriptionCenter.resourceCollection.keywordsPlaceholder')} disabled={saving} /></label>
                        <fieldset className="space-y-2" disabled={saving}><legend className="text-sm font-medium">{t('subscriptionCenter.resourceCollection.resourceTypes')}</legend><div className="grid grid-cols-2 gap-2">{TELEGRAM_RESOURCE_TYPES.map(type => <label key={type} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={resourceConfig.resourceTypes.includes(type)} onChange={event => setResourceConfig(current => ({ ...current, resourceTypes: event.target.checked ? [...current.resourceTypes, type] : current.resourceTypes.filter(item => item !== type) }))} /><span>{t('subscriptionCenter.resourceCollection.types.' + type)}</span></label>)}</div><small className="op-help">{t('subscriptionCenter.resourceCollection.resourceTypesHint')}</small></fieldset>
                        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={resourceConfig.captureMedia} onChange={event => setResourceConfig(current => ({ ...current, captureMedia: event.target.checked }))} disabled={saving} /><span>{t('subscriptionCenter.resourceCollection.captureMedia')}</span></label>
                        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={resourceConfig.splitCatalogMessages} onChange={event => setResourceConfig(current => ({ ...current, splitCatalogMessages: event.target.checked }))} disabled={saving} /><span>{t('subscriptionCenter.resourceCollection.splitCatalogMessages')}</span></label>
                        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={resourceConfig.preserveUnknownLinks} onChange={event => setResourceConfig(current => ({ ...current, preserveUnknownLinks: event.target.checked }))} disabled={saving} /><span>{t('subscriptionCenter.resourceCollection.preserveUnknownLinks')}</span></label>
                    </>}
                </section>
                <label className="op-field"><span>{t('subscriptionCenter.editor.filter')}</span><select className="tv-field op-input" value={mode} onChange={event => setMode(event.target.value as TelegramAdFilterMode)} disabled={saving}>
                    {(['off', 'conservative', 'aggressive'] as const).map(value => <option key={value} value={value}>{t(`subscriptionCenter.filterModes.${value}.label`)}</option>)}
                </select></label>
                <div className="space-y-3"><h4 className="font-semibold">{t('subscriptionCenter.fileTypes.title')}</h4><SubscriptionFileTypeFields mode={fileFilterMode} types={fileFilterTypes} disabled={saving} onModeChange={setFileFilterMode} onTypesChange={setFileFilterTypes} /></div>
                <div className="space-y-3 rounded-md border border-border p-3"><h4 className="font-semibold">{t('subscriptionCenter.imageQuality.title')}</h4><p className="op-help">{t('subscriptionCenter.imageQuality.description')}</p><div className="grid grid-cols-2 gap-3"><label className="op-field"><span>{t('subscriptionCenter.imageQuality.width')}</span><input className="tv-field op-input" type="number" min="1" max="100000" value={imageMinWidth} onChange={event => setImageMinWidth(event.target.value)} placeholder="1280" disabled={saving} /></label><label className="op-field"><span>{t('subscriptionCenter.imageQuality.height')}</span><input className="tv-field op-input" type="number" min="1" max="100000" value={imageMinHeight} onChange={event => setImageMinHeight(event.target.value)} placeholder="720" disabled={saving} /></label></div><p className="op-help">{t('subscriptionCenter.imageQuality.hint')}</p></div>
                {loading && <p role="status" className="op-help">{t('subscriptionCenter.loading')}</p>}
                {error && <div role="alert" className="op-notice op-notice--danger"><span>{error}</span>{!optionsReady && <Button variant="outline" size="sm" type="button" disabled={saving || loading} onClick={() => setAttempt(current => current + 1)}>{t('subscriptionCenter.refresh')}</Button>}</div>}
            </div>
            <div className="tv-modal-footer">
                <Button variant="outline" type="button" disabled={saving} onClick={close}>{t('common.actions.cancel')}</Button>
                <Button type="submit" disabled={!ready || saving}>{t(saving ? 'subscriptionCenter.editor.saving' : creating ? 'subscriptionCenter.editor.create' : 'subscriptionCenter.editor.save')}</Button>
            </div>
        </form>
    </Dialog>;
}
