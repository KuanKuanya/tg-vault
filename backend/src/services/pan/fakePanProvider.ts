import { createHash, randomUUID } from 'node:crypto';
import { PanError, requireConfirmationId, type PanErrorCode } from './panErrors.js';
import type {
    CheckShareInput, CreateShareInput, DownloadInput, DownloadReceipt, PanProvider, PanProviderName,
    PanRequest, ProviderFile, RemoteTransferInput, ResolvedShare, ResolveShareInput, RevokeShareInput,
    ShareFileQuery, ShareHealth, ShareReceipt, TargetFileQuery, TransferReceipt, TransferStatus,
    TransferStatusInput, UploadInput, UploadReceipt, VerificationResult, VerifyTargetInput,
} from './panProvider.js';

interface StoredFile {
    owner: string;
    folder: string;
    file: ProviderFile;
    bytes: Buffer;
}

interface StoredShare {
    owner: string;
    files: StoredFile[];
    receipt: ShareReceipt;
    expiresAt: number;
    revoked: boolean;
    readers: Set<string>;
}

type Operation = { fingerprint: string } & (
    | { kind: 'copy'; receipt: TransferReceipt; itemIds: string[] }
    | { kind: 'upload'; parts: Buffer[]; offset: number; busy: boolean; itemId?: string }
    | { kind: 'share'; share: StoredShare }
);

type Method = Exclude<keyof PanProvider, 'name' | 'capabilities'>;

function key(input: PanRequest & { operationId: string }): string {
    return JSON.stringify([input.accountRef, requireConfirmationId(input.operationId, input.requestId)]);
}

function digest(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
}

function health(share: StoredShare): ShareHealth['state'] {
    if (share.revoked) return 'REVOKED';
    return share.expiresAt <= Date.now() ? 'EXPIRED' : 'HEALTHY';
}

export class FakePanProvider implements PanProvider {
    readonly capabilities = {
        remoteCopy: true, multipartUpload: true, resumeUpload: true, providerHash: true,
        share: true, sharePassword: true, shareExpiration: true,
    } as const;

    private readonly files = new Map<string, StoredFile>();
    private readonly shares = new Map<string, StoredShare>();
    private readonly operations = new Map<string, Operation>();
    private readonly faults = new Map<Method, PanErrorCode>();

    constructor(readonly name: PanProviderName) {}

    failNext(method: Method, code: PanErrorCode): void {
        this.faults.set(method, code);
    }

    private begin(method: Method, input: PanRequest): () => void {
        input.signal.throwIfAborted();
        if (!input.accountRef.trim()) throw new PanError('ACCESS_DENIED', input.requestId);
        if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) throw new PanError('NETWORK_TIMEOUT', input.requestId);
        const code = this.faults.get(method);
        this.faults.delete(method);
        if (code === 'UNKNOWN_REMOTE_STATE' || code === 'MISSING_CONFIRMATION_ID') {
            if (method === 'remoteTransfer' || method === 'uploadFile' || method === 'createShare') {
                return () => { throw new PanError(code, input.requestId); };
            }
        }
        if (code) throw new PanError(code, input.requestId, { retryAfterMs: code === 'RATE_LIMITED' ? 1000 : null });
        return () => {};
    }

    private store(owner: string, folder: string, name: string, bytes: Buffer): string {
        const itemId = randomUUID();
        const file = {
            itemId, parentId: null, name, relativePath: name, isDirectory: false,
            sizeBytes: bytes.length, providerHash: digest(bytes), revision: '1',
        };
        this.files.set(itemId, { owner, folder, file, bytes });
        return itemId;
    }

    private target(input: PanRequest, itemId: string): StoredFile {
        const stored = this.files.get(requireConfirmationId(itemId, input.requestId));
        if (!stored || stored.owner !== input.accountRef) throw new PanError('TARGET_NOT_FOUND', input.requestId);
        return stored;
    }

    async resolveShare(input: ResolveShareInput): Promise<ResolvedShare> {
        this.begin('resolveShare', input);
        const share = [...this.shares.values()].find(entry => entry.receipt.shareUrl === input.shareUrl);
        if (!share || health(share) !== 'HEALTHY') throw new PanError('SHARE_INVALID', input.requestId);
        if (share.receipt.extractionCode && share.receipt.extractionCode !== input.extractionCode) {
            throw new PanError('ACCESS_DENIED', input.requestId);
        }
        share.readers.add(input.accountRef);
        return { provider: this.name, shareId: share.receipt.shareId };
    }

    private source(input: ShareFileQuery): StoredFile[] {
        const share = this.shares.get(input.share.shareId);
        if (input.share.provider !== this.name || !share || health(share) !== 'HEALTHY') {
            throw new PanError('SHARE_INVALID', input.requestId);
        }
        if (!share.readers.has(input.accountRef)) throw new PanError('ACCESS_DENIED', input.requestId);
        return share.files;
    }

    async listShareFiles(input: ShareFileQuery): Promise<ProviderFile[]> {
        this.begin('listShareFiles', input);
        return this.source(input).map(entry => ({ ...entry.file }));
    }

    async remoteTransfer(input: RemoteTransferInput): Promise<TransferReceipt> {
        const confirm = this.begin('remoteTransfer', input);
        const { accountRef, itemIds, targetFolder, operationId, requestId } = input;
        const fingerprint = JSON.stringify([input.share.provider, input.share.shareId, itemIds, targetFolder]);
        const existing = this.operations.get(key(input));
        if (existing) {
            if (existing.kind !== 'copy' || existing.fingerprint !== fingerprint) throw new PanError('CONFLICT', requestId);
            return structuredClone(existing.receipt);
        }
        const source = this.source(input);
        if (!itemIds.length || new Set(itemIds).size !== itemIds.length) throw new PanError('PROVIDER_REJECTED', requestId);
        const selected = itemIds.map(itemId => {
            const entry = source.find(entry => entry.file.itemId === itemId);
            if (!entry) throw new PanError('SOURCE_NOT_FOUND', requestId);
            return entry;
        });
        const copied = selected.map(entry => this.store(accountRef, targetFolder, entry.file.name, entry.bytes));
        const receipt = { operationId, providerTaskId: randomUUID(), itemIds: [], acceptedAt: new Date().toISOString() };
        this.operations.set(key(input), { kind: 'copy', fingerprint, receipt, itemIds: copied });
        confirm();
        return structuredClone(receipt);
    }

    async getTransferStatus(input: TransferStatusInput): Promise<TransferStatus> {
        this.begin('getTransferStatus', input);
        const operation = this.operations.get(key(input));
        if (operation?.kind === 'copy') {
            if (input.providerTaskId != null && input.providerTaskId !== operation.receipt.providerTaskId) {
                throw new PanError('CONFLICT', input.requestId);
            }
            return { state: 'COMPLETED', itemIds: [...operation.itemIds] };
        }
        if (operation?.kind === 'upload' && operation.itemId) {
            if (input.providerTaskId != null) throw new PanError('CONFLICT', input.requestId);
            return { state: 'COMPLETED', itemIds: [operation.itemId] };
        }
        throw new PanError('UNKNOWN_REMOTE_STATE', input.requestId);
    }

    async downloadFile(input: DownloadInput): Promise<DownloadReceipt> {
        this.begin('downloadFile', input);
        const stored = this.source(input).find(entry => entry.file.itemId === input.itemId);
        if (!stored) throw new PanError('SOURCE_NOT_FOUND', input.requestId);
        const content = async function* () {
            input.signal.throwIfAborted();
            yield Buffer.from(stored.bytes);
        };
        return { file: { ...stored.file }, content: content() };
    }

    async uploadFile(input: UploadInput): Promise<UploadReceipt> {
        const confirm = this.begin('uploadFile', input);
        const { accountRef, operationId, targetFolder, name, sizeBytes, sha256, requestId } = input;
        if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw new PanError('PROVIDER_REJECTED', requestId);
        const operationKey = key(input);
        const fingerprint = JSON.stringify([targetFolder, name, sizeBytes, sha256]);
        const upload: Operation = this.operations.get(operationKey) ?? {
            kind: 'upload', fingerprint, parts: [], offset: 0, busy: false,
        };
        if (upload.kind !== 'upload' || upload.fingerprint !== fingerprint || upload.busy) {
            throw new PanError('CONFLICT', requestId);
        }
        if (upload.itemId) return { operationId, itemId: upload.itemId };
        this.operations.set(operationKey, upload);
        upload.busy = true;
        const deadline = Date.now() + input.timeoutMs;
        try {
            for await (const part of input.readFrom(upload.offset)) {
                input.signal.throwIfAborted();
                if (Date.now() >= deadline) throw new PanError('NETWORK_TIMEOUT', requestId);
                if (upload.offset + part.length > sizeBytes) {
                    this.operations.delete(operationKey);
                    throw new PanError('HASH_MISMATCH', requestId);
                }
                upload.parts.push(Buffer.from(part));
                upload.offset += part.length;
            }
            input.signal.throwIfAborted();
            if (Date.now() >= deadline) throw new PanError('NETWORK_TIMEOUT', requestId);
            const bytes = Buffer.concat(upload.parts);
            if (upload.offset !== sizeBytes || digest(bytes) !== sha256) {
                this.operations.delete(operationKey);
                throw new PanError('HASH_MISMATCH', requestId);
            }
            upload.itemId = this.store(accountRef, targetFolder, name, bytes);
            upload.parts = [];
            confirm();
            return { operationId, itemId: upload.itemId };
        } finally {
            upload.busy = false;
        }
    }

    async listTargetFiles(input: TargetFileQuery): Promise<ProviderFile[]> {
        this.begin('listTargetFiles', input);
        return [...this.files.values()].filter(entry => entry.owner === input.accountRef && entry.folder === input.targetFolder)
            .map(entry => ({ ...entry.file }));
    }

    async verifyTarget(input: VerifyTargetInput): Promise<VerificationResult> {
        this.begin('verifyTarget', input);
        const { file, folder } = this.target(input, input.itemId);
        if (input.targetFolder !== folder || input.name !== file.name || input.sizeBytes !== file.sizeBytes
            || (input.sha256 != null && input.sha256 !== file.providerHash)) throw new PanError('HASH_MISMATCH', input.requestId);
        return { file: { ...file }, verifiedAt: new Date().toISOString() };
    }

    async createShare(input: CreateShareInput): Promise<ShareReceipt> {
        const confirm = this.begin('createShare', input);
        const { itemIds, extractionCode, requestId } = input;
        const fingerprint = JSON.stringify([itemIds, extractionCode, input.expiresAt]);
        const existing = this.operations.get(key(input));
        if (existing) {
            if (existing.kind !== 'share' || existing.fingerprint !== fingerprint) throw new PanError('CONFLICT', requestId);
            return { ...existing.share.receipt };
        }
        const expiresAt = input.expiresAt == null ? Infinity : Date.parse(input.expiresAt);
        if (!itemIds.length || Number.isNaN(expiresAt)) throw new PanError('PROVIDER_REJECTED', requestId);
        const files = itemIds.map(itemId => this.target(input, itemId));
        const shareId = randomUUID();
        const receipt = {
            shareId, shareUrl: `https://${this.name}.invalid/s/${shareId}`, extractionCode: extractionCode ?? null, revision: '1',
        };
        const share = { owner: input.accountRef, files, receipt, expiresAt, revoked: false, readers: new Set<string>() };
        this.shares.set(shareId, share);
        this.operations.set(key(input), { kind: 'share', fingerprint, share });
        confirm();
        return { ...receipt };
    }

    private ownedShare(input: CheckShareInput): StoredShare {
        if ('operationId' in input) {
            const operation = this.operations.get(key(input));
            if (operation?.kind !== 'share') throw new PanError('UNKNOWN_REMOTE_STATE', input.requestId);
            return operation.share;
        }
        const share = this.shares.get(input.shareId);
        if (!share || share.owner !== input.accountRef) throw new PanError('SHARE_INVALID', input.requestId);
        return share;
    }

    async checkShare(input: CheckShareInput): Promise<ShareHealth> {
        this.begin('checkShare', input);
        const share = this.ownedShare(input);
        return { state: health(share), receipt: { ...share.receipt } };
    }

    async revokeShare(input: RevokeShareInput): Promise<void> {
        this.begin('revokeShare', input);
        this.ownedShare(input).revoked = true;
    }
}
