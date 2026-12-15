import type { PanErrorShape } from '../pan/panErrors.js';
import type { PanProviderName, TransferMode } from '../pan/panProvider.js';

type TargetFiles = { itemIds: readonly string[] };
type ActiveTarget =
    | { state: 'TRANSFERRING'; providerTaskId?: string }
    | ({ state: 'TRANSFERRED' | 'VERIFYING' } & TargetFiles)
    | ({ state: 'CREATING_SHARE'; shareId?: string } & TargetFiles);

export type DistributionTarget =
    | { state: 'WAITING' }
    | ActiveTarget
    | ({ state: 'READY' | 'BROKEN'; shareId: string } & TargetFiles)
    | { state: 'FAILED_RETRYABLE' | 'FAILED_FINAL' | 'UNKNOWN_REQUIRES_RECONCILIATION'; stage: ActiveTarget };

type Reconciliation =
    | { kind: 'TASK'; providerTaskId: string }
    | ({ kind: 'FILES' } & TargetFiles)
    | { kind: 'SHARE'; shareId: string }
    | { kind: 'ABSENT' };

export type TargetEvent =
    | { type: 'START' | 'VERIFY' | 'VERIFIED' | 'HEALTHY' | 'BROKEN' | 'REPAIR' | 'RETRY' }
    | { type: 'SUBMITTED'; providerTaskId: string | null }
    | ({ type: 'TRANSFERRED' } & TargetFiles)
    | { type: 'SHARE_CREATED'; shareId: string }
    | { type: 'FAILED'; error: Pick<PanErrorShape, 'code' | 'retryable'> }
    | { type: 'RECONCILED'; result: Reconciliation };

function unknownResult(stage: ActiveTarget): DistributionTarget {
    return { state: 'UNKNOWN_REQUIRES_RECONCILIATION', stage };
}

function confirmedFiles(stage: ActiveTarget, itemIds: readonly string[]): DistributionTarget {
    const confirmed = [...itemIds];
    return confirmed.length && confirmed.every(id => id?.trim())
        ? { state: 'TRANSFERRED', itemIds: confirmed }
        : unknownResult(stage);
}

function reconcile(stage: ActiveTarget, result: Reconciliation): DistributionTarget {
    if (stage.state === 'CREATING_SHARE') {
        if (result.kind === 'ABSENT') return { state: 'CREATING_SHARE', itemIds: stage.itemIds };
        if (result.kind === 'SHARE') return result.shareId?.trim() ? { ...stage, shareId: result.shareId } : unknownResult(stage);
    } else {
        if (result.kind === 'FILES') return confirmedFiles(stage, result.itemIds);
        if (result.kind === 'ABSENT') return { state: 'TRANSFERRING' };
        if (result.kind === 'TASK') return result.providerTaskId?.trim()
            ? { state: 'TRANSFERRING', providerTaskId: result.providerTaskId } : unknownResult(stage);
    }
    throw new Error(`Invalid reconciliation: ${stage.state} / ${result.kind}`);
}

export function transitionTarget(target: DistributionTarget, event: TargetEvent): DistributionTarget {
    if (event.type === 'FAILED' && (target.state === 'TRANSFERRING' || target.state === 'TRANSFERRED'
        || target.state === 'VERIFYING' || target.state === 'CREATING_SHARE')) {
        const { code, retryable } = event.error;
        const pendingWrite = (target.state === 'TRANSFERRING' && !target.providerTaskId)
            || (target.state === 'CREATING_SHARE' && !target.shareId);
        if (code === 'UNKNOWN_REMOTE_STATE' || code === 'MISSING_CONFIRMATION_ID'
            || (pendingWrite && code === 'NETWORK_TIMEOUT')) return unknownResult(target);
        return { state: retryable ? 'FAILED_RETRYABLE' : 'FAILED_FINAL', stage: target };
    }
    switch (target.state) {
        case 'WAITING':
            if (event.type === 'START') return { state: 'TRANSFERRING' };
            break;
        case 'TRANSFERRING':
            if (event.type === 'SUBMITTED' && !target.providerTaskId) return event.providerTaskId?.trim()
                ? { ...target, providerTaskId: event.providerTaskId } : unknownResult(target);
            if (event.type === 'TRANSFERRED') return confirmedFiles(target, event.itemIds);
            break;
        case 'TRANSFERRED':
            if (event.type === 'VERIFY') return { ...target, state: 'VERIFYING' };
            break;
        case 'VERIFYING':
            if (event.type === 'VERIFIED') return { ...target, state: 'CREATING_SHARE' };
            break;
        case 'CREATING_SHARE':
            if (event.type === 'SHARE_CREATED' && !target.shareId) return event.shareId?.trim()
                ? { ...target, shareId: event.shareId } : unknownResult(target);
            if (event.type === 'HEALTHY' && target.shareId) return { ...target, state: 'READY', shareId: target.shareId };
            break;
        case 'READY':
            if (event.type === 'BROKEN') return { ...target, state: 'BROKEN' };
            break;
        case 'BROKEN':
            if (event.type === 'REPAIR') return { state: 'CREATING_SHARE', itemIds: target.itemIds };
            break;
        case 'FAILED_RETRYABLE':
            if (event.type === 'RETRY') return target.stage;
            break;
        case 'UNKNOWN_REQUIRES_RECONCILIATION':
            if (event.type === 'RECONCILED') return reconcile(target.stage, event.result);
            break;
    }
    throw new Error(`Invalid target transition: ${target.state} / ${event.type}`);
}

export function canPublish(targets: readonly DistributionTarget[], options: {
    policy: 'ANY_READY' | 'ALL_READY'; approved: boolean; authorized: boolean;
}): boolean {
    if (!targets.length || options.approved !== true || options.authorized !== true) return false;
    const ready = (target: DistributionTarget) => target.state === 'READY';
    return options.policy === 'ANY_READY' ? targets.some(ready) : options.policy === 'ALL_READY' && targets.every(ready);
}

export function selectTransferMode(input: {
    source: PanProviderName; target: PanProviderName; assetKind: 'ORIGINAL' | 'CLEANED' | 'BRANDED';
    processingEnabled: boolean; remoteCopy: boolean;
}): TransferMode {
    if (input.processingEnabled && input.assetKind === 'ORIGINAL') throw new Error('Processed assets required');
    return input.assetKind === 'ORIGINAL' && input.source === input.target && input.remoteCopy
        ? 'REMOTE_COPY' : 'STAGED_TRANSFER';
}
