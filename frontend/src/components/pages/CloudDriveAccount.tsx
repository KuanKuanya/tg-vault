import { useEffect, useEffectEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { QrCode } from '@phosphor-icons/react';
import { cloudSaveApi, type Drive, type DriveConnection } from '../../services/cloudSaveApi';
import { ApiActionError } from '../../services/apiActionError';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { CheckCircle, Cloud, RefreshCw } from '../ui/icons';
import './CloudDriveAccount.css';

type Props = {
    provider: Drive;
    connection?: DriveConnection;
    disabled?: boolean;
    onChange: () => void;
};

function useDriveText() {
    const { t } = useTranslation();
    const text = (key: string, values?: Record<string, string>) => t(`resourceAutomation.cloudSave.${key}`, values);
    const failure = (cause: unknown) => {
        if (cause instanceof ApiActionError) {
            if (cause.kind === 'rate_limited' || cause.kind === 'unauthorized') return cause.message;
            if (cause.code) return t([`resourceAutomation.cloudSave.loginError.${cause.code}`, 'resourceAutomation.cloudSave.failed']);
        }
        return text('failed');
    };
    return { text, failure };
}

function DriveLogin({ provider, connection, onChange, onClose }: Props & { onClose: () => void }) {
    const { text, failure } = useDriveText();
    const [image, setImage] = useState('');
    const [scanned, setScanned] = useState(false);
    const [error, setError] = useState('');
    const [attempt, setAttempt] = useState(0);
    const connected = useEffectEvent(onChange);
    const failed = useEffectEvent((cause: unknown) => setError(failure(cause)));
    const expired = useEffectEvent(() => setError(text('loginError.FLOW_EXPIRED')));

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        let pendingId: string | undefined;
        let timer: number;
        let expiry: number;

        const stop = () => {
            controller.abort();
            window.clearTimeout(timer);
            window.clearTimeout(expiry);
            if (pendingId) void cloudSaveApi.cancelLogin(pendingId).catch(() => undefined);
            pendingId = undefined;
        };
        const expire = () => {
            stop();
            expired();
        };
        const fail = (cause: unknown) => {
            if (signal.aborted) return;
            stop();
            failed(cause);
        };
        async function poll(flowId: string) {
            const result = await cloudSaveApi.pollLogin(flowId, signal);
            if (signal.aborted) return;
            if (result.status === 'expired') return expire();
            if (result.status === 'connected') {
                pendingId = undefined;
                stop();
                connected();
                return;
            }
            setScanned(result.status === 'scanned');
            timer = window.setTimeout(() => void poll(flowId).catch(fail), 2000);
        }
        async function start() {
            const flow = await cloudSaveApi.startLogin(provider);
            pendingId = flow.flowId;
            if (signal.aborted) return stop();
            const remaining = Date.parse(flow.expiresAt) - Date.now();
            if (!(remaining > 0)) return expire();
            setImage(flow.qrImage);
            expiry = window.setTimeout(expire, remaining);
            await poll(flow.flowId);
        }
        timer = window.setTimeout(() => void start().catch(fail), 0);
        return stop;
    }, [provider, attempt]);

    function refresh() {
        setImage('');
        setError('');
        setScanned(false);
        setAttempt(value => value + 1);
    }

    return <Dialog open labelledBy="drive-login-title" onClose={onClose} className="drive-dialog">
        <div className="tv-modal-header">
            <span className="tv-modal-icon"><QrCode size={22} aria-hidden /></span>
            <div className="tv-modal-heading">
                <h2 id="drive-login-title" className="tv-modal-title">{text('loginTitle', { drive: text(provider) })}</h2>
                <p className="tv-modal-description">{connection ? text('sameAccount', { account: connection.label }) : text(`scan.${provider}`)}</p>
            </div>
        </div>
        <div className="tv-modal-body drive-login">
            <div className="drive-login-code">
                {error ? <p role="alert">{error}</p> : scanned ? <CheckCircle size={52} aria-hidden />
                    : image ? <img width={224} height={224} draggable={false} src={image} alt={text('loginTitle', { drive: text(provider) })} />
                        : <RefreshCw size={28} className="animate-spin" aria-hidden />}
            </div>
            {!error && <p role="status">{text(scanned ? 'scanned' : image ? 'waiting' : 'creating')}</p>}
        </div>
        <div className="tv-modal-footer">
            <Button variant="outline" onClick={onClose}>{text('cancel')}</Button>
            <Button variant={error ? 'default' : 'outline'} disabled={!error && !image} onClick={refresh}>
                <RefreshCw size={16} aria-hidden />{text('refreshCode')}
            </Button>
        </div>
    </Dialog>;
}

export function CloudDriveAccount({ provider, connection, disabled, onChange }: Props) {
    const { text, failure } = useDriveText();
    const [dialog, setDialog] = useState<'login' | 'disconnect' | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const status = connection?.status ?? 'offline';
    const login = connection ? 'reconnect' : 'connect';
    const unavailable = busy || disabled;

    function show(action: typeof dialog) {
        setError('');
        setNotice('');
        setDialog(action);
    }

    async function manage(action: 'probe' | 'disconnect') {
        if (!connection || busy) return;
        setBusy(true);
        setError('');
        setNotice('');
        try {
            await cloudSaveApi[action](provider, connection.label);
            setNotice(text(action === 'probe' ? 'available' : 'disconnected'));
        } catch (cause) {
            setError(failure(cause));
        } finally {
            setDialog(null);
            setBusy(false);
            onChange();
        }
    }

    return <div className="drive-account" role="group" aria-label={text(provider)}>
        <div className="drive-account-title">
            <Cloud size={19} aria-hidden /><strong>{text(provider)}</strong>
            <span className={`op-badge op-badge--${status === 'connected' ? 'success' : status === 'offline' ? 'info' : 'warning'}`}>{text(status)}</span>
            {connection && <span className="drive-account-name">{connection.label}</span>}
        </div>
        {status !== 'legacy' && <div className="drive-account-actions">
            {status === 'connected' && <Button variant="outline" disabled={unavailable} onClick={() => void manage('probe')}>
                {busy ? text('working') : text('probe')}
            </Button>}
            <Button variant={status === 'connected' ? 'ghost' : 'default'} disabled={unavailable} onClick={() => show('login')}>
                <QrCode size={18} aria-hidden />{text(login)}
            </Button>
            {connection && <Button variant="ghost" disabled={unavailable} onClick={() => show('disconnect')}>{text('disconnect')}</Button>}
        </div>}
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {dialog === 'login' && <DriveLogin provider={provider} connection={connection} onClose={() => show(null)}
            onChange={() => { show(null); onChange(); }} />}
        {dialog === 'disconnect' && connection && <Dialog alert open labelledBy="drive-disconnect-title" describedBy="drive-disconnect-body"
            closeOnEscape={!busy} closeOnBackdrop={!busy} onClose={() => show(null)} className="drive-dialog">
            <div className="tv-modal-header">
                <h2 className="tv-modal-title" id="drive-disconnect-title">{text('disconnectTitle', { drive: text(provider), account: connection.label })}</h2>
            </div>
            <div className="tv-modal-body" id="drive-disconnect-body">{text('disconnectBody')}</div>
            <div className="tv-modal-footer">
                <Button variant="outline" disabled={busy} onClick={() => show(null)}>{text('cancel')}</Button>
                <Button variant="destructive" disabled={busy} onClick={() => void manage('disconnect')}>{busy ? text('working') : text('disconnect')}</Button>
            </div>
        </Dialog>}
    </div>;
}
