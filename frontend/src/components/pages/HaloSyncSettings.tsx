import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, RefreshCw } from '../ui/icons';
import { Button } from '../ui/Button';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { formatDateTime } from '../../i18n/format';
import { haloApi, type HaloSyncStatus } from '../../services/haloSyncApi';
import { errorMessage } from '../../services/unknownError';
import { SettingsField, SettingsSection } from './SettingsPresentation';

const DEFAULT_ORIGIN = 'http://host.docker.internal:8090';

type Notice = { tone: 'success' | 'error'; message: string } | null;

export function HaloSyncSettings() {
    const { t, i18n } = useTranslation();
    const [status, setStatus] = useState<HaloSyncStatus | null>(null);
    const [origin, setOrigin] = useState(DEFAULT_ORIGIN);
    const [platformToken, setPlatformToken] = useState('');
    const [enabled, setEnabled] = useState(true);
    const [autoArticle, setAutoArticle] = useState(true);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [busy, setBusy] = useState<'save' | 'sync' | null>(null);
    const [notice, setNotice] = useState<Notice>(null);

    const apply = (next: HaloSyncStatus) => {
        setStatus(next);
        setOrigin(next.origin || DEFAULT_ORIGIN);
        setEnabled(next.configured ? next.enabled : true);
        setAutoArticle(next.configured ? next.autoArticle : true);
        setPlatformToken('');
    };

    const reload = async (silent = false) => {
        if (!silent) setLoading(true);
        try {
            const next = await haloApi.getSettings();
            apply(next);
            setLoadError(null);
        } catch (error: unknown) {
            setLoadError(errorMessage(error) || t('haloSync.loadFailed'));
        } finally {
            if (!silent) setLoading(false);
        }
    };

    useEffect(() => {
        let active = true;
        void haloApi.getSettings().then(next => {
            if (!active) return;
            apply(next);
            setLoadError(null);
        }).catch((error: unknown) => {
            if (active) setLoadError(errorMessage(error) || t('haloSync.loadFailed'));
        }).finally(() => {
            if (active) setLoading(false);
        });
        return () => { active = false; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const save = async () => {
        if (busy) return;
        const token = platformToken.trim();
        if (!status?.hasPlatformToken && !token) {
            setNotice({ tone: 'error', message: t('haloSync.tokenRequired') });
            return;
        }
        setBusy('save');
        setNotice(null);
        try {
            const next = await haloApi.saveSettings({
                origin: origin.trim(),
                ...(token ? { platformToken: token } : {}),
                enabled,
                autoArticle,
            });
            apply(next);
            setLoadError(null);
            setNotice({ tone: 'success', message: t('haloSync.saved') });
        } catch (error: unknown) {
            setNotice({ tone: 'error', message: errorMessage(error) || t('haloSync.saveFailed') });
        } finally {
            setBusy(null);
        }
    };

    const sync = async () => {
        if (busy) return;
        setBusy('sync');
        setNotice(null);
        try {
            const result = await haloApi.sync();
            setNotice({ tone: 'success', message: t('haloSync.syncDone', {
                queued: result.queued, events: result.events, skipped: result.skipped, errors: result.errors,
            }) });
            await reload(true);
        } catch (error: unknown) {
            setNotice({ tone: 'error', message: errorMessage(error) || t('haloSync.syncFailed') });
        } finally {
            setBusy(null);
        }
    };

    const language = i18n.resolvedLanguage || i18n.language;
    const formatTime = (value: string) => {
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? formatDateTime(value, language) : value;
    };
    const shareLabel = (provider: string) => t(`haloSync.provider_${provider}`, { defaultValue: provider });
    const shareState = (state: string) => t(`haloSync.shareState_${state}`, { defaultValue: state });
    const outboxState = (state: string) => t(`haloSync.outboxState_${state}`, { defaultValue: state });

    return <SettingsSection title={t('haloSync.title')} sectionId="halo">
        {loading && !status ? <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground"><IndeterminateSpinner label={t('haloSync.loading')} size="sm" /><span>{t('haloSync.loading')}</span></div> : null}
        {!loading && loadError && !status ? <div className="flex flex-wrap items-center gap-3 p-4" role="alert">
            <span className="text-sm text-destructive">{loadError}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => void reload()}>{t('haloSync.reload')}</Button>
        </div> : null}
        {status ? <>
            {status.corrupted && <p className="m-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100" role="alert">{t('haloSync.corrupted')}</p>}
            <form className="space-y-4 p-4" onSubmit={event => { event.preventDefault(); void save(); }}>
                <p className="text-[12px] leading-5 text-muted-foreground">{t('haloSync.description')}</p>
                <SettingsField label={t('haloSync.origin')}>
                    <input value={origin} onChange={event => { setOrigin(event.target.value); setNotice(null); }} placeholder={DEFAULT_ORIGIN} spellCheck={false} autoCapitalize="none" required disabled={busy !== null} />
                </SettingsField>
                <p className="settings-help">{t('haloSync.originHelp')}</p>
                <SettingsField label={t('haloSync.platformToken')}>
                    <input type="password" value={platformToken} autoComplete="new-password" onChange={event => { setPlatformToken(event.target.value); setNotice(null); }}
                        placeholder={status.hasPlatformToken ? t('haloSync.platformTokenSaved') : t('haloSync.platformTokenPlaceholder')} disabled={busy !== null} />
                </SettingsField>
                <p className="settings-help">{t('haloSync.tokenHelp')}</p>
                <label className="flex items-start gap-2 text-[13px]">
                    <input type="checkbox" className="mt-0.5" checked={enabled} onChange={event => { setEnabled(event.target.checked); setNotice(null); }} disabled={busy !== null} />
                    <span><span className="font-medium">{t('haloSync.enabled')}</span><span className="mt-0.5 block text-[12px] leading-5 text-muted-foreground">{t('haloSync.enabledHelp')}</span></span>
                </label>
                <label className="flex items-start gap-2 text-[13px]">
                    <input type="checkbox" className="mt-0.5" checked={autoArticle} onChange={event => { setAutoArticle(event.target.checked); setNotice(null); }} disabled={busy !== null} />
                    <span><span className="font-medium">{t('haloSync.autoArticle')}</span><span className="mt-0.5 block text-[12px] leading-5 text-muted-foreground">{t('haloSync.autoArticleHelp')}</span></span>
                </label>
                {notice && <p role={notice.tone === 'error' ? 'alert' : 'status'} className={notice.tone === 'error' ? 'text-sm text-destructive' : 'settings-text-success text-sm'}>{notice.message}</p>}
                {loadError && status && <p role="alert" className="text-sm text-destructive">{loadError}</p>}
                <div className="flex flex-wrap items-center gap-2">
                    <Button type="submit" size="sm" disabled={busy !== null || loading}>
                        {busy === 'save' ? <IndeterminateSpinner label={t('haloSync.saving')} size="sm" /> : <Check size={16} aria-hidden="true" />}
                        {t(busy === 'save' ? 'haloSync.saving' : 'haloSync.save')}
                    </Button>
                    <Button type="button" size="sm" variant="outline" disabled={busy !== null || loading} onClick={() => void sync()}>
                        {busy === 'sync' ? <IndeterminateSpinner label={t('haloSync.syncing')} size="sm" /> : <RefreshCw size={16} aria-hidden="true" />}
                        {t(busy === 'sync' ? 'haloSync.syncing' : 'haloSync.syncNow')}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void reload()}>{t('haloSync.reload')}</Button>
                </div>
            </form>
            <div className="space-y-4 border-t border-border/50 p-4">
                <div className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="rounded-full bg-muted px-2 py-0.5 font-medium">{status.configured ? t('haloSync.configured') : t('haloSync.notConfigured')}</span>
                    <span className={status.workerRunning ? 'rounded-full bg-emerald-500/10 px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-300' : 'rounded-full bg-amber-500/10 px-2 py-0.5 font-medium text-amber-800 dark:text-amber-200'}>
                        {status.workerRunning ? t('haloSync.workerRunning') : t('haloSync.workerStopped')}
                    </span>
                    <span className="text-muted-foreground">{t('haloSync.approvedCount')}: {status.stats.approved}</span>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-md border border-border/60 p-3">
                        <p className="mb-1 text-[12px] font-medium">{t('haloSync.shareStats')}</p>
                        {status.stats.shares.length ? <ul className="space-y-0.5 text-[12px] text-muted-foreground">{status.stats.shares.map(row =>
                            <li key={`${row.provider}-${row.state}`}>{shareLabel(row.provider)} · {shareState(row.state)}: {row.count}</li>)}</ul>
                            : <p className="text-[12px] text-muted-foreground">{t('haloSync.empty')}</p>}
                    </div>
                    <div className="rounded-md border border-border/60 p-3">
                        <p className="mb-1 text-[12px] font-medium">{t('haloSync.outboxStats')}</p>
                        {status.stats.outbox.length ? <ul className="space-y-0.5 text-[12px] text-muted-foreground">{status.stats.outbox.map(row =>
                            <li key={row.state}>{outboxState(row.state)}: {row.count}</li>)}</ul>
                            : <p className="text-[12px] text-muted-foreground">{t('haloSync.empty')}</p>}
                    </div>
                </div>
                <div className="rounded-md border border-border/60 p-3">
                    <p className="mb-2 text-[12px] font-medium">{t('haloSync.recentShares')}</p>
                    {status.recentShares.length ? <ul className="space-y-1.5 text-[12px]">{status.recentShares.map(share =>
                        <li key={share.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="font-medium break-all">{share.title || share.candidateId}</span>
                            <span className="text-muted-foreground">{shareLabel(share.provider)} · {shareState(share.state)} · {formatTime(share.updatedAt)}</span>
                            {share.shareUrl && <a className="break-all text-primary underline" href={share.shareUrl} target="_blank" rel="noreferrer">{share.shareUrl}</a>}
                            {(share.lastErrorCode || share.lastError) && <span className="block w-full break-all text-destructive">{[share.lastErrorCode, share.lastError].filter(Boolean).join(': ')}</span>}
                        </li>)}</ul>
                        : <p className="text-[12px] text-muted-foreground">{t('haloSync.empty')}</p>}
                </div>
                <div className="rounded-md border border-border/60 p-3">
                    <p className="mb-2 text-[12px] font-medium">{t('haloSync.recentOutbox')}</p>
                    {status.recentOutbox.length ? <ul className="space-y-1.5 text-[12px]">{status.recentOutbox.map(item =>
                        <li key={item.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="font-medium break-all">{item.title || item.candidateId}</span>
                            <span className="text-muted-foreground">{outboxState(item.state)} · {t('haloSync.attempts')}: {item.attempts} · {formatTime(item.updatedAt)}</span>
                            {item.lastErrorCode && <span className="block w-full break-all text-destructive">{item.lastErrorCode}</span>}
                        </li>)}</ul>
                        : <p className="text-[12px] text-muted-foreground">{t('haloSync.empty')}</p>}
                </div>
            </div>
        </> : null}
    </SettingsSection>;
}
