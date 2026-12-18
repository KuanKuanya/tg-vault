import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronLeft, ChevronRight, Eye, RefreshCw, RotateCcw } from '../ui/icons';
import { Button } from '../ui/Button';
import { IndeterminateSpinner } from '../ui/IndeterminateSpinner';
import { ApiActionError } from '../../services/apiActionError';
import resourceApi, { type ResourceSource } from '../../services/resourceApi';
import automationApi, { type Assessment, type AutomationAction, type AutomationPolicy, type Gate, type PolicyList, type PreviewResult, type ReviewCase } from '../../services/resourceAutomationApi';
import { dateOf } from './resourceCandidateFormat';
import './ResourceAutomationPanel.css';

const size = 20;
type Tab = 'policy' | 'assessments' | 'cases';
type GateResponse = { current: Gate; items: Gate[]; total: number; limit: number; offset: number };
const actions: AutomationAction[] = ['analyzeLocal', 'sendToModel', 'copy', 'modify', 'insertAds', 'redistribute', 'commercialUse'];
const template = (): AutomationPolicy => ({
    scope: { siteKey: 'default', resourceTypes: [], validFrom: null, validUntil: null },
    actions: {},
    rightsEvidence: null,
});
const uuid = () => crypto.randomUUID();
const localDateTime = (days = 1) => {
    const date = new Date(Date.now() + days * 86_400_000);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const fromUtc = (value: string | null | undefined) => {
    if (!value) return '';
    const date = new Date(value);
    return Number.isFinite(date.getTime())
        ? new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
        : '';
};
const toUtc = (value: string) => value ? new Date(value).toISOString() : undefined;
const errorText = (error: unknown, t: (key: string, options?: Record<string, unknown>) => string) =>
    error instanceof ApiActionError && error.status === 409
        ? t('resourceAutomation.errors.conflict', { detail: error.message })
        : error instanceof Error ? error.message : t('resourceAutomation.errors.failed');

function Pager({ offset, total, busy, onChange }: { offset: number; total: number; busy: boolean; onChange: (value: number) => void }) {
    const { t } = useTranslation();
    if (total <= size) return null;
    return <nav className="op-pagination automation-pager" aria-label={t('resourceAutomation.pagination.label')}>
        <span>{t('resourceAutomation.pagination.range', { start: offset + 1, end: Math.min(offset + size, total), total })}</span>
        <div className="op-actions">
            <Button size="icon" variant="outline" aria-label={t('resourceAutomation.pagination.previous')} disabled={busy || offset === 0} onClick={() => onChange(Math.max(0, offset - size))}><ChevronLeft /></Button>
            <Button size="icon" variant="outline" aria-label={t('resourceAutomation.pagination.next')} disabled={busy || offset + size >= total} onClick={() => onChange(offset + size)}><ChevronRight /></Button>
        </div>
    </nav>;
}

export function ResourceAutomationPanel() {
    const { t } = useTranslation();
    const [sources, setSources] = useState<ResourceSource[]>([]);
    const [sourceId, setSourceId] = useState('');
    const [tab, setTab] = useState<Tab>('policy');
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const [refresh, setRefresh] = useState(0);
    const [policyPage, setPolicyPage] = useState(0);
    const [policyData, setPolicyData] = useState<PolicyList | null>(null);
    const [assessments, setAssessments] = useState<Assessment[]>([]);
    const [assessmentTotal, setAssessmentTotal] = useState(0);
    const [assessmentOffset, setAssessmentOffset] = useState(0);
    const [assessmentSelected, setAssessmentSelected] = useState<string[]>([]);
    const [caseItems, setCaseItems] = useState<ReviewCase[]>([]);
    const [caseTotal, setCaseTotal] = useState(0);
    const [caseOffset, setCaseOffset] = useState(0);
    const [caseFilter, setCaseFilter] = useState('');
    const [scopeTab, setScopeTab] = useState<'global' | 'site' | 'source'>('source');
    const scopeKey = scopeTab === 'global' ? 'global' : scopeTab === 'site' ? 'site:default' : sourceId ? `source:${sourceId}` : '';
    const [gateData, setGateData] = useState<GateResponse | null>(null);
    const [gateOffset, setGateOffset] = useState(0);
    const [policyDraft, setPolicyDraft] = useState<AutomationPolicy>(() => template());
    const [rightsRef, setRightsRef] = useState('');
    const [rightsActions, setRightsActions] = useState<AutomationAction[]>([]);
    const [rightsValidFrom, setRightsValidFrom] = useState('');
    const [rightsValidUntil, setRightsValidUntil] = useState('');
    const [policyReason, setPolicyReason] = useState('');
    const [gateReason, setGateReason] = useState('');
    const [afterMessageId, setAfterMessageId] = useState('');
    const [gatePolicyId, setGatePolicyId] = useState('');
    const [preview, setPreview] = useState<PreviewResult | null>(null);
    const [selectedCase, setSelectedCase] = useState<string | null>(null);
    const [caseReason, setCaseReason] = useState('');
    const [snoozeUntil, setSnoozeUntil] = useState(localDateTime());
    const operationKeysRef = useRef<Record<string, string>>({});
    const keyFor = (name: string) => {
        const key = operationKeysRef.current[name] || uuid();
        operationKeysRef.current[name] = key;
        return key;
    };
    const settleKey = (name: string) => { delete operationKeysRef.current[name]; };

    const loadSources = useCallback(async () => {
        try {
            const list = await resourceApi.listSources();
            setSources(list);
            setSourceId(current => current || list[0]?.id || '');
        } catch (cause) { setError(errorText(cause, t)); }
    }, [t]);

    const loadPolicy = useCallback(async () => {
        if (!sourceId) { setPolicyData(null); return; }
        try {
            const response = await automationApi.policies(sourceId, policyPage);
            setPolicyData(response);
            setGatePolicyId(response.boundPolicyRevisionId || response.items[0]?.policyRevisionId || '');
            if (policyPage === 0 && response.items[0]) {
                const policy = response.items[0].policy;
                setPolicyDraft(policy);
                setRightsRef(policy.rightsEvidence?.ref || '');
                setRightsActions(policy.rightsEvidence?.actions || []);
                setRightsValidFrom(fromUtc(policy.rightsEvidence?.validFrom));
                setRightsValidUntil(fromUtc(policy.rightsEvidence?.validUntil));
            } else if (policyPage === 0) {
                setPolicyDraft(template());
                setRightsRef('');
                setRightsActions([]);
                setRightsValidFrom('');
                setRightsValidUntil('');
            }
        } catch (cause) { setError(errorText(cause, t)); }
    }, [sourceId, policyPage, t]);

    const loadGates = useCallback(async () => {
        if (!scopeKey) { setGateData(null); return; }
        try {
            const response = await automationApi.gates(scopeKey, gateOffset);
            setGateData(response);
            setAfterMessageId(response.current.afterMessageId == null ? '' : String(response.current.afterMessageId));
        }
        catch (cause) { setError(errorText(cause, t)); }
    }, [scopeKey, gateOffset, t]);

    const loadAssessments = useCallback(async () => {
        if (!sourceId) { setAssessments([]); setAssessmentTotal(0); return; }
        try {
            const page = await automationApi.assessments({ sourceId, offset: assessmentOffset });
            setAssessments(page.items);
            setAssessmentTotal(page.total);
        } catch (cause) { setError(errorText(cause, t)); }
    }, [sourceId, assessmentOffset, t]);

    const loadCases = useCallback(async () => {
        try {
            const page = await automationApi.cases({ sourceId: sourceId || undefined, state: caseFilter || undefined, currentOnly: true, offset: caseOffset });
            setCaseItems(page.items);
            setCaseTotal(page.total);
        } catch (cause) { setError(errorText(cause, t)); }
    }, [sourceId, caseFilter, caseOffset, t]);

    useEffect(() => { void loadSources(); }, [loadSources]);
    useEffect(() => { setError(''); void loadPolicy(); }, [loadPolicy, refresh]);
    useEffect(() => { setError(''); void loadGates(); }, [loadGates, refresh]);
    useEffect(() => { void loadAssessments(); }, [loadAssessments, refresh]);
    useEffect(() => { void loadCases(); }, [loadCases, refresh]);

    const mutate = async (name: string, call: (key: string) => Promise<unknown>, success: string) => {
        setBusy(true); setError(''); setNotice('');
        try {
            await call(keyFor(name));
            settleKey(name);
            setNotice(t(success));
            setRefresh(value => value + 1);
            return true;
        } catch (cause) {
            if (cause instanceof ApiActionError && cause.status === 409) settleKey(name);
            setError(errorText(cause, t)); return false;
        }
        finally { setBusy(false); }
    };

    const toggleAction = (action: AutomationAction, value: '' | 'allow' | 'deny' | 'review') => {
        setPolicyDraft(current => {
            const next = { ...current.actions };
            if (value) next[action] = value;
            else delete next[action];
            return { ...current, actions: next };
        });
    };
    const previewPolicy = async () => {
        if (!sourceId || !assessmentSelected.length) return;
        setBusy(true); setError(''); setNotice('');
        try { setPreview(await automationApi.preview(sourceId, policyDraft, assessmentSelected)); }
        catch (cause) { setError(errorText(cause, t)); }
        finally { setBusy(false); }
    };
    const savePolicy = async () => {
        if (!sourceId || !policyReason.trim()) return;
        const ok = await mutate('savePolicy', key => automationApi.savePolicy(sourceId, {
            expectedRevision: policyData?.latestRevision || 0,
            policy: { ...policyDraft, rightsEvidence: rightsRef.trim() ? {
                ref: rightsRef.trim(), actions: rightsActions,
                validFrom: toUtc(rightsValidFrom) || '', validUntil: toUtc(rightsValidUntil) || '',
            } : null }, reason: policyReason.trim(),
        }, key), 'notices.policySaved');
        if (ok) setPolicyReason('');
    };
    const changeGate = (mode: Gate['mode']) => {
        if (!scopeKey || !gateData) return;
        if (!gateReason.trim()) { setError(t('resourceAutomation.gates.reasonRequired')); return; }
        const body: Parameters<typeof automationApi.setGate>[0] = { scopeKey, expectedGateVersion: gateData.current.gateVersion, mode, reason: gateReason.trim() };
        if (scopeTab === 'source' && mode === 'shadow') {
            body.policyRevisionId = gatePolicyId || null;
            body.afterMessageId = Number(afterMessageId || 0);
        }
        void mutate(`gate:${scopeKey}`, key => automationApi.setGate(body, key), mode === 'shadow' ? 'notices.gateEnabled' : 'notices.gatePaused');
    };
    const replay = async () => {
        if (!sourceId || !assessmentSelected.length) return;
        const ok = await mutate('replay', key => automationApi.replay(sourceId, assessmentSelected, t('assessments.replayReason'), key), 'notices.replayed');
        if (ok) setAssessmentSelected([]);
    };
    const resolveCase = (item: ReviewCase, decision: 'resolve' | 'dismiss' | 'snooze') => {
        if (!caseReason.trim()) return;
        void mutate(`case:${item.id}`, key => automationApi.resolveCase(item.id, {
            expectedVersion: item.version, decision, reason: caseReason.trim(),
            ...(decision === 'snooze' ? { until: toUtc(snoozeUntil) } : {}),
        }, key), 'notices.caseSaved');
    };

    const selectAssessment = (id: string) => {
        if (assessmentSelected.includes(id)) { setAssessmentSelected(current => current.filter(item => item !== id)); return; }
        if (assessmentSelected.length >= 50) { setError(t('resourceAutomation.assessments.selectionLimit')); return; }
        setAssessmentSelected(current => [...current, id]);
    };
    const showTab = (next: Tab) => { setTab(next); setError(''); setNotice(''); };
    const currentGate = gateData?.current;

    return <main className="tv-operations resource-automation-page" aria-labelledby="resource-automation-title">
        <header className="tv-page-header op-page-heading">
            <div><h1 id="resource-automation-title">{t('resourceAutomation.title')}</h1><p>{t('resourceAutomation.description')}</p></div>
            <div className="resource-automation-toolbar">
                <label className="op-field"><span>{t('resourceAutomation.source')}</span><select className="tv-field op-input" value={sourceId} disabled={busy} onChange={event => { setSourceId(event.target.value); setPolicyPage(0); setAssessmentOffset(0); setCaseOffset(0); setAssessmentSelected([]); setPreview(null); }}>
                    <option value="" disabled>{t('resourceAutomation.empty.sources')}</option>
                    {sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}
                </select></label>
                <Button variant="outline" size="icon" disabled={busy} onClick={() => setRefresh(value => value + 1)} aria-label={t('resourceAutomation.refresh')} title={t('resourceAutomation.refresh')}><RefreshCw className={busy ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} /></Button>
            </div>
        </header>
        <div className="resource-automation-body">
            <section className="resource-automation-guide" aria-labelledby="resource-automation-guide-title">
                <div><h2 id="resource-automation-guide-title">{t('resourceAutomation.guide.title')}</h2><p>{t('resourceAutomation.guide.purpose')}</p></div>
                <div className="resource-automation-guide-details">
                    <div><strong>{t('resourceAutomation.guide.checksTitle')}</strong><p>{t('resourceAutomation.guide.checks')}</p></div>
                    <div><strong>{t('resourceAutomation.guide.timingTitle')}</strong><p>{t('resourceAutomation.guide.timing')}</p></div>
                </div>
                <ol className="resource-automation-guide-steps">{(['source', 'rules', 'switches', 'results'] as const).map((step, index) => <li key={step}><span className="resource-automation-guide-number">{index + 1}</span><span>{t(`resourceAutomation.guide.steps.${step}`)}</span></li>)}</ol>
                <p className="resource-automation-guide-scope">{t('resourceAutomation.guide.scope')}</p>
                <p className="resource-automation-guide-ai"><strong>{t('resourceAutomation.guide.aiTitle')}</strong> {t('resourceAutomation.guide.ai')}</p>
            </section>
            <div className="resource-automation-safety" role="note"><strong>{t('resourceAutomation.safetyTitle')}</strong><span>{t('resourceAutomation.safety')}</span></div>
            {error && <p role="alert" className="op-notice op-notice--danger">{error}</p>}
            {notice && <p role="status" className="op-notice op-notice--success">{notice}</p>}
            <nav className="resource-automation-tabs" aria-label={t('resourceAutomation.tabs.label')}>
                {(['policy', 'assessments', 'cases'] as Tab[]).map((item, index) => <button type="button" key={item} className={tab === item ? 'is-active' : ''} aria-current={tab === item ? 'page' : undefined} onClick={() => showTab(item)}><span className="resource-automation-tab-number">{index + 1}</span>{t(`resourceAutomation.tabs.${item}`)}</button>)}
            </nav>

            {tab === 'policy' && <div className="resource-automation-content">
                <section className="resource-automation-section resource-automation-gate-section">
                    <div className="resource-automation-heading"><div><h3>{t('resourceAutomation.gates.title')}</h3><p>{t('resourceAutomation.gates.help')}</p></div></div>
                    {currentGate ? <div className="resource-automation-gate-row">
                        <span className={`op-badge ${currentGate.mode === 'shadow' ? 'op-badge--info' : 'op-badge--warning'}`}>{t(`resourceAutomation.gates.mode.${currentGate.mode}`)}</span>
                        <span className="resource-automation-gate-version">{t('resourceAutomation.gates.version', { version: currentGate.gateVersion })}</span>
                        <label className="op-field resource-automation-inline-field"><span>{t('resourceAutomation.gates.reason')}</span><input className="tv-field op-input" value={gateReason} maxLength={200} onChange={event => setGateReason(event.target.value)} /><small>{t('resourceAutomation.gates.reasonHelp')}</small></label>
                        {currentGate.mode === 'paused'
                            ? <Button size="sm" disabled={busy || (scopeTab === 'source' && !sourceId)} onClick={() => changeGate('shadow')}>{t('resourceAutomation.gates.enable')}</Button>
                            : <Button size="sm" variant="outline" disabled={busy} onClick={() => changeGate('paused')}>{t('resourceAutomation.gates.pause')}</Button>}
                    </div> : <p className="op-help">{sourceId || scopeTab !== 'source' ? t('resourceAutomation.loading') : t('resourceAutomation.empty.sources')}</p>}
                    <details className="resource-automation-advanced">
                        <summary>{t('resourceAutomation.gates.advanced')}</summary>
                        <div className="resource-automation-advanced-content">
                            <div className="resource-automation-scope-tabs">{(['global', 'site', 'source'] as const).map(item => <button key={item} type="button" className={scopeTab === item ? 'is-active' : ''} onClick={() => { setScopeTab(item); setGateOffset(0); }}>{t(`resourceAutomation.gates.scope.${item}`)}</button>)}</div>
                            {scopeTab === 'source' && <label className="op-field"><span>{t('resourceAutomation.gates.watermark')}</span><input className="tv-field op-input" inputMode="numeric" value={afterMessageId} onChange={event => setAfterMessageId(event.target.value.replace(/\D/g, ''))} /><small>{t('resourceAutomation.gates.watermarkHelp')}</small></label>}
                            {scopeTab === 'source' && <label className="op-field"><span>{t('resourceAutomation.gates.policy')}</span><select className="tv-field op-input" value={gatePolicyId} onChange={event => setGatePolicyId(event.target.value)}><option value="">{t('resourceAutomation.gates.noPolicy')}</option>{policyData?.items.map(item => <option key={item.policyRevisionId} value={item.policyRevisionId}>v{item.revision}</option>)}</select><small>{t('resourceAutomation.gates.policyHelp')}</small></label>}
                        </div>
                    </details>
                    <Pager offset={gateOffset} total={gateData?.total || 0} busy={busy} onChange={setGateOffset} />
                </section>
                <section className="resource-automation-section">
                    <div className="resource-automation-heading"><div><h3>{t('resourceAutomation.policy.title')}</h3><p>{t('resourceAutomation.policy.help', { bound: policyData?.boundPolicyRevisionId ? `v${policyData.latestRevision}` : t('resourceAutomation.policy.unbound') })}</p></div></div>
                    <details className="resource-automation-policy-settings">
                    <summary>{t('resourceAutomation.policy.configure')}</summary>
                    <div className="resource-automation-policy-form">
                    {policyData?.items.map(item => <div className="resource-automation-history" key={item.policyRevisionId}>
                        <button type="button" onClick={() => { setPolicyDraft(item.policy); setRightsRef(item.policy.rightsEvidence?.ref || ''); setRightsActions(item.policy.rightsEvidence?.actions || []); setRightsValidFrom(fromUtc(item.policy.rightsEvidence?.validFrom)); setRightsValidUntil(fromUtc(item.policy.rightsEvidence?.validUntil)); }}><span>{t('resourceAutomation.policy.revision', { revision: item.revision })}</span><time>{dateOf(item.createdAt, t('resourceAutomation.unknown'))}</time></button>
                        <span className="op-help">{item.reason}</span>
                    </div>)}
                    {policyData && <Pager offset={policyPage} total={policyData.total} busy={busy} onChange={setPolicyPage} />}
                    <label className="op-field"><span>{t('resourceAutomation.policy.resourceTypes')}</span><div className="resource-automation-checks">{['影视', '课程', '游戏', '小说', '软件', '通用资源'].map(type => <label key={type}><input type="checkbox" checked={policyDraft.scope.resourceTypes.includes(type)} onChange={event => setPolicyDraft(current => ({ ...current, scope: { ...current.scope, resourceTypes: event.target.checked ? [...current.scope.resourceTypes, type] : current.scope.resourceTypes.filter(item => item !== type) } }))} />{t(`resourceAutomation.types.${type}`)}</label>)}</div></label>
                    <div className="resource-automation-action-list"><div className="resource-automation-action-row resource-automation-action-head"><span>{t('resourceAutomation.policy.action')}</span><span>{t('resourceAutomation.policy.decision')}</span></div>
                        {actions.map(action => <label className="resource-automation-action-row" key={action}><span>{t(`resourceAutomation.actions.${action}`)}</span><select className="tv-field op-input" value={policyDraft.actions[action] || ''} onChange={event => toggleAction(action, event.target.value as '' | 'allow' | 'deny' | 'review')}><option value="">{t('resourceAutomation.policy.missing')}</option>{(['allow', 'review', 'deny'] as const).map(value => <option key={value} value={value}>{t(`resourceAutomation.policy.values.${value}`)}</option>)}</select></label>)}
                    </div>
                    <label className="op-field"><span>{t('resourceAutomation.policy.rightsRef')}</span><input className="tv-field op-input" value={rightsRef} onChange={event => setRightsRef(event.target.value)} maxLength={120} placeholder={t('resourceAutomation.policy.rightsPlaceholder')} /></label>
                    {rightsRef.trim() && <>
                        <div className="op-field"><span>{t('resourceAutomation.policy.rightsActions')}</span><div className="resource-automation-checks">{actions.map(action => <label key={action}><input type="checkbox" checked={rightsActions.includes(action)} onChange={event => setRightsActions(current => event.target.checked ? [...current, action] : current.filter(item => item !== action))} />{t(`resourceAutomation.actions.${action}`)}</label>)}</div></div>
                        <div className="resource-candidate-form-grid"><label className="op-field"><span>{t('resourceAutomation.policy.rightsValidFrom')}</span><input type="datetime-local" className="tv-field op-input" required value={rightsValidFrom} onChange={event => setRightsValidFrom(event.target.value)} /></label>
                            <label className="op-field"><span>{t('resourceAutomation.policy.rightsValidUntil')}</span><input type="datetime-local" className="tv-field op-input" required value={rightsValidUntil} onChange={event => setRightsValidUntil(event.target.value)} /></label></div>
                    </>}
                    <div className="resource-candidate-form-grid"><label className="op-field"><span>{t('resourceAutomation.policy.validFrom')}</span><input type="datetime-local" className="tv-field op-input" value={fromUtc(policyDraft.scope.validFrom)} onChange={event => setPolicyDraft(current => ({ ...current, scope: { ...current.scope, validFrom: toUtc(event.target.value) || null } }))} /></label>
                        <label className="op-field"><span>{t('resourceAutomation.policy.validUntil')}</span><input type="datetime-local" className="tv-field op-input" value={fromUtc(policyDraft.scope.validUntil)} onChange={event => setPolicyDraft(current => ({ ...current, scope: { ...current.scope, validUntil: toUtc(event.target.value) || null } }))} /></label></div>
                    <label className="op-field"><span>{t('resourceAutomation.reason')}</span><input className="tv-field op-input" value={policyReason} onChange={event => setPolicyReason(event.target.value)} maxLength={200} /></label>
                    <div className="op-actions"><Button variant="outline" disabled={busy || !assessmentSelected.length} onClick={() => void previewPolicy()}><Eye className="h-4 w-4" />{t('resourceAutomation.policy.preview')}</Button><Button disabled={busy || !sourceId || !policyReason.trim() || !policyDraft.scope.resourceTypes.length || (!!rightsRef.trim() && (!rightsActions.length || !rightsValidFrom || !rightsValidUntil))} onClick={() => void savePolicy()}>{busy && <IndeterminateSpinner size="sm" label={t('resourceAutomation.saving')} />}{t('resourceAutomation.policy.save')}</Button></div>
                    {preview && <div className="resource-automation-preview" role="status"><strong>{t('resourceAutomation.policy.previewCount', { count: preview.sampleCount })}</strong><span>{Object.entries(preview.summaryCounts).map(([key, value]) => `${t(`resourceAutomation.summary.${key}`)} ${value}`).join(' · ')}</span><span>{t('resourceAutomation.policy.insufficient', { count: preview.insufficientCount })}</span></div>}
                    </div>
                    </details>
                </section>
            </div>}

            {tab === 'assessments' && <section className="resource-automation-section">
                <div className="resource-automation-heading"><div><h3>{t('resourceAutomation.assessments.title')}</h3><p>{t('resourceAutomation.assessments.help')}</p></div></div>
                <div className="resource-automation-table-wrap"><table className="resource-automation-table"><thead><tr><th>{t('resourceAutomation.assessments.select')}</th><th>{t('resourceAutomation.assessments.result')}</th><th>{t('resourceAutomation.assessments.actions')}</th><th>{t('resourceAutomation.assessments.evidence')}</th><th>{t('resourceAutomation.assessments.created')}</th></tr></thead><tbody>
                    {assessments.map(item => <tr key={item.id}><td><input type="checkbox" checked={assessmentSelected.includes(item.sourceRevisionId)} onChange={() => selectAssessment(item.sourceRevisionId)} aria-label={t('resourceAutomation.assessments.selectRevision', { revision: item.revision })} /></td>
                        <td><span className="op-badge">{t(`resourceAutomation.summary.${item.summary}`)}</span><small>{t('resourceAutomation.assessments.revision', { revision: item.revision })}</small>{item.isCurrent === false && <small>{t('resourceAutomation.assessments.historical')}</small>}</td>
                        <td>{Object.entries(item.actionResults || {}).filter(([, result]) => result.decision !== 'not_applicable').map(([action, result]) => <span key={action} className="resource-automation-result"><strong>{t(`resourceAutomation.actions.${action}`, { defaultValue: action })}</strong>: {t(`resourceAutomation.decisions.${result.decision}`, { defaultValue: result.decision })}{result.reasons?.length ? ` · ${result.reasons.map(reason => t(`resourceAutomation.reasons.${reason}`, { defaultValue: reason })).join(', ')}` : ''}</span>)}</td>
                        <td>{item.evidence?.map(({ field }) => t(`resourceAutomation.evidence.${field}`, { defaultValue: field })).join(', ') || t('resourceAutomation.unknown')}</td>
                        <td>{dateOf(item.createdAt, t('resourceAutomation.unknown'))}</td></tr>)}
                </tbody></table></div>
                {!assessments.length && <p className="op-help">{t(sourceId ? 'resourceAutomation.empty.assessments' : 'resourceAutomation.empty.sources')}</p>}
                <div className="op-actions"><span className="op-help">{t('resourceAutomation.assessments.selected', { count: assessmentSelected.length })}</span><Button variant="outline" disabled={busy || !assessmentSelected.length} onClick={() => void replay()}><RotateCcw className="h-4 w-4" />{t('resourceAutomation.assessments.replay')}</Button></div>
                <Pager offset={assessmentOffset} total={assessmentTotal} busy={busy} onChange={setAssessmentOffset} />
            </section>}

            {tab === 'cases' && <section className="resource-automation-section">
                <div className="resource-automation-heading"><div><h3>{t('resourceAutomation.cases.title')}</h3><p>{t('resourceAutomation.cases.help')}</p></div><label className="op-field"><span>{t('resourceAutomation.cases.filter')}</span><select className="tv-field op-input" value={caseFilter} onChange={event => { setCaseFilter(event.target.value); setCaseOffset(0); }}><option value="">{t('resourceAutomation.cases.allActive')}</option><option value="open">{t('resourceAutomation.cases.open')}</option><option value="snoozed">{t('resourceAutomation.cases.snoozed')}</option></select></label></div>
                <div className="resource-automation-cases">{caseItems.map(item => <article className="resource-automation-case" key={item.id}>
                    <div className="resource-automation-case-head"><div><strong>{t(`resourceAutomation.reasons.${item.reasonCode}`, { defaultValue: item.reasonCode })}</strong><small>{sources.find(source => source.id === item.sourceId)?.name || item.sourceId} · {t('resourceAutomation.cases.affected', { count: item.affectedCount })} · v{item.version}</small></div><span className="op-badge">{t(`resourceAutomation.cases.${item.state}`, { defaultValue: item.state })}</span></div>
                    <small>{t('resourceAutomation.cases.lastSeen', { date: dateOf(item.lastSeenAt, t('resourceAutomation.unknown')) })}</small>
                    {selectedCase === item.id && <div className="resource-automation-case-actions"><label className="op-field"><span>{t('resourceAutomation.reason')}</span><input className="tv-field op-input" value={caseReason} onChange={event => setCaseReason(event.target.value)} maxLength={200} /></label><label className="op-field"><span>{t('resourceAutomation.cases.snoozeUntil')}</span><input className="tv-field op-input" type="datetime-local" value={snoozeUntil} onChange={event => setSnoozeUntil(event.target.value)} /></label>
                        <div className="op-actions"><Button size="sm" variant="outline" disabled={busy || !caseReason.trim()} onClick={() => resolveCase(item, 'snooze')}>{t('resourceAutomation.cases.snoozeAction')}</Button><Button size="sm" variant="outline" disabled={busy || !caseReason.trim()} onClick={() => resolveCase(item, 'dismiss')}>{t('resourceAutomation.cases.dismiss')}</Button><Button size="sm" disabled={busy || !caseReason.trim()} onClick={() => resolveCase(item, 'resolve')}><Check className="h-4 w-4" />{t('resourceAutomation.cases.resolve')}</Button></div>
                    </div>}
                    <Button size="sm" variant="ghost" onClick={() => { setCaseReason(''); setSelectedCase(current => current === item.id ? null : item.id); }}>{selectedCase === item.id ? t('resourceAutomation.cases.cancel') : t('resourceAutomation.cases.review')}</Button>
                </article>)}</div>
                {!caseItems.length && <p className="op-help">{t('resourceAutomation.empty.cases')}</p>}
                <Pager offset={caseOffset} total={caseTotal} busy={busy} onChange={setCaseOffset} />
            </section>}
        </div>
    </main>;
}
