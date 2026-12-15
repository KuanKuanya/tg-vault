export const PAN_PROVIDERS = ['baidu', 'quark'] as const;
export type PanProviderName = typeof PAN_PROVIDERS[number];
export type TransferMode = 'REMOTE_COPY' | 'STAGED_TRANSFER';

export interface ProviderCapabilities {
    remoteCopy: boolean;
    multipartUpload: boolean;
    resumeUpload: boolean;
    share: boolean;
    sharePassword: boolean;
    shareExpiration: boolean;
    providerHash: boolean;
}

export interface ProviderFile {
    itemId: string;
    parentId: string | null;
    name: string;
    relativePath: string;
    isDirectory: boolean;
    sizeBytes: number | null;
    providerHash: string | null;
    revision: string | null;
}

export interface PanRequest {
    accountRef: string;
    requestId: string;
    timeoutMs: number;
    signal: AbortSignal;
}

export interface ResolveShareInput extends PanRequest {
    shareUrl: string;
    extractionCode?: string;
}

export interface ResolvedShare {
    provider: PanProviderName;
    shareId: string;
}

export interface ShareFileQuery extends PanRequest {
    share: ResolvedShare;
}

export interface RemoteTransferInput extends ShareFileQuery {
    operationId: string;
    itemIds: string[];
    targetFolder: string;
}

export interface TransferReceipt {
    operationId: string;
    providerTaskId: string | null;
    itemIds: string[];
    acceptedAt: string;
}

export interface TransferStatusInput extends PanRequest {
    operationId: string;
    providerTaskId?: string;
}

export type TransferStatus =
    | { state: 'PENDING'; providerTaskId: string }
    | { state: 'COMPLETED'; itemIds: string[] };

export interface DownloadInput extends ShareFileQuery {
    itemId: string;
}

export interface DownloadReceipt {
    file: ProviderFile;
    content: AsyncIterable<Uint8Array>;
}

export interface UploadInput extends PanRequest {
    operationId: string;
    targetFolder: string;
    name: string;
    sizeBytes: number;
    sha256: string;
    readFrom(offsetBytes: number): AsyncIterable<Uint8Array>;
}

export interface UploadReceipt {
    operationId: string;
    itemId: string;
}

export interface TargetFileQuery extends PanRequest {
    targetFolder: string;
}

export interface VerifyTargetInput extends TargetFileQuery {
    itemId: string;
    name: string;
    sizeBytes: number;
    sha256?: string;
}

export interface VerificationResult {
    file: ProviderFile;
    verifiedAt: string;
}

export interface CreateShareInput extends PanRequest {
    operationId: string;
    itemIds: string[];
    extractionCode?: string;
    expiresAt?: string;
}

export interface ShareReceipt {
    shareId: string;
    shareUrl: string;
    extractionCode: string | null;
    revision: string | null;
}

export type CheckShareInput = PanRequest & ({ shareId: string } | { operationId: string });
export type RevokeShareInput = PanRequest & { shareId: string };
export interface ShareHealth {
    state: 'HEALTHY' | 'EXPIRED' | 'REVOKED';
    receipt: ShareReceipt;
}

export interface PanProvider {
    readonly name: PanProviderName;
    readonly capabilities: Readonly<ProviderCapabilities>;

    resolveShare(input: ResolveShareInput): Promise<ResolvedShare>;
    listShareFiles(input: ShareFileQuery): Promise<ProviderFile[]>;
    remoteTransfer(input: RemoteTransferInput): Promise<TransferReceipt>;
    getTransferStatus(input: TransferStatusInput): Promise<TransferStatus>;
    downloadFile(input: DownloadInput): Promise<DownloadReceipt>;
    uploadFile(input: UploadInput): Promise<UploadReceipt>;
    listTargetFiles(input: TargetFileQuery): Promise<ProviderFile[]>;
    verifyTarget(input: VerifyTargetInput): Promise<VerificationResult>;
    createShare(input: CreateShareInput): Promise<ShareReceipt>;
    checkShare(input: CheckShareInput): Promise<ShareHealth>;
    revokeShare(input: RevokeShareInput): Promise<void>;
}
