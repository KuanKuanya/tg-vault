import { createHash } from 'node:crypto';

export interface ManifestEntry {
    relativePath: string;
    sizeBytes: number;
    sha256: string;
    role: 'FILE' | 'COVER' | 'AD_INSERT' | 'DISCLAIMER';
}

export interface AssetManifest {
    manifestVersion: 1;
    entries: ManifestEntry[];
    fileCount: number;
    totalSizeBytes: number;
    contentFingerprint: string;
}

const reservedName = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;

export function normalizeRelativePath(path: string): string {
    if (typeof path !== 'string' || path.length > 2048) throw new TypeError('Invalid manifest path');
    const normalized = path.replaceAll('\\', '/').normalize('NFC');
    if (Buffer.byteLength(normalized) > 2048 || /[\p{Cc}\p{Cs}<>:"|?*]/u.test(normalized)) {
        throw new TypeError('Invalid manifest path');
    }
    for (const segment of normalized.split('/')) {
        if (!segment || /[. ]$/.test(segment) || reservedName.test(segment) || Buffer.byteLength(segment) > 255) {
            throw new TypeError('Invalid manifest path segment');
        }
    }
    return normalized;
}

function addSize(total: number, size: number): number {
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(total + size)) {
        throw new RangeError('Invalid manifest byte count');
    }
    return total + size;
}

export async function hashStream(content: AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<Pick<ManifestEntry, 'sizeBytes' | 'sha256'>> {
    signal?.throwIfAborted();
    const digest = createHash('sha256');
    let sizeBytes = 0;
    for await (const chunk of content) {
        signal?.throwIfAborted();
        if (!(chunk instanceof Uint8Array)) throw new TypeError('Expected binary chunks');
        sizeBytes = addSize(sizeBytes, chunk.byteLength);
        digest.update(chunk);
    }
    signal?.throwIfAborted();
    return { sizeBytes, sha256: digest.digest('hex') };
}

export function buildManifest(input: readonly ManifestEntry[]): AssetManifest {
    if (!input.length) throw new TypeError('Manifest requires at least one file');
    let totalSizeBytes = 0;
    const files = new Set<string>();
    const entries = Array.from(input, entry => {
        if (!entry) throw new TypeError('Missing manifest entry');
        const relativePath = normalizeRelativePath(entry.relativePath);
        const { sizeBytes, sha256, role } = entry;
        if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) throw new TypeError('Invalid SHA-256');
        if (role !== 'FILE' && role !== 'COVER' && role !== 'AD_INSERT' && role !== 'DISCLAIMER') throw new TypeError('Invalid manifest role');
        totalSizeBytes = addSize(totalSizeBytes, sizeBytes);
        const key = relativePath.toUpperCase().normalize('NFC');
        if (files.has(key)) throw new TypeError('Duplicate manifest path');
        files.add(key);
        return { relativePath, sizeBytes, sha256: sha256.toLowerCase(), role };
    });
    for (const file of files) {
        for (let index = file.indexOf('/'); index !== -1; index = file.indexOf('/', index + 1)) {
            if (files.has(file.slice(0, index))) throw new TypeError('Manifest file conflicts with directory');
        }
    }
    entries.sort((left, right) => left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0);
    const manifestVersion = 1;
    const fingerprint = createHash('sha256').update(JSON.stringify({ manifestVersion, entries })).digest('hex');
    return { manifestVersion, entries, fileCount: entries.length, totalSizeBytes, contentFingerprint: `sha256:${fingerprint}` };
}
