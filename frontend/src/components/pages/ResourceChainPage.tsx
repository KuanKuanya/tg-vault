import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, EyeOff, Globe, ListChecks, Package, Play, RefreshCw, RotateCcw, ShieldAlert, ShieldCheck } from "../ui/icons";
import { Button } from "../ui/Button";
import { ApiActionError } from "../../services/apiActionError";
import { processingApi, type LocalFile } from "../../services/resourceProcessingApi";
import {
    resourceChainApi,
    type BackfillProgress,
    type BackfillSummary,
    type BindingRecord,
    type ChainCandidate,
    type ChainOverview,
    type ChainOverviewParseJob,
    type ChainOverviewTask,
    type ChainSource,
    type ChainTask,
    type DeliverySelectionRecord,
    type EditionDeliveryStatus,
    type LocalAssetImportResult,
    type MasterBundle,
} from "../../services/resourceChainApi";
import {
    resourceSourcesApi,
    SOURCE_KINDS,
    type CollectionTask,
    type DeadLetter,
    type SourceView,
} from "../../services/resourceSourcesApi";
import {
    resourceImagesApi,
    type ImagePreview,
    type ImageUsage,
} from "../../services/resourceImagesApi";
import "./ResourceChainPage.css";

type ScenarioTab = "normal" | "error" | "recovery";
type StepState = "normal" | "error" | "pending" | "unknown";
type ActionError = { message: string; code: string | null };

const SCENARIO_TABS: ScenarioTab[] = ["normal", "error", "recovery"];
const FAILED_STATES = ["failed", "dead"];
/** 轮询上限约 20 秒，每 1.5 秒一次。 */
const POLL_INTERVAL_MS = 1500;
const POLL_TIMEOUT_MS = 20000;

function delay(ms: number): Promise<void> {
    return new Promise(resolve => { window.setTimeout(resolve, ms); });
}

/** 生成 UUID：浏览器不支持 crypto.randomUUID 时退回到等价实现。 */
function newUuid(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, character => {
        const random = Math.floor(Math.random() * 16);
        const value = character === "x" ? random : (random & 0x3) | 0x8;
        return value.toString(16);
    });
}

/** 后端错误必须原样呈现：既显示 error 文案，也显示 code。 */
function toActionError(error: unknown, fallback: string): ActionError {
    if (error instanceof ApiActionError) return { message: error.message, code: error.code ?? null };
    if (error instanceof Error && error.message) return { message: error.message, code: null };
    return { message: fallback, code: null };
}

export function ResourceChainPage() {
    const { t } = useTranslation();
    const copy = useCallback((key: string, options?: Record<string, unknown>) => t(`resourceChain.${key}`, options), [t]);

    const [sources, setSources] = useState<ChainSource[]>([]);
    const [sourceId, setSourceId] = useState("");
    const [overview, setOverview] = useState<ChainOverview | null>(null);
    const [overviewFailed, setOverviewFailed] = useState(false);
    const [backfill, setBackfill] = useState<BackfillProgress | null>(null);
    const [backfillFailed, setBackfillFailed] = useState(false);
    const [loading, setLoading] = useState(false);
    const [tab, setTab] = useState<ScenarioTab>("normal");
    const [actionError, setActionError] = useState<ActionError | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [refreshKey, setRefreshKey] = useState(0);
    const mountedRef = useRef(true);

    // StrictMode 会重复挂载副作用：挂载时必须把标记重新置回 true。
    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    const load = useCallback(async (signal: AbortSignal) => {
        setLoading(true);
        const [sourceResult, overviewResult, backfillResult] = await Promise.allSettled([
            resourceChainApi.listSources(signal),
            resourceChainApi.readOverview(sourceId, signal),
            resourceChainApi.readBackfillProgress(signal),
        ]);
        if (signal.aborted || !mountedRef.current) return;
        setSources(sourceResult.status === "fulfilled" ? sourceResult.value : []);
        if (overviewResult.status === "fulfilled") {
            setOverview(overviewResult.value);
            setOverviewFailed(false);
        } else {
            setOverview(null);
            setOverviewFailed(true);
        }
        if (backfillResult.status === "fulfilled") {
            setBackfill(backfillResult.value);
            setBackfillFailed(false);
        } else {
            setBackfill(null);
            setBackfillFailed(true);
        }
        setLoading(false);
    }, [sourceId]);

    useEffect(() => {
        const controller = new AbortController();
        void load(controller.signal);
        return () => controller.abort();
    }, [load, refreshKey]);

    /** 动作之后重新拉取总览与存量迁移进度，保证页面显示的是后端事实。 */
    const reloadOverview = useCallback(async () => {
        const [overviewResult, backfillResult] = await Promise.allSettled([
            resourceChainApi.readOverview(sourceId),
            resourceChainApi.readBackfillProgress(),
        ]);
        if (!mountedRef.current) return;
        if (overviewResult.status === "fulfilled") {
            setOverview(overviewResult.value);
            setOverviewFailed(false);
        } else {
            setOverviewFailed(true);
        }
        if (backfillResult.status === "fulfilled") {
            setBackfill(backfillResult.value);
            setBackfillFailed(false);
        } else {
            setBackfillFailed(true);
        }
    }, [sourceId]);

    const failedTasks = useMemo(
        () => (overview?.tasks ?? []).filter(task => FAILED_STATES.includes(task.state)),
        [overview],
    );
    const queuedTasks = useMemo(
        () => (overview?.tasks ?? []).filter(task => task.state === "queued" || task.state === "paused"),
        [overview],
    );
    const failedJobs = useMemo(
        () => (overview?.parseJobs ?? []).filter(job => FAILED_STATES.includes(job.state)),
        [overview],
    );
    const steps = useMemo(() => {
        const unknownDetail = copy("unknown");
        const build = (
            key: string,
            label: string,
            count: number | null,
            state: StepState,
        ) => ({ key, label, count, state, detail: unknownDetail });
        if (!overview) {
            return [
                build("collection", copy("steps.collection"), null, "unknown"),
                build("revision", copy("steps.revision"), null, "unknown"),
                build("parse", copy("steps.parse"), null, "unknown"),
                build("candidate", copy("steps.candidate"), null, "unknown"),
                build("master", copy("steps.master"), null, "unknown"),
                build("asset", copy("steps.asset"), null, "unknown"),
                build("delivery", copy("steps.delivery"), null, "unknown"),
                build("backfill", copy("steps.backfill"), null, "unknown"),
            ];
        }
        const counters = overview.counters;
        const boundMasters = new Set(overview.candidates.map(item => item.masterId).filter(Boolean)).size;
        const backfillState: StepState = backfillFailed ? "unknown" : backfill && backfill.pending > 0 ? "pending" : "normal";
        return [
            build("collection", copy("steps.collection"), overview.tasks.length, counters.tasksFailed > 0 ? "error" : "normal"),
            build("revision", copy("steps.revision"), overview.revisions.length, counters.revisionsPending > 0 ? "pending" : "normal"),
            build("parse", copy("steps.parse"), overview.parseJobs.length, counters.parseJobsFailed + counters.parseJobsDead > 0 ? "error" : "normal"),
            build("candidate", copy("steps.candidate"), overview.candidates.length, counters.candidatesUnbound > 0 ? "pending" : "normal"),
            build("master", copy("steps.master"), boundMasters, counters.candidatesUnbound > 0 ? "pending" : "normal"),
            build("asset", copy("steps.asset"), overview.assetHeads.length, counters.editionsWithoutAsset > 0 ? "pending" : "normal"),
            build("delivery", copy("steps.delivery"), overview.deliverySelections.length, counters.editionsWithoutSelection > 0 ? "pending" : "normal"),
            build("backfill", copy("steps.backfill"), backfillFailed ? null : backfill?.pending ?? null, backfillState),
        ];
    }, [overview, backfill, backfillFailed, copy]);

    const stateLabel = (state: StepState) => {
        if (state === "error") return copy("steps.error");
        if (state === "pending") return copy("steps.pending");
        if (state === "unknown") return copy("unknown");
        return copy("steps.normal");
    };

    const stateClass = (state: StepState) => {
        if (state === "error") return "op-badge--danger";
        if (state === "pending") return "op-badge--warning";
        if (state === "unknown") return "";
        return "op-badge--success";
    };

    const renderActionError = () => actionError && (
        <div className="op-notice op-notice--danger" role="alert">
            <span>{actionError.message}</span>
            {actionError.code && <span className="op-badge op-badge--danger">{actionError.code}</span>}
        </div>
    );

    return <section className="resource-chain-page tv-operations" aria-labelledby="resource-chain-title">
        <header className="op-page-heading">
            <div>
                <span className="op-eyebrow"><ListChecks size={15} /> {copy("eyebrow")}</span>
                <h1 id="resource-chain-title">{copy("title")}</h1>
                <p>{copy("intro")}</p>
            </div>
            <div className="op-actions">
                <label className="op-field" htmlFor="resource-chain-source">
                    {copy("sourceLabel")}
                    <select id="resource-chain-source" className="op-input" value={sourceId}
                        onChange={event => setSourceId(event.target.value)}>
                        <option value="">{copy("sourceAll")}</option>
                        {sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}
                    </select>
                </label>
                <Button variant="outline" disabled={loading} onClick={() => setRefreshKey(value => value + 1)}>
                    <RefreshCw size={16} />{copy("refresh")}
                </Button>
            </div>
        </header>

        {(overviewFailed || backfillFailed) && <div className="op-notice op-notice--danger" role="alert">{copy("loadError")}</div>}
        {notice && <div className="op-notice op-notice--success" role="status"><span>{notice}</span></div>}
        {renderActionError()}

        <section className="resource-chain-steps" aria-label={copy("steps.label")}>
            {steps.map(step => <article key={step.key} className="tv-panel op-panel resource-chain-step">
                <span className="resource-chain-step-label">{step.label}</span>
                <strong className="resource-chain-step-count">{step.count === null ? copy("unknown") : step.count}</strong>
                <span className={`op-badge ${stateClass(step.state)}`}>{stateLabel(step.state)}</span>
            </article>)}
        </section>

        <div className="resource-chain-tabs" role="tablist" aria-label={copy("tabs.label")}>
            {SCENARIO_TABS.map(item => <button key={item} type="button" role="tab"
                aria-selected={tab === item}
                className={tab === item ? "is-active" : ""}
                onClick={() => setTab(item)}>
                {copy(`tabs.${item}`)}
            </button>)}
        </div>

        {tab === "normal" && <NormalScenario
            copy={copy}
            sources={sources}
            sourceId={sourceId}
            onReload={reloadOverview}
            onError={setActionError}
            onNotice={setNotice}
        />}
        {tab === "error" && <ErrorScenario
            copy={copy}
            sourceId={sourceId}
            failedTasks={failedTasks}
            queuedTasks={queuedTasks}
            failedJobs={failedJobs}
            onReload={reloadOverview}
            onError={setActionError}
            onNotice={setNotice}
        />}
        {tab === "recovery" && <RecoveryScenario
            copy={copy}
            overview={overview}
            backfill={backfill}
            backfillFailed={backfillFailed}
            failedJobs={failedJobs}
            onReload={reloadOverview}
            onError={setActionError}
            onNotice={setNotice}
        />}
    </section>;
}

type ScenarioCopy = (key: string, options?: Record<string, unknown>) => string;

interface ScenarioProps {
    copy: ScenarioCopy;
    onReload: () => Promise<void>;
    onError: (error: ActionError | null) => void;
    onNotice: (notice: string | null) => void;
}

/** 正常场景：投递一次手动采集，并沿主链路逐步落库。 */
function NormalScenario({ copy, sources, sourceId, onReload, onError, onNotice }: ScenarioProps & {
    sources: ChainSource[];
    sourceId: string;
}) {
    const [form, setForm] = useState(() => ({
        title: copy("normal.defaultTitle"),
        body: copy("normal.defaultBody"),
        resourceType: copy("normal.defaultResourceType"),
        category: copy("normal.defaultCategory"),
        releaseYear: "2024",
        externalKey: "",
    }));
    const [phase, setPhase] = useState<"idle" | "creating" | "running" | "polling" | "done">("idle");
    const [task, setTask] = useState<ChainTask | null>(null);
    const [ingest, setIngest] = useState<{ itemCount: number; revisionsCreated: number; parseJobsEnqueued: number } | null>(null);
    const [parseJob, setParseJob] = useState<ChainOverviewParseJob | null>(null);
    const [candidate, setCandidate] = useState<ChainCandidate | null>(null);
    const [externalKey, setExternalKey] = useState<string | null>(null);
    const [master, setMaster] = useState<MasterBundle | null>(null);
    const [binding, setBinding] = useState<BindingRecord | null>(null);
    const [imported, setImported] = useState<LocalAssetImportResult | null>(null);
    const [files, setFiles] = useState<{ status: "idle" | "loading" | "ready" | "error"; items: LocalFile[] }>({ status: "idle", items: [] });
    const [pickedFileId, setPickedFileId] = useState("");
    const [editionStatus, setEditionStatus] = useState<EditionDeliveryStatus | null>(null);
    const [pickedAssetSetId, setPickedAssetSetId] = useState("");
    const [selection, setSelection] = useState<DeliverySelectionRecord | null>(null);
    const [siteKey, setSiteKey] = useState("default");
    const [busy, setBusy] = useState(false);

    const editionId = imported?.editionId ?? master?.editions[0]?.id ?? candidate?.editionId ?? null;

    const deliver = useCallback(async () => {
        onError(null);
        onNotice(null);
        if (!sourceId) {
            onError({ message: copy("normal.sourceRequired"), code: null });
            return;
        }
        const title = form.title.trim();
        if (!title) {
            onError({ message: copy("normal.titleRequired"), code: null });
            return;
        }
        const year = Number.parseInt(form.releaseYear, 10);
        const key = form.externalKey.trim() || `manual:${newUuid()}`;
        setPhase("creating");
        setTask(null);
        setIngest(null);
        setParseJob(null);
        setCandidate(null);
        setExternalKey(key);
        try {
            const created = await resourceChainApi.createManualTask({
                sourceId,
                items: [{
                    externalKey: key,
                    contentType: "manual",
                    title,
                    body: form.body.trim(),
                    payload: {
                        resources: [{
                            title,
                            description: null,
                            resourceType: form.resourceType.trim() || "generic",
                            category: form.category.trim() || null,
                            tags: [],
                            releaseYear: Number.isFinite(year) ? year : null,
                            sources: [],
                            confidence: 0.9,
                        }],
                    },
                    sourceOrder: { sequence: 1 },
                }],
            });
            setTask(created.task);
            setPhase("running");
            const run = await resourceChainApi.runTask(created.task.id);
            setTask(run.task);
            setIngest(run.ingest);
            setPhase("polling");
            const deadline = Date.now() + POLL_TIMEOUT_MS;
            let candidateFound = false;
            let lastJob: ChainOverviewParseJob | null = null;
            while (Date.now() < deadline) {
                await delay(POLL_INTERVAL_MS);
                const snapshot = await resourceChainApi.readOverview(sourceId);
                const job = snapshot.parseJobs.find(item => item.externalKey === key) ?? null;
                const found = snapshot.candidates.find(item => item.externalKey.startsWith(key)) ?? null;
                lastJob = job;
                setParseJob(job);
                setCandidate(found);
                await onReload();
                if (found) {
                    candidateFound = true;
                    break;
                }
                // 解析任务已经失败就没有候选了，继续等只会给出"仍在排队"的错误提示。
                if (job && FAILED_STATES.includes(job.state)) break;
            }
            setPhase("done");
            if (!candidateFound) {
                if (lastJob && FAILED_STATES.includes(lastJob.state)) {
                    onNotice(copy("normal.parseFailed", { state: lastJob.state, code: lastJob.lastErrorCode ?? "unknown" }));
                } else {
                    onNotice(copy("normal.pollTimeout"));
                }
            }
        } catch (error) {
            setPhase("idle");
            onError(toActionError(error, copy("common.actionFailed")));
        }
    }, [copy, form, onError, onNotice, onReload, sourceId]);

    const createMaster = useCallback(async () => {
        onError(null);
        onNotice(null);
        if (!candidate) {
            onError({ message: copy("normal.needCandidate"), code: null });
            return;
        }
        setBusy(true);
        try {
            const bundle = await resourceChainApi.createMaster({
                title: candidate.title,
                resourceType: candidate.resourceType || "generic",
                candidateId: candidate.id,
                createdByType: "manual",
            });
            setMaster(bundle);
            onNotice(copy("normal.masterCreated", { id: bundle.master.id, edition: bundle.editions[0]?.id ?? "" }));
            await onReload();
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [candidate, copy, onError, onNotice, onReload]);

    /** 批准候选：资产导入要求候选状态为 approved，M1 链路没有审批入口，这里复用既有候选审核接口。 */
    const approveCandidate = useCallback(async () => {
        onError(null);
        onNotice(null);
        if (!candidate) {
            onError({ message: copy("normal.needCandidate"), code: null });
            return;
        }
        setBusy(true);
        try {
            await resourceChainApi.reviewCandidate(candidate.id, "approved");
            setCandidate(previous => (previous ? { ...previous, status: "approved" } : previous));
            onNotice(copy("normal.approved"));
            await onReload();
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [candidate, copy, onError, onNotice, onReload]);

    const bindEdition = useCallback(async () => {
        onError(null);
        onNotice(null);
        if (!candidate || !master) {
            onError({ message: copy("normal.needMaster"), code: null });
            return;
        }
        setBusy(true);
        try {
            const bundle = await resourceChainApi.readMaster(master.master.id);
            const edition = bundle.editions[0];
            if (!edition) {
                onError({ message: copy("normal.noEdition"), code: null });
                return;
            }
            const result = await resourceChainApi.bindCandidate(bundle.master.id, {
                candidateId: candidate.id,
                editionId: edition.id,
                masterId: bundle.master.id,
                bindingKind: "PRIMARY",
                scopeKey: "default",
                state: "active",
                expectedMasterVersion: bundle.master.version,
                expectedEditionVersion: edition.version,
                confidence: 0.9,
                reasonCode: "MANUAL_ACCEPTANCE",
            });
            setBinding(result.binding);
            onNotice(copy("normal.bound", { id: result.binding.id }));
            await onReload();
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [candidate, copy, master, onError, onNotice, onReload]);

    const loadFiles = useCallback(async () => {
        setFiles({ status: "loading", items: [] });
        setPickedFileId("");
        const controller = new AbortController();
        try {
            const page = await processingApi.files("", 0, controller.signal);
            if (!controller.signal.aborted) setFiles({ status: "ready", items: page.items });
        } catch {
            if (!controller.signal.aborted) setFiles({ status: "error", items: [] });
        }
    }, []);

    const importAsset = useCallback(async () => {
        onError(null);
        onNotice(null);
        if (!candidate) {
            onError({ message: copy("normal.needCandidate"), code: null });
            return;
        }
        if (!pickedFileId) {
            onError({ message: copy("normal.needFile"), code: null });
            return;
        }
        setBusy(true);
        try {
            const result = await resourceChainApi.importLocalBatch(candidate.id, [pickedFileId]);
            setImported(result);
            onNotice(copy("normal.assetImported", { assetSet: result.assetSetId, edition: result.editionId ?? "" }));
            await onReload();
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [candidate, copy, onError, onNotice, onReload, pickedFileId]);

    const loadEditionStatus = useCallback(async () => {
        onError(null);
        onNotice(null);
        if (!editionId) {
            onError({ message: copy("normal.needEdition"), code: null });
            return;
        }
        setBusy(true);
        try {
            const status = await resourceChainApi.readEditionDelivery(editionId);
            setEditionStatus(status);
            const ready = status.assetSets.filter(set => set.status === "READY" && set.isCurrent);
            setPickedAssetSetId(ready[0]?.id ?? "");
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [copy, editionId, onError, onNotice]);

    const writeSelection = useCallback(async () => {
        onError(null);
        onNotice(null);
        if (!editionId) {
            onError({ message: copy("normal.needEdition"), code: null });
            return;
        }
        if (!pickedAssetSetId) {
            onError({ message: copy("normal.needAssetSet"), code: null });
            return;
        }
        setBusy(true);
        try {
            const assetSet = editionStatus?.assetSets.find(item => item.id === pickedAssetSetId);
            const saved = await resourceChainApi.upsertDeliverySelection({
                siteKey: siteKey.trim() || "default",
                editionId,
                assetSetId: pickedAssetSetId,
                manifestDigest: assetSet?.contentFingerprint ?? null,
            });
            setSelection(saved);
            const status = await resourceChainApi.readEditionDelivery(editionId);
            setEditionStatus(status);
            onNotice(copy("normal.selectionWritten", { version: saved.version }));
            await onReload();
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [copy, editionId, editionStatus, onError, onNotice, onReload, pickedAssetSetId, siteKey]);

    const readyAssetSets = (editionStatus?.assetSets ?? []).filter(set => set.status === "READY" && set.isCurrent);

    return <>
        <section className="tv-panel op-panel resource-chain-panel">
            <div className="op-section-heading">
                <div><h2><Play size={17} />{copy("normal.title")}</h2><p>{copy("normal.intro")}</p></div>
            </div>
            <div className="resource-chain-form">
                <label className="op-field" htmlFor="resource-chain-source-field">{copy("normal.source")}
                    <select id="resource-chain-source-field" className="op-input" value={sourceId} disabled>
                        {sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}
                    </select>
                </label>
                <label className="op-field" htmlFor="resource-chain-title-field">{copy("normal.titleField")}
                    <input id="resource-chain-title-field" className="op-input" value={form.title}
                        onChange={event => setForm({ ...form, title: event.target.value })} />
                </label>
                <label className="op-field" htmlFor="resource-chain-body-field">{copy("normal.bodyField")}
                    <textarea id="resource-chain-body-field" className="op-input" rows={3} value={form.body}
                        onChange={event => setForm({ ...form, body: event.target.value })} />
                </label>
                <label className="op-field" htmlFor="resource-chain-type-field">{copy("normal.resourceTypeField")}
                    <input id="resource-chain-type-field" className="op-input" value={form.resourceType}
                        onChange={event => setForm({ ...form, resourceType: event.target.value })} />
                </label>
                <label className="op-field" htmlFor="resource-chain-category-field">{copy("normal.categoryField")}
                    <input id="resource-chain-category-field" className="op-input" value={form.category}
                        onChange={event => setForm({ ...form, category: event.target.value })} />
                </label>
                <label className="op-field" htmlFor="resource-chain-year-field">{copy("normal.releaseYearField")}
                    <input id="resource-chain-year-field" className="op-input" inputMode="numeric" value={form.releaseYear}
                        onChange={event => setForm({ ...form, releaseYear: event.target.value })} />
                </label>
                <label className="op-field" htmlFor="resource-chain-key-field">{copy("normal.externalKeyField")}
                    <input id="resource-chain-key-field" className="op-input" placeholder={copy("normal.externalKeyPlaceholder")}
                        value={form.externalKey} onChange={event => setForm({ ...form, externalKey: event.target.value })} />
                </label>
            </div>
            <p className="op-help">{copy("normal.externalKeyHint")}</p>
            <div className="op-actions">
                <Button disabled={phase !== "idle" && phase !== "done"} onClick={() => void deliver()}>
                    {phase === "idle" || phase === "done" ? copy("normal.submit") : copy("normal.submitting")}
                </Button>
            </div>

            {phase !== "idle" && <div className="resource-chain-result">
                <h3>{copy("normal.resultTitle")}</h3>
                <dl className="resource-chain-facts">
                    <div><dt>{copy("normal.phase")}</dt><dd>{copy(`normal.phase_${phase}`)}</dd></div>
                    <div><dt>{copy("normal.taskState")}</dt><dd>{task ? task.state : copy("unknown")}</dd></div>
                    <div><dt>{copy("normal.externalKey")}</dt><dd>{externalKey ?? copy("unknown")}</dd></div>
                    <div><dt>{copy("normal.revisions")}</dt><dd>{ingest ? ingest.revisionsCreated : copy("unknown")}</dd></div>
                    <div><dt>{copy("normal.parseJob")}</dt><dd>{parseJob ? `${parseJob.state}` : copy("unknown")}</dd></div>
                    <div><dt>{copy("normal.candidate")}</dt><dd>{candidate ? `${candidate.title} · ${candidate.status}` : copy("unknown")}</dd></div>
                </dl>
            </div>}
        </section>

        <section className="tv-panel op-panel resource-chain-panel">
            <div className="op-section-heading">
                <div><h2><Package size={17} />{copy("normal.actionsTitle")}</h2><p>{copy("normal.actionsIntro")}</p></div>
            </div>
            <div className="op-actions">
                <Button variant="outline" disabled={busy || !candidate} onClick={() => void createMaster()}>
                    {copy("normal.createMaster")}
                </Button>
                <Button variant="outline" disabled={busy || !candidate || candidate.status === "approved"} onClick={() => void approveCandidate()}>
                    {copy("normal.approveCandidate")}
                </Button>
                <Button variant="outline" disabled={busy || !candidate || !master} onClick={() => void bindEdition()}>
                    {copy("normal.bindEdition")}
                </Button>
                <Button variant="outline" disabled={busy || !candidate} onClick={() => void loadFiles()}>
                    {copy("normal.importAsset")}
                </Button>
                <Button variant="outline" disabled={busy || !editionId} onClick={() => void loadEditionStatus()}>
                    {copy("normal.loadDeliveryStatus")}
                </Button>
            </div>

            {master && <div className="resource-chain-result">
                <h3>{copy("normal.masterTitle")}</h3>
                <dl className="resource-chain-facts">
                    <div><dt>{copy("normal.masterId")}</dt><dd>{master.master.id}</dd></div>
                    <div><dt>{copy("normal.masterVersion")}</dt><dd>{master.master.version}</dd></div>
                    <div><dt>{copy("normal.editionId")}</dt><dd>{master.editions[0]?.id ?? copy("unknown")}</dd></div>
                    <div><dt>{copy("normal.binding")}</dt><dd>{binding ? binding.id : copy("normal.bindingPending")}</dd></div>
                </dl>
            </div>}

            {files.status === "loading" && <p role="status" className="op-help">{copy("loading")}</p>}
            {files.status === "error" && <p className="op-inline-error" role="alert">{copy("normal.filesError")}</p>}
            {files.status === "ready" && !files.items.length && <p className="op-help">{copy("normal.filesEmpty")}</p>}
            {files.status === "ready" && files.items.length > 0 && <div className="resource-chain-files">
                <label className="op-field" htmlFor="resource-chain-file">{copy("normal.pickFile")}
                    <select id="resource-chain-file" className="op-input" value={pickedFileId}
                        onChange={event => setPickedFileId(event.target.value)}>
                        <option value="">{copy("normal.pickFileEmpty")}</option>
                        {files.items.map(file => <option key={file.fileId} value={file.fileId}>{file.name}</option>)}
                    </select>
                </label>
                <div className="op-actions">
                    <Button disabled={busy || !pickedFileId} onClick={() => void importAsset()}>{copy("normal.importSelected")}</Button>
                </div>
            </div>}
            {imported && <div className="resource-chain-result">
                <h3>{copy("normal.assetTitle")}</h3>
                <dl className="resource-chain-facts">
                    <div><dt>{copy("normal.assetSetId")}</dt><dd>{imported.assetSetId}</dd></div>
                    <div><dt>{copy("normal.editionId")}</dt><dd>{imported.editionId ?? copy("unknown")}</dd></div>
                    <div><dt>{copy("normal.assetStatus")}</dt><dd>{imported.status}</dd></div>
                </dl>
            </div>}

            {editionStatus && <div className="resource-chain-result">
                <h3>{copy("normal.deliveryTitle")}</h3>
                <dl className="resource-chain-facts">
                    <div><dt>{copy("normal.ready")}</dt><dd>{editionStatus.ready ? copy("normal.readyYes") : copy("normal.readyNo")}</dd></div>
                    <div><dt>{copy("normal.blockers")}</dt><dd>{editionStatus.blockers.length ? editionStatus.blockers.join(", ") : copy("normal.noBlockers")}</dd></div>
                </dl>
                <div className="resource-chain-form">
                    <label className="op-field" htmlFor="resource-chain-site">{copy("normal.siteKey")}
                        <input id="resource-chain-site" className="op-input" value={siteKey}
                            onChange={event => setSiteKey(event.target.value)} />
                    </label>
                    <label className="op-field" htmlFor="resource-chain-asset-set">{copy("normal.assetSetLabel")}
                        <select id="resource-chain-asset-set" className="op-input" value={pickedAssetSetId}
                            onChange={event => setPickedAssetSetId(event.target.value)}>
                            <option value="">{copy("normal.assetSetEmpty")}</option>
                            {readyAssetSets.map(set => <option key={set.id} value={set.id}>
                                {`${set.kind} · v${set.version}`}
                            </option>)}
                        </select>
                    </label>
                </div>
                {!readyAssetSets.length && <p className="op-help">{copy("normal.assetSetEmpty")}</p>}
                <div className="op-actions">
                    <Button disabled={busy || !readyAssetSets.length} onClick={() => void writeSelection()}>
                        {copy("normal.confirmSelection")}
                    </Button>
                </div>
                {selection && <dl className="resource-chain-facts">
                    <div><dt>{copy("normal.selectionVersion")}</dt><dd>{selection.version}</dd></div>
                    <div><dt>{copy("normal.manifestDigest")}</dt><dd>{selection.manifestDigest}</dd></div>
                </dl>}
            </div>}
        </section>

        <M6SourceKindStep onError={onError} onNotice={onNotice} />
    </>;
}

/** 异常场景：列出真实失败项，并提供两个可复现的异常入口。 */
function ErrorScenario({ copy, sourceId, failedTasks, queuedTasks, failedJobs, onReload, onError, onNotice }: ScenarioProps & {
    sourceId: string;
    failedTasks: ChainOverviewTask[];
    queuedTasks: ChainOverviewTask[];
    failedJobs: ChainOverviewParseJob[];
}) {
    const [busy, setBusy] = useState(false);

    const retryJob = useCallback(async (jobId: string) => {
        onError(null);
        onNotice(null);
        setBusy(true);
        try {
            const result = await resourceChainApi.retryParseJob(jobId);
            onNotice(copy("error.retried", { state: result.state }));
            await onReload();
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [copy, onError, onNotice, onReload]);

    const recoverLeases = useCallback(async () => {
        onError(null);
        onNotice(null);
        setBusy(true);
        try {
            const result = await resourceChainApi.recoverLeases();
            onNotice(copy("error.recovered", { count: result.recovered }));
            await onReload();
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [copy, onError, onNotice, onReload]);

    const cancelTask = useCallback(async (taskId: string) => {
        onError(null);
        onNotice(null);
        setBusy(true);
        try {
            const task = await resourceChainApi.cancelTask(taskId);
            onNotice(copy("error.cancelled", { state: task.state }));
            await onReload();
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [copy, onError, onNotice, onReload]);

    /** 可复现异常一：缺外部键的原始条目，后端返回 400 INVALID_INPUT。 */
    const triggerMissingKey = useCallback(async () => {
        onError(null);
        onNotice(null);
        if (!sourceId) {
            onError({ message: copy("normal.sourceRequired"), code: null });
            return;
        }
        setBusy(true);
        try {
            const created = await resourceChainApi.createManualTask({
                sourceId,
                items: [{ externalKey: "", contentType: "manual", title: copy("error.missingKeyTitle"), body: copy("error.missingKeyBody") }],
            });
            await resourceChainApi.runTask(created.task.id);
            onError({ message: copy("error.unexpectedSuccess"), code: null });
            await onReload();
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
            await onReload();
        } finally {
            setBusy(false);
        }
    }, [copy, onError, onNotice, onReload, sourceId]);

    /** 可复现异常二：交付选择指向不存在的资产集，后端返回 404 ASSET_SET_NOT_FOUND。 */
    const triggerBadAssetSet = useCallback(async () => {
        onError(null);
        onNotice(null);
        setBusy(true);
        try {
            await resourceChainApi.upsertDeliverySelection({
                siteKey: "default",
                editionId: newUuid(),
                assetSetId: newUuid(),
            });
            onError({ message: copy("error.unexpectedSuccess"), code: null });
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [copy, onError, onNotice]);

    return <section className="tv-panel op-panel resource-chain-panel">
        <div className="op-section-heading">
            <div><h2><ShieldAlert size={17} />{copy("error.title")}</h2><p>{copy("error.intro")}</p></div>
            <div className="op-actions">
                <Button variant="outline" disabled={busy} onClick={() => void recoverLeases()}>{copy("error.recoverLeases")}</Button>
            </div>
        </div>

        <h3>{copy("error.failedJobs")}</h3>
        {!failedJobs.length && <p className="op-help">{copy("error.noFailures")}</p>}
        {failedJobs.map(job => <article className="resource-chain-item" key={job.id}>
            <div>
                <strong>{job.externalKey}</strong>
                <span className="op-meta">{`${job.state} · ${job.mode} · ${job.parserVersion}`}</span>
                <span className="op-meta">{copy("error.errorCode")}: {job.lastErrorCode ?? copy("unknown")}</span>
                <span className="op-meta">{copy("error.errorMessage")}: {job.lastError ?? copy("unknown")}</span>
            </div>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void retryJob(job.id)}>{copy("error.retryJob")}</Button>
        </article>)}

        <h3>{copy("error.failedTasks")}</h3>
        {!failedTasks.length && <p className="op-help">{copy("error.noFailures")}</p>}
        {failedTasks.map(task => <article className="resource-chain-item" key={task.id}>
            <div>
                <strong>{task.taskKind}</strong>
                <span className="op-meta">{`${task.state} · ${task.streamKey}`}</span>
                <span className="op-meta">{copy("error.errorCode")}: {task.errorCode ?? copy("unknown")}</span>
                <span className="op-meta">{copy("error.errorMessage")}: {task.errorMessage ?? copy("unknown")}</span>
            </div>
        </article>)}

        <h3>{copy("error.queuedTasks")}</h3>
        {!queuedTasks.length && <p className="op-help">{copy("error.noFailures")}</p>}
        {queuedTasks.map(task => <article className="resource-chain-item" key={task.id}>
            <div>
                <strong>{task.taskKind}</strong>
                <span className="op-meta">{`${task.state} · ${task.streamKey}`}</span>
            </div>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void cancelTask(task.id)}>{copy("error.cancelTask")}</Button>
        </article>)}

        <h3>{copy("error.triggerTitle")}</h3>
        <article className="resource-chain-item">
            <div>
                <strong>{copy("error.triggerMissingKey")}</strong>
                <span className="op-meta">{copy("error.triggerMissingKeyHint")}</span>
                <span className="op-meta">{copy("error.expectedCode")}: {copy("error.expectedInvalidInput")}</span>
            </div>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void triggerMissingKey()}>{copy("error.runTrigger")}</Button>
        </article>
        <article className="resource-chain-item">
            <div>
                <strong>{copy("error.triggerBadAssetSet")}</strong>
                <span className="op-meta">{copy("error.triggerBadAssetSetHint")}</span>
                <span className="op-meta">{copy("error.expectedCode")}: {copy("error.expectedAssetSetNotFound")}</span>
            </div>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void triggerBadAssetSet()}>{copy("error.runTrigger")}</Button>
        </article>

        <M6DeadLetterStep onError={onError} onNotice={onNotice} />
    </section>;
}

/** 恢复场景：失败解析重试、重新选版与存量迁移。 */
function RecoveryScenario({ copy, overview, backfill, backfillFailed, failedJobs, onReload, onError, onNotice }: ScenarioProps & {
    overview: ChainOverview | null;
    backfill: BackfillProgress | null;
    backfillFailed: boolean;
    failedJobs: ChainOverviewParseJob[];
}) {
    const [busy, setBusy] = useState(false);
    const [summary, setSummary] = useState<BackfillSummary | null>(null);
    const [siteKey, setSiteKey] = useState("default");
    const [editionId, setEditionId] = useState("");
    const [editionStatus, setEditionStatus] = useState<EditionDeliveryStatus | null>(null);
    const [pickedAssetSetId, setPickedAssetSetId] = useState("");

    const readyAssetSets = (editionStatus?.assetSets ?? []).filter(set => set.status === "READY" && set.isCurrent);

    useEffect(() => {
        const bound = overview?.candidates.find(item => item.editionId) ?? null;
        if (bound?.editionId && !editionId) setEditionId(bound.editionId);
    }, [overview, editionId]);

    const retryJob = useCallback(async (jobId: string) => {
        onError(null);
        onNotice(null);
        setBusy(true);
        try {
            const result = await resourceChainApi.retryParseJob(jobId);
            onNotice(copy("recovery.retried", { state: result.state }));
            await onReload();
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [copy, onError, onNotice, onReload]);

    const loadEditionStatus = useCallback(async () => {
        onError(null);
        onNotice(null);
        if (!editionId.trim()) {
            onError({ message: copy("recovery.needsEdition"), code: null });
            return;
        }
        setBusy(true);
        try {
            const status = await resourceChainApi.readEditionDelivery(editionId.trim());
            setEditionStatus(status);
            const ready = status.assetSets.filter(set => set.status === "READY" && set.isCurrent);
            setPickedAssetSetId(ready[0]?.id ?? "");
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [copy, editionId, onError, onNotice]);

    /** 重新选版：清单变化导致交付选择失败后，按当前资产集重新写一次。 */
    const reselect = useCallback(async () => {
        onError(null);
        onNotice(null);
        if (!editionId.trim() || !pickedAssetSetId) {
            onError({ message: copy("recovery.needsAssetSet"), code: null });
            return;
        }
        setBusy(true);
        try {
            const assetSet = editionStatus?.assetSets.find(item => item.id === pickedAssetSetId);
            const saved = await resourceChainApi.upsertDeliverySelection({
                siteKey: siteKey.trim() || "default",
                editionId: editionId.trim(),
                assetSetId: pickedAssetSetId,
                manifestDigest: assetSet?.contentFingerprint ?? null,
            });
            const status = await resourceChainApi.readEditionDelivery(editionId.trim());
            setEditionStatus(status);
            onNotice(copy("recovery.reselected", { version: saved.version }));
            await onReload();
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [copy, editionId, editionStatus, onError, onNotice, onReload, pickedAssetSetId, siteKey]);

    const runBackfill = useCallback(async (confirm: boolean) => {
        onError(null);
        onNotice(null);
        setBusy(true);
        try {
            const result = await resourceChainApi.runBackfill(confirm);
            setSummary(result);
            onNotice(confirm ? copy("recovery.executed") : copy("recovery.dryRunDone"));
            await onReload();
        } catch (error) {
            onError(toActionError(error, copy("common.actionFailed")));
        } finally {
            setBusy(false);
        }
    }, [copy, onError, onNotice, onReload]);

    return <>
        <section className="tv-panel op-panel resource-chain-panel">
            <div className="op-section-heading">
                <div><h2><RotateCcw size={17} />{copy("recovery.title")}</h2><p>{copy("recovery.intro")}</p></div>
            </div>
            <h3>{copy("recovery.retryTitle")}</h3>
            <p className="op-help">{copy("recovery.retryHint")}</p>
            {!failedJobs.length && <p className="op-help">{copy("error.noFailures")}</p>}
            {failedJobs.map(job => <article className="resource-chain-item" key={job.id}>
                <div>
                    <strong>{job.externalKey}</strong>
                    <span className="op-meta">{`${job.state} · ${copy("error.errorCode")}: ${job.lastErrorCode ?? copy("unknown")}`}</span>
                    <span className="op-meta">{`${copy("error.errorMessage")}: ${job.lastError ?? copy("unknown")}`}</span>
                </div>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void retryJob(job.id)}>{copy("recovery.retryButton")}</Button>
            </article>)}
        </section>

        <section className="tv-panel op-panel resource-chain-panel">
            <div className="op-section-heading">
                <div><h2><ShieldCheck size={17} />{copy("recovery.reselectTitle")}</h2><p>{copy("recovery.reselectHint")}</p></div>
            </div>
            <div className="resource-chain-form">
                <label className="op-field" htmlFor="recovery-edition">{copy("recovery.editionId")}
                    <input id="recovery-edition" className="op-input" value={editionId}
                        onChange={event => setEditionId(event.target.value)} />
                </label>
                <label className="op-field" htmlFor="recovery-site">{copy("normal.siteKey")}
                    <input id="recovery-site" className="op-input" value={siteKey}
                        onChange={event => setSiteKey(event.target.value)} />
                </label>
            </div>
            <div className="op-actions">
                <Button variant="outline" disabled={busy} onClick={() => void loadEditionStatus()}>{copy("recovery.loadEdition")}</Button>
                <Button disabled={busy || !readyAssetSets.length} onClick={() => void reselect()}>{copy("recovery.reselectButton")}</Button>
            </div>
            {editionStatus && <div className="resource-chain-result">
                <h3>{copy("normal.deliveryTitle")}</h3>
                <dl className="resource-chain-facts">
                    <div><dt>{copy("normal.ready")}</dt><dd>{editionStatus.ready ? copy("normal.readyYes") : copy("normal.readyNo")}</dd></div>
                    <div><dt>{copy("normal.blockers")}</dt><dd>{editionStatus.blockers.length ? editionStatus.blockers.join(", ") : copy("normal.noBlockers")}</dd></div>
                </dl>
                {readyAssetSets.length > 0 && <div className="resource-chain-form">
                    <label className="op-field" htmlFor="recovery-asset-set">{copy("normal.assetSetLabel")}
                        <select id="recovery-asset-set" className="op-input" value={pickedAssetSetId}
                            onChange={event => setPickedAssetSetId(event.target.value)}>
                            <option value="">{copy("normal.assetSetEmpty")}</option>
                            {readyAssetSets.map(set => <option key={set.id} value={set.id}>{`${set.kind} · v${set.version}`}</option>)}
                        </select>
                    </label>
                </div>}
            </div>}
        </section>

        <section className="tv-panel op-panel resource-chain-panel">
            <div className="op-section-heading">
                <div><h2><ArrowRight size={17} />{copy("recovery.backfillTitle")}</h2><p>{copy("recovery.backfillHint")}</p></div>
            </div>
            {backfillFailed && <p className="op-inline-error" role="alert">{copy("loadError")}</p>}
            {backfill && <dl className="resource-chain-facts">
                <div><dt>{copy("recovery.progressTotal")}</dt><dd>{backfill.totalCandidates}</dd></div>
                <div><dt>{copy("recovery.progressBaselined")}</dt><dd>{backfill.baselined}</dd></div>
                <div><dt>{copy("recovery.progressPending")}</dt><dd>{backfill.pending}</dd></div>
                <div><dt>{copy("recovery.progressBound")}</dt><dd>{backfill.boundCandidates}</dd></div>
            </dl>}
            <div className="op-actions">
                <Button variant="outline" disabled={busy} onClick={() => void runBackfill(false)}>{copy("recovery.dryRun")}</Button>
                <Button disabled={busy} onClick={() => void runBackfill(true)}>{copy("recovery.execute")}</Button>
            </div>
            {summary && <div className="resource-chain-result">
                <h3>{summary.dryRun ? copy("recovery.dryRunTitle") : copy("recovery.executeTitle")}</h3>
                <dl className="resource-chain-facts">
                    <div><dt>{copy("recovery.scanned")}</dt><dd>{summary.scanned}</dd></div>
                    <div><dt>{copy("recovery.baselineCreated")}</dt><dd>{summary.baselineCreated}</dd></div>
                    <div><dt>{copy("recovery.mastersCreated")}</dt><dd>{summary.mastersCreated}</dd></div>
                    <div><dt>{copy("recovery.bindingsCreated")}</dt><dd>{summary.bindingsCreated}</dd></div>
                    <div><dt>{copy("recovery.errors")}</dt><dd>{summary.errors.length}</dd></div>
                </dl>
                {summary.errors.length > 0 && <ul className="op-compact-list">
                    {summary.errors.map(item => <li key={item.candidateId}>
                        <strong>{item.candidateId}</strong>
                        <span className="op-meta">{item.message}</span>
                    </li>)}
                </ul>}
            </div>}
        </section>

        <M6ImageTakedownStep onError={onError} onNotice={onNotice} />
    </>;
}

/** M6 正常场景步骤：按来源类型选择来源，并以限量预演触发一次采集。 */
function M6SourceKindStep({ onError, onNotice }: { onError: (error: ActionError | null) => void; onNotice: (notice: string | null) => void }) {
    const { t } = useTranslation();
    const [kind, setKind] = useState(SOURCE_KINDS[0] ?? "telegram");
    const [sources, setSources] = useState<SourceView[]>([]);
    const [loading, setLoading] = useState(false);
    const [loaded, setLoaded] = useState(false);
    const [task, setTask] = useState<CollectionTask | null>(null);

    const loadSources = useCallback(async () => {
        onError(null);
        onNotice(null);
        setLoading(true);
        try {
            const result = await resourceSourcesApi.listSources({ kind });
            setSources(result.items);
            setLoaded(true);
            setTask(null);
        } catch (error) {
            setSources([]);
            onError(toActionError(error, t("resourceSources.actionFailed")));
        } finally {
            setLoading(false);
        }
    }, [kind, onError, onNotice, t]);

    const runDryRun = useCallback(async (source: SourceView) => {
        onError(null);
        onNotice(null);
        try {
            const result = await resourceSourcesApi.runSource(source.id, { mode: "manual", limit: 5, dryRun: true });
            setTask(result.task);
            onNotice(t("resourceSources.runQueued", { id: result.task.id }));
        } catch (error) {
            onError(toActionError(error, t("resourceSources.actionFailed")));
        }
    }, [onError, onNotice, t]);

    const kindEnabled = sources.some(source => source.enabled);

    return <section className="tv-panel op-panel resource-chain-panel">
        <div className="op-section-heading">
            <div><h2><Globe size={17} />{t("resourceSources.chainStepTitle")}</h2><p>{t("resourceSources.chainStepHint")}</p></div>
        </div>
        <div className="resource-chain-form">
            <label className="op-field" htmlFor="m6-source-kind">{t("resourceSources.formKind")}
                <select id="m6-source-kind" className="op-input" value={kind} onChange={event => setKind(event.target.value)}>
                    {SOURCE_KINDS.map(item => <option key={item} value={item}>{item}</option>)}
                </select>
            </label>
        </div>
        <div className="op-actions">
            <Button variant="outline" disabled={loading} onClick={() => void loadSources()}>{t("resourceSources.chainLoadSources")}</Button>
        </div>
        {loading && <p role="status" className="op-help">{t("resourceSources.loading")}</p>}
        {loaded && !loading && sources.length === 0 && <p className="op-help">{t("resourceSources.kindNoSource")}</p>}
        {loaded && !loading && sources.length > 0 && !kindEnabled && <p className="op-inline-error" role="alert">{t("resourceSources.kindDisabledNotice")}</p>}
        {sources.map(source => <article className="resource-chain-item" key={source.id}>
            <div>
                <strong>{source.name}</strong>
                <span className="op-meta">{`${source.kind} · ${source.enabled ? t("resourceSources.enabledState") : t("resourceSources.disabledState")}`}</span>
            </div>
            <Button size="sm" variant="outline" disabled={!kindEnabled || !source.enabled}
                onClick={() => void runDryRun(source)}>{t("resourceSources.chainRunDryRun")}</Button>
        </article>)}
        {task && <div className="resource-chain-result">
            <h3>{t("resourceSources.runResultTitle")}</h3>
            <dl className="resource-chain-facts">
                <div><dt>{t("resourceSources.runConsidered")}</dt><dd>{task.considered ?? t("resourceSources.unknown")}</dd></div>
                <div><dt>{t("resourceSources.runEnqueued")}</dt><dd>{task.enqueued ?? t("resourceSources.unknown")}</dd></div>
                <div><dt>{t("resourceSources.runSkipped")}</dt><dd>{task.skipped ?? t("resourceSources.unknown")}</dd></div>
            </dl>
        </div>}
    </section>;
}

/** M6 异常场景步骤：读取死信队列并重试，失败原因按后端原文展示。 */
function M6DeadLetterStep({ onError, onNotice }: { onError: (error: ActionError | null) => void; onNotice: (notice: string | null) => void }) {
    const { t } = useTranslation();
    const [deadLetters, setDeadLetters] = useState<DeadLetter[]>([]);
    const [loading, setLoading] = useState(false);
    const [loaded, setLoaded] = useState(false);

    const loadDeadLetters = useCallback(async () => {
        onError(null);
        onNotice(null);
        setLoading(true);
        try {
            const result = await resourceSourcesApi.listDeadLetters({ limit: 20 });
            setDeadLetters(result.items);
            setLoaded(true);
        } catch (error) {
            setDeadLetters([]);
            onError(toActionError(error, t("resourceSources.actionFailed")));
        } finally {
            setLoading(false);
        }
    }, [onError, onNotice, t]);

    const retry = useCallback(async (item: DeadLetter) => {
        onError(null);
        onNotice(null);
        try {
            const result = await resourceSourcesApi.retryDeadLetter(item.id);
            onNotice(t("resourceSources.deadLetterRetried", { id: result.task?.id ?? result.deadLetter?.id ?? item.id }));
            await loadDeadLetters();
        } catch (error) {
            onError(toActionError(error, t("resourceSources.actionFailed")));
        }
    }, [loadDeadLetters, onError, onNotice, t]);

    return <section className="tv-panel op-panel resource-chain-panel">
        <div className="op-section-heading">
            <div><h2><ShieldAlert size={17} />{t("resourceSources.chainDeadTitle")}</h2><p>{t("resourceSources.chainDeadHint")}</p></div>
        </div>
        <div className="op-actions">
            <Button variant="outline" disabled={loading} onClick={() => void loadDeadLetters()}>{t("resourceSources.chainLoadDeadLetters")}</Button>
        </div>
        {loading && <p role="status" className="op-help">{t("resourceSources.loading")}</p>}
        {loaded && !loading && deadLetters.length === 0 && <p className="op-help">{t("resourceSources.deadLettersEmpty")}</p>}
        {deadLetters.map(item => <article className="resource-chain-item" key={item.id}>
            <div>
                <strong>{item.externalKey ?? item.id}</strong>
                <span className="op-meta">{`${item.state ?? t("resourceSources.unknown")} · ${item.sourceKind ?? item.sourceId ?? t("resourceSources.unknown")}`}</span>
                <span className="op-meta">{`${t("resourceSources.deadLettersError")}: ${item.errorCode ?? t("resourceSources.unknown")}`}</span>
                <span className="op-meta">{item.errorMessage ?? t("resourceSources.unknown")}</span>
            </div>
            <Button size="sm" variant="outline" onClick={() => void retry(item)}>{t("resourceSources.deadLetterRetry")}</Button>
        </article>)}
    </section>;
}

/** M6 恢复场景步骤：按 usage 撤销公开预览，同一物理内容的其他使用保持可见。 */
function M6ImageTakedownStep({ onError, onNotice }: { onError: (error: ActionError | null) => void; onNotice: (notice: string | null) => void }) {
    const { t } = useTranslation();
    const [usages, setUsages] = useState<ImageUsage[]>([]);
    const [selectedId, setSelectedId] = useState("");
    const [previews, setPreviews] = useState<ImagePreview[]>([]);
    const [siblings, setSiblings] = useState<ImageUsage[]>([]);
    const [reason, setReason] = useState("");
    const [loading, setLoading] = useState(false);
    const [loaded, setLoaded] = useState(false);

    const loadUsages = useCallback(async () => {
        onError(null);
        onNotice(null);
        setLoading(true);
        try {
            const result = await resourceImagesApi.listUsages({ limit: 20 });
            setUsages(result.items);
            setLoaded(true);
        } catch (error) {
            setUsages([]);
            onError(toActionError(error, t("resourceImages.actionFailed")));
        } finally {
            setLoading(false);
        }
    }, [onError, onNotice, t]);

    const openUsage = useCallback(async (usage: ImageUsage) => {
        onError(null);
        onNotice(null);
        setSelectedId(usage.id);
        try {
            const detail = await resourceImagesApi.getUsage(usage.id);
            setPreviews(detail.previews ?? []);
            if (detail.blob?.id) {
                try {
                    const blob = await resourceImagesApi.getBlob(detail.blob.id);
                    setSiblings(blob.usages ?? []);
                } catch {
                    setSiblings([]);
                }
            }
        } catch (error) {
            setPreviews([]);
            onError(toActionError(error, t("resourceImages.actionFailed")));
        }
    }, [onError, onNotice, t]);

    const revoke = useCallback(async (preview: ImagePreview) => {
        onError(null);
        onNotice(null);
        const text = reason.trim();
        if (!text) {
            onError({ message: t("resourceImages.revokePreviewReasonRequired"), code: null });
            return;
        }
        try {
            const result = await resourceImagesApi.revokePreview(preview.id, { reason: text });
            setPreviews(current => current.map(item => (item.id === result.preview.id ? result.preview : item)));
            onNotice(t("resourceImages.chainPreviewRevoked"));
        } catch (error) {
            onError(toActionError(error, t("resourceImages.actionFailed")));
        }
    }, [onError, onNotice, reason, t]);

    return <section className="tv-panel op-panel resource-chain-panel">
        <div className="op-section-heading">
            <div><h2><EyeOff size={17} />{t("resourceImages.chainTakedownTitle")}</h2><p>{t("resourceImages.chainTakedownHint")}</p></div>
        </div>
        <div className="op-actions">
            <Button variant="outline" disabled={loading} onClick={() => void loadUsages()}>{t("resourceImages.chainLoadUsages")}</Button>
        </div>
        {loading && <p role="status" className="op-help">{t("resourceImages.loading")}</p>}
        {loaded && !loading && usages.length === 0 && <p className="op-help">{t("resourceImages.empty")}</p>}
        {usages.map(usage => <article className="resource-chain-item" key={usage.id}>
            <div>
                <strong>{usage.id}</strong>
                <span className="op-meta">{`${usage.sourceKind ?? usage.sourceId ?? t("resourceImages.unknown")} · ${usage.reviewState ?? t("resourceImages.reviewUnknown")}`}</span>
                <span className="op-meta">{`${t("resourceImages.detailBlob")}: ${usage.blobId ?? t("resourceImages.unknown")}`}</span>
            </div>
            <Button size="sm" variant="outline" onClick={() => void openUsage(usage)}>{t("resourceImages.detailButton")}</Button>
        </article>)}
        {selectedId && <div className="resource-chain-form">
            <label className="op-field" htmlFor="m6-takedown-reason">{t("resourceImages.chainRevokeReason")}
                <input id="m6-takedown-reason" className="op-input" value={reason} onChange={event => setReason(event.target.value)} />
            </label>
        </div>}
        {previews.length === 0 ? <p className="op-help">{t("resourceImages.previewsEmpty")}</p> : previews.map(preview => <article className="resource-chain-item" key={preview.id}>
            <div>
                <strong>{preview.variant ?? t("resourceImages.unknown")}</strong>
                <span className="op-meta">{preview.url ?? t("resourceImages.unknown")}</span>
            </div>
            <Button size="sm" variant="outline" onClick={() => void revoke(preview)}>{t("resourceImages.chainRevokePreview")}</Button>
        </article>)}
        {siblings.length > 0 && <div className="resource-chain-result">
            <h3>{t("resourceImages.blobUsagesTitle")}</h3>
            <p className="op-help">{t("resourceImages.blobUsagesHint")}</p>
            {siblings.map(item => <article className="resource-chain-item" key={item.id}>
                <div>
                    <strong>{item.id}</strong>
                    <span className="op-meta">{`${item.sourceKind ?? item.sourceId ?? t("resourceImages.unknown")} · ${item.reviewState ?? t("resourceImages.reviewUnknown")}`}</span>
                </div>
            </article>)}
        </div>}
    </section>;
}
