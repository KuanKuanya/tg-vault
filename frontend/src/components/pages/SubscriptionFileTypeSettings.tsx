import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/Button';
import type { TelegramSubscription } from '../../services/apiTypes';
import { SubscriptionFileTypeFields } from './SubscriptionFileTypeFields';

export function SubscriptionFileTypeSettings({ subscription, disabled, onSave }: {
    subscription: TelegramSubscription;
    disabled: boolean;
    onSave: (mode: TelegramSubscription['file_filter_mode'], types: TelegramSubscription['file_filter_types'], imageMinWidth: number | null, imageMinHeight: number | null) => Promise<void>;
}) {
    const { t } = useTranslation();
    const [mode, setMode] = useState(subscription.file_filter_mode);
    const [types, setTypes] = useState(subscription.file_filter_types);
    const [imageMinWidth, setImageMinWidth] = useState(subscription.image_min_width ? String(subscription.image_min_width) : '');
    const [imageMinHeight, setImageMinHeight] = useState(subscription.image_min_height ? String(subscription.image_min_height) : '');
    const [saving, setSaving] = useState(false);
    const lock = useRef(false);
    const changed = mode !== subscription.file_filter_mode || (mode !== 'all' && (types.length !== subscription.file_filter_types.length || types.some(value => !subscription.file_filter_types.includes(value)))) || Number(imageMinWidth || 0) !== Number(subscription.image_min_width || 0) || Number(imageMinHeight || 0) !== Number(subscription.image_min_height || 0);
    const valid = (mode === 'all' || types.length > 0) && ((imageMinWidth === '' && imageMinHeight === '') || (/^\d+$/.test(imageMinWidth) && /^\d+$/.test(imageMinHeight) && Number(imageMinWidth) > 0 && Number(imageMinHeight) > 0));
    return <section className="tv-panel op-panel" aria-label={t('subscriptionCenter.fileTypes.title')}>
        <div className="op-section-heading"><div><h2>{t('subscriptionCenter.fileTypes.title')}</h2><p>{t('subscriptionCenter.fileTypes.description')}</p></div></div>
        <form className="space-y-4" onSubmit={event => {
            event.preventDefault();
            if (lock.current || disabled || !valid || !changed) return;
            lock.current = true; setSaving(true);
            void onSave(mode, mode === 'all' ? [] : types, imageMinWidth ? Number(imageMinWidth) : null, imageMinHeight ? Number(imageMinHeight) : null).finally(() => { lock.current = false; setSaving(false); });
        }}>
            <SubscriptionFileTypeFields mode={mode} types={types} disabled={disabled || saving} onModeChange={setMode} onTypesChange={setTypes} />
            <div className="space-y-3 rounded-md border border-border p-3"><h3 className="font-semibold">{t('subscriptionCenter.imageQuality.title')}</h3><p className="op-help">{t('subscriptionCenter.imageQuality.description')}</p><div className="grid grid-cols-2 gap-3"><label className="op-field"><span>{t('subscriptionCenter.imageQuality.width')}</span><input className="tv-field op-input" type="number" min="1" max="100000" value={imageMinWidth} onChange={event => setImageMinWidth(event.target.value)} placeholder="1280" disabled={disabled || saving} /></label><label className="op-field"><span>{t('subscriptionCenter.imageQuality.height')}</span><input className="tv-field op-input" type="number" min="1" max="100000" value={imageMinHeight} onChange={event => setImageMinHeight(event.target.value)} placeholder="720" disabled={disabled || saving} /></label></div><p className="op-help">{t('subscriptionCenter.imageQuality.hint')}</p></div>
            <Button type="submit" disabled={disabled || saving || !valid || !changed}>{t(saving ? 'subscriptionCenter.editor.saving' : 'subscriptionCenter.fileTypes.save')}</Button>
        </form>
    </section>;
}
