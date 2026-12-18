import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiActionError } from '../../services/apiActionError';
import { processingApi, type AssetSet, type InsertionPlanKind, type InsertionPolicy, type InsertionPreview, type InsertionValidationSummary, type ScanPreview } from '../../services/resourceProcessingApi';
import { brandAssetsApi, type BrandAsset } from '../../services/resourceBrandAssetsApi';
import { Button } from '../ui/Button';
import type { ProcessingActions } from './ResourceProcessingDialog';

interface ProcessingProps { actions: ProcessingActions; assets: AssetSet }

function splitValues(value: string) {
    return [...new Set(value.split(/[,，\n]/).map(part => part.trim()).filter(Boolean))];
}

function toggle(ids: string[], id: string) {
    return ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id];
}

export function AdScan({ assets, actions }: ProcessingProps) {
    const { t } = useTranslation();
    const [mode, setMode] = useState<'contains' | 'exact' | 'regex'>('contains');
    const [rules, setRules] = useState('');
    const [scan, setScan] = useState<ScanPreview>();
    const [selected, setSelected] = useState<string[]>([]);
    const matches = scan?.items.filter(item => item.disposition === 'QUARANTINE') ?? [];
    const patterns = rules.split('\n').map(rule => rule.trim()).filter(Boolean);
    const tooMany = patterns.length > 100 || (mode === 'regex' && patterns.length * assets.files.length > 2000);
    const allSelected = selected.length === assets.files.length;

    return <section className="rp-stack">
        <form className="rp-stack" onChange={() => { setScan(undefined); setSelected([]); }} onSubmit={event => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            actions.run(async () => {
                setSelected([]);
                setScan(await processingApi.scan(assets.assetSetId, mode, patterns, splitValues(String(data.get('exceptions'))),
                    splitValues(String(data.get('extensions'))), Number(data.get('depth'))));
            });
        }}>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{t('resourceReview.processing.match')}
                    <select className="op-input" value={mode} onChange={event => setMode(event.target.value as typeof mode)}>
                        {(['contains', 'exact', 'regex'] as const).map(value => <option key={value} value={value}>{t(`resourceReview.processing.${value}`)}</option>)}
                    </select>
                </label>
                <label className="op-field">{t('resourceReview.processing.depth')}
                    <input className="op-input" type="number" name="depth" required min={0} max={64} defaultValue={64} />
                </label>
            </div>
            <label className="op-field">{t('resourceReview.processing.patterns')}
                <textarea className="op-input" rows={3} required value={rules} placeholder={t('resourceReview.processing.example')}
                    onChange={event => setRules(event.target.value)} />
            </label>
            <div className="rp-footer">
                <p className="op-help">{t('resourceReview.processing.fileScope')}</p>
                <Button type="button" size="sm" variant="outline" disabled={mode !== 'contains'} onClick={() => {
                    setRules([...new Set([...patterns, ...t('resourceReview.processing.suggestions').split('\n')])].join('\n'));
                    setScan(undefined);
                    setSelected([]);
                }}>{t('resourceReview.processing.addSuggestions')}</Button>
            </div>
            <div className="resource-candidate-form-grid">
                <label className="op-field">{t('resourceReview.processing.exceptions')}<input name="exceptions" className="op-input" /></label>
                <label className="op-field">{t('resourceReview.processing.extensions')}<input name="extensions" className="op-input" placeholder="txt, url" /></label>
            </div>
            {tooMany && <p role="alert" className="resource-distribution-error">{t('resourceReview.processing.ruleLimit')}</p>}
            <div className="rp-footer"><Button type="submit" variant="outline" disabled={!patterns.length || tooMany || !!scan}>{t('resourceReview.processing.previewScan')}</Button></div>
        </form>
        {scan && <>
            <strong>{t('resourceReview.processing.matches', { total: matches.length, selected: selected.length })}</strong>
            {matches.length > 0 && <div className="rp-list">{matches.map(item => <label className="rp-row" key={item.assetId}>
                <input type="checkbox" checked={selected.includes(item.assetId)} onChange={() => setSelected(toggle(selected, item.assetId))} />
                <bdi>{item.relativePath}</bdi><small>#{item.ruleId}</small>
            </label>)}</div>}
            <p className="resource-queue-warning">{t('resourceReview.processing.versionWarning')}</p>
            {allSelected && <p role="alert" className="resource-distribution-error">{t('resourceReview.processing.keepOne')}</p>}
            <div className="rp-footer"><Button disabled={allSelected} onClick={() => actions.run(async () => {
                const result = await processingApi.confirmScan(scan, selected);
                actions.updated(result.outputVersion, 'CLEANED');
            })}>{t(selected.length ? 'resourceReview.processing.quarantine' : 'resourceReview.processing.keepAll', { total: selected.length })}</Button></div>
        </>}
    </section>;
}

/** 成品校验结论（确认植入后的真实结论，FAILED 必须显式显示为错误态）。 */
interface ValidationRecord {
    candidateId: string;
    planId: string;
    state: 'PASSED' | 'FAILED';
    summary?: InsertionValidationSummary;
}

/** 最近一次确认的校验结论：确认后对话框会切到其它区块，模块级记录让错误态不被冲掉。 */
let lastValidation: ValidationRecord | null = null;

/** 后端文案优先：失败时原样展示后端返回的 error，并附带后端错误码。 */
function describeFailure(cause: unknown, fallback: string) {
    if (cause instanceof ApiActionError) return cause.code ? `${cause.message}（${cause.code}）` : cause.message;
    if (cause instanceof Error && cause.message) return cause.message;
    return fallback;
}

export function AdInsertion({ assets, actions, candidateId, adSets }: ProcessingProps & { candidateId: string; adSets: AssetSet[] }) {
    const { t } = useTranslation();
    const [selection, setSelection] = useState<InsertionPolicy['selection']>('ALL');
    const [planKind, setPlanKind] = useState<InsertionPlanKind>(adSets.length ? 'AD_INSERT' : 'DISCLAIMER_INSERT');
    const [adAssetSetId, setAdAssetSetId] = useState(adSets[0]?.assetSetId ?? '');
    const [brandAssetId, setBrandAssetId] = useState('');
    const [brandAssets, setBrandAssets] = useState<BrandAsset[]>([]);
    const [brandAssetsError, setBrandAssetsError] = useState<string | null>(null);
    const [plan, setPlan] = useState<InsertionPreview>();
    const [confirmed, setConfirmed] = useState<string[]>([]);
    const [key, setKey] = useState(() => crypto.randomUUID());
    const [validation, setValidation] = useState<ValidationRecord | null>(
        () => lastValidation?.candidateId === candidateId ? lastValidation : null);
    const materials = adSets.find(set => set.assetSetId === adAssetSetId);
    const usesAds = planKind !== 'DISCLAIMER_INSERT';
    const usesDisclaimer = planKind !== 'AD_INSERT';
    const result = plan?.result;
    const disclaimerDecisions = result?.disclaimerDecisions ?? [];
    const plannedItems = result ? result.additions.length + disclaimerDecisions.length : 0;
    const oversized = result && assets.files.length + plannedItems - result.replacedAssetIds.length > 2000;

    useEffect(() => {
        if (!usesDisclaimer) return;
        const controller = new AbortController();
        setBrandAssetsError(null);
        void brandAssetsApi.listBrandAssets({ role: 'DISCLAIMER', enabledOnly: true }, controller.signal).then(list => {
            if (controller.signal.aborted) return;
            setBrandAssets(list.assets);
            setBrandAssetId(current => current || list.assets[0]?.id || '');
        }).catch(cause => {
            if (controller.signal.aborted) return;
            setBrandAssetsError(describeFailure(cause, t('resourceReview.brandAssets.loadError')));
        });
        return () => controller.abort();
    }, [usesDisclaimer, t]);

    const resetPlan = () => {
        setKey(crypto.randomUUID());
        setPlan(undefined);
        setConfirmed([]);
        setValidation(null);
        lastValidation = null;
    };

    return <section className="rp-stack">
        <form className="rp-stack" onChange={resetPlan} onSubmit={event => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const policy: InsertionPolicy = {
                planKind,
                adAssetSetId: usesAds ? adAssetSetId : undefined,
                brandAssetId: usesDisclaimer ? brandAssetId : undefined,
                selection: usesAds ? selection : 'ALL',
                targetDirectory: '', maxDepth: Number(data.get('depth')),
                directoryKeywords: splitValues(String(data.get('keywords'))),
                count: usesAds && selection === 'RANDOM' ? Number(data.get('count')) : undefined,
                conflictPolicy: data.get('conflict') as InsertionPolicy['conflictPolicy'],
            };
            actions.run(async () => setPlan(await processingApi.plan(candidateId, assets.assetSetId, policy, key)));
        }}>
            <label className="op-field">{t('resourceReview.processing.planKind')}
                <select className="op-input" value={planKind} onChange={event => setPlanKind(event.target.value as InsertionPlanKind)}>
                    {adSets.length > 0 && <option value="AD_INSERT">{t('resourceReview.processing.planKindAD_INSERT')}</option>}
                    <option value="DISCLAIMER_INSERT">{t('resourceReview.processing.planKindDISCLAIMER_INSERT')}</option>
                    {adSets.length > 0 && <option value="MIXED">{t('resourceReview.processing.planKindMIXED')}</option>}
                </select>
            </label>
            {usesAds && <label className="op-field">{t('resourceReview.processing.materialSet')}
                <select className="op-input" value={adAssetSetId} onChange={event => setAdAssetSetId(event.target.value)}>
                    {adSets.map(set => <option key={set.assetSetId} value={set.assetSetId}>
                        {t('resourceReview.processing.materialVersion', { version: set.version })} · {set.files[0]?.relativePath} · {t('resourceReview.processing.total', { total: set.files.length })}
                    </option>)}
                </select>
            </label>}
            {usesDisclaimer && <label className="op-field">{t('resourceReview.processing.planKindDisclaimerAsset')}
                <select className="op-input" required value={brandAssetId} onChange={event => setBrandAssetId(event.target.value)}>
                    <option value="">{t('resourceReview.processing.planKindDisclaimerAssetEmpty')}</option>
                    {brandAssets.map(asset => <option key={asset.id} value={asset.id}>
                        {asset.assetKey} · v{asset.version} · {asset.language}
                    </option>)}
                </select>
            </label>}
            {brandAssetsError && <p role="alert" className="resource-distribution-error">{brandAssetsError}</p>}
            <div className="resource-candidate-form-grid">
                {usesAds && <label className="op-field">{t('resourceReview.processing.selection')}
                    <select className="op-input" value={selection} onChange={event => setSelection(event.target.value as typeof selection)}>
                        <option value="ALL">{t('resourceReview.processing.all')}</option><option value="RANDOM">{t('resourceReview.processing.random')}</option>
                    </select>
                </label>}
                {usesAds && selection === 'RANDOM' && <label className="op-field">{t('resourceReview.processing.quantity')}
                    <input required type="number" name="count" className="op-input" defaultValue={1} min={1} max={Math.min(1000, materials?.files.length ?? 1)} />
                </label>}
                <label className="op-field">{t('resourceReview.processing.conflict')}
                    <select name="conflict" className="op-input" defaultValue="SKIP">
                        {['SKIP', 'RENAME', 'REPLACE'].map(action => <option key={action} value={action}>{t(`resourceReview.processing.${action}`)}</option>)}
                    </select>
                </label>
                <label className="op-field">{t('resourceReview.processing.depth')}
                    <input required type="number" name="depth" className="op-input" defaultValue={0} min={0} max={32} />
                </label>
                <label className="op-field">{t('resourceReview.processing.keywords')}<input name="keywords" className="op-input" /></label>
            </div>
            <div className="rp-footer"><Button variant="outline" type="submit" disabled={!!plan || (usesDisclaimer && !brandAssetId)}>
                {t('resourceReview.processing.previewInsert')}
            </Button></div>
        </form>
        {plan && result && <>
            <strong>{t('resourceReview.processing.decisions', { total: result.additions.length, skipped: result.skipped.length })}</strong>
            {(result.additions.length > 0 || result.skipped.length > 0) && <div className="rp-list">
                {[...result.additions, ...result.skipped].map(item => {
                    const replacement = item.replacedAssetId;
                    return <label className="rp-row" key={item.relativePath}>
                        {replacement && <input type="checkbox" checked={confirmed.includes(replacement)} onChange={() => setConfirmed(toggle(confirmed, replacement))} />}
                        <bdi>{item.relativePath}</bdi>
                        <small>{t(`resourceReview.processing.${item.conflictResult}`)}</small>
                    </label>;
                })}
            </div>}
            {disclaimerDecisions.length > 0 && <>
                <strong>{t('resourceReview.processing.planKindDisclaimerDecisions')}</strong>
                <div className="rp-list">
                    {disclaimerDecisions.map(item => <div className="rp-row" key={item.relativePath}>
                        <bdi>{item.relativePath}</bdi>
                        <small>{item.renamed
                            ? t('resourceReview.processing.planKindDisclaimerRenamed')
                            : t('resourceReview.processing.planKindDisclaimerKept')}</small>
                    </div>)}
                </div>
            </>}
            {oversized ? <p role="alert" className="resource-distribution-error">{t('resourceReview.processing.tooMany')}</p>
                : plannedItems > 0 && <p className="resource-queue-warning">{t('resourceReview.processing.versionWarning')}</p>}
            <div className="rp-footer"><Button disabled={oversized || !plannedItems || confirmed.length !== result.replacedAssetIds.length}
                onClick={() => actions.run(async () => {
                    const output = await processingApi.confirmInsertion(plan, confirmed);
                    const state = output.validationState ?? 'PASSED';
                    const record: ValidationRecord = { candidateId, planId: plan.insertionPlanId, state, summary: output.validationSummary };
                    lastValidation = record;
                    setValidation(record);
                    if (state === 'FAILED') return;
                    actions.updated(output.outputVersion, 'BRANDED');
                })}>{t('resourceReview.processing.confirmInsert')}</Button></div>
        </>}
        {validation && <>
            <strong>{t('resourceReview.processing.planKindValidationTitle')}</strong>
            {validation.state === 'FAILED'
                ? <div role="alert" className="resource-distribution-error">
                    <p>{t('resourceReview.processing.planKindValidationFailed')}</p>
                    <p>{t('resourceReview.processing.planKindValidationFailureCodes')}</p>
                    <ul>
                        {(validation.summary?.failureCodes ?? []).map(code => <li key={code}>{code}</li>)}
                    </ul>
                    {!(validation.summary?.failureCodes ?? []).length && <p>{t('resourceReview.processing.planKindValidationNoFailures')}</p>}
                    <p>{t('resourceReview.processing.planKindValidationCounts', {
                        total: validation.summary?.totalItems ?? 0,
                        ad: validation.summary?.adItems ?? 0,
                        disclaimer: validation.summary?.disclaimerItems ?? 0,
                    })}</p>
                </div>
                : <p role="status" className="op-tone-success">{t('resourceReview.processing.planKindValidationPassed')}</p>}
        </>}
    </section>;
}
