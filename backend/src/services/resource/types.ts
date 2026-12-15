export const RESOURCE_CANDIDATE_STATUSES = [
    'draft',
    'reviewing',
    'approved',
    'rejected',
    'duplicate',
    'published',
    'publish_failed',
] as const;

export type ResourceCandidateStatus = typeof RESOURCE_CANDIDATE_STATUSES[number];

export type JsonObject = Record<string, unknown>;

export interface ResourceSourceInput {
    kind: string;
    name: string;
    enabled?: boolean;
    config?: JsonObject;
    schedule?: string | null;
    createdBy?: string | null;
}

export interface ResourceCandidateInput {
    sourceId: string;
    externalKey: string;
    title: string;
    description?: string | null;
    resourceType?: string;
    category?: string | null;
    tags?: unknown[];
    releaseYear?: number | null;
    version?: string | null;
    platform?: string | null;
    coverUrl?: string | null;
    confidence?: number | null;
    normalizedData?: JsonObject;
    rawContent?: {
        contentType?: string | null;
        title?: string | null;
        body?: string | null;
        payload?: JsonObject;
        capturedAt?: string | null;
    };
}

export interface ResourceReviewInput {
    status: ResourceCandidateStatus;
    expectedReviewVersion?: string;
    reviewer?: string | null;
    reason?: string | null;
    title?: string;
    description?: string | null;
    resourceType?: string;
    category?: string | null;
    tags?: unknown[];
    releaseYear?: number | null;
    version?: string | null;
    platform?: string | null;
    coverUrl?: string | null;
    confidence?: number | null;
    normalizedData?: JsonObject;
}
