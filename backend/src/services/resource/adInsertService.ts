import { createHash } from 'node:crypto';
import { normalizeRelativePath, type ManifestEntry } from './manifestService.js';

export interface InsertionAsset extends ManifestEntry {
    assetId: string;
}

export type AdSelection = 'ALL' | 'RANDOM';
export type AdConflictPolicy = 'SKIP' | 'RENAME' | 'REPLACE';
export type AdConflictResult = 'NONE' | 'SKIPPED' | 'RENAMED' | 'REPLACED';

export interface AdInsertionDecision {
    sourceAssetId: string;
    relativePath: string;
    conflictResult: AdConflictResult;
    replacedAssetId?: string;
}

export interface AdInsertionPlan {
    additions: AdInsertionDecision[];
    skipped: AdInsertionDecision[];
    replacedAssetIds: string[];
}

export interface PlanAdInsertionInput {
    files: readonly InsertionAsset[];
    adAssets: readonly InsertionAsset[];
    targetDirectory: string;
    maxDepth: number;
    directoryKeywords?: readonly string[];
    selection: AdSelection;
    count?: number;
    conflictPolicy: AdConflictPolicy;
    seed?: string;
    random?: () => number;
}

function canonicalKey(value: string): string {
    return value.normalize('NFC').toUpperCase();
}

function normalizedAsset(asset: InsertionAsset): InsertionAsset {
    if (!asset || typeof asset.assetId !== 'string' || !asset.assetId.trim()) throw new TypeError('Invalid asset ID');
    if (asset.role !== 'FILE' && asset.role !== 'COVER' && asset.role !== 'AD_INSERT') throw new TypeError('Invalid asset role');
    if (!Number.isSafeInteger(asset.sizeBytes) || asset.sizeBytes < 0) throw new RangeError('Invalid asset size');
    if (typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(asset.sha256)) throw new TypeError('Invalid asset SHA-256');
    return { ...asset, assetId: asset.assetId.trim(), relativePath: normalizeRelativePath(asset.relativePath), sha256: asset.sha256.toLowerCase() };
}

function validateUniqueAssets(assets: readonly InsertionAsset[], label: string): InsertionAsset[] {
    const result = assets.map(normalizedAsset);
    const ids = new Set<string>();
    const paths = new Set<string>();
    for (const asset of result) {
        const idKey = canonicalKey(asset.assetId);
        const pathKey = canonicalKey(asset.relativePath);
        if (ids.has(idKey)) throw new TypeError(`Duplicate ${label} asset ID`);
        if (paths.has(pathKey)) throw new TypeError(`Duplicate ${label} asset path`);
        ids.add(idKey);
        paths.add(pathKey);
    }
    return result;
}

function assetSeed(files: readonly InsertionAsset[], ads: readonly InsertionAsset[], input: PlanAdInsertionInput): string {
    const stableAssets = (assets: readonly InsertionAsset[]) => [...assets]
        .sort((left, right) => left.relativePath < right.relativePath ? -1
            : left.relativePath > right.relativePath ? 1 : left.assetId < right.assetId ? -1 : 1)
        .map(({ assetId, relativePath }) => [assetId, relativePath]);
    const stable = JSON.stringify({
        files: stableAssets(files),
        ads: stableAssets(ads),
        targetDirectory: input.targetDirectory,
        maxDepth: input.maxDepth,
        directoryKeywords: input.directoryKeywords,
        selection: input.selection,
        count: input.count,
        conflictPolicy: input.conflictPolicy,
    });
    return input.seed ?? createHash('sha256').update(stable).digest('hex');
}

export function createSeededRandom(seed: string): () => number {
    let state = Number.parseInt(createHash('sha256').update(seed).digest('hex').slice(0, 8), 16) || 0x6d2b79f5;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let value = Math.imul(state ^ (state >>> 15), 1 | state);
        value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

function selectAds(ads: readonly InsertionAsset[], input: PlanAdInsertionInput, files: readonly InsertionAsset[]): InsertionAsset[] {
    const sorted = [...ads].sort((left, right) => left.relativePath < right.relativePath ? -1
        : left.relativePath > right.relativePath ? 1 : left.assetId < right.assetId ? -1 : 1);
    const limit = input.count ?? sorted.length;
    if (input.selection === 'ALL') return sorted.slice(0, limit);
    const random = input.random ?? createSeededRandom(assetSeed(files, sorted, input));
    const shuffled = [...sorted];
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
        const value = random();
        if (!Number.isFinite(value) || value < 0 || value >= 1) throw new RangeError('Random source must return a value from zero to one');
        const swapIndex = Math.floor(value * (index + 1));
        [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
    }
    return shuffled.slice(0, limit).sort((left, right) => left.relativePath < right.relativePath ? -1
        : left.relativePath > right.relativePath ? 1 : left.assetId < right.assetId ? -1 : 1);
}

function directoriesFor(files: readonly InsertionAsset[], targetDirectory: string, maxDepth: number, keywords: readonly string[]): string[] {
    const directories = new Set<string>([targetDirectory]);
    for (const file of files) {
        const relative = targetDirectory ? file.relativePath.slice(targetDirectory.length + 1) : file.relativePath;
        const segments = relative.split('/');
        for (let index = 1; index < segments.length; index += 1) {
            const directory = [targetDirectory, ...segments.slice(0, index)].filter(Boolean).join('/');
            directories.add(directory);
        }
    }
    return [...directories].filter(directory => {
        const relative = targetDirectory ? directory.slice(targetDirectory.length).replace(/^\//, '') : directory;
        const depth = relative ? relative.split('/').length : 0;
        return depth <= maxDepth && (!keywords.length || keywords.some(keyword => relative.toLocaleLowerCase().includes(keyword.toLocaleLowerCase())));
    }).sort((left, right) => {
        const leftDepth = left ? left.split('/').length : 0;
        const rightDepth = right ? right.split('/').length : 0;
        return leftDepth - rightDepth || (left < right ? -1 : left > right ? 1 : 0);
    });
}

function uniqueRenamedPath(path: string, occupied: ReadonlySet<string>): string {
    const slash = path.lastIndexOf('/');
    const directory = slash < 0 ? '' : path.slice(0, slash + 1);
    const filename = slash < 0 ? path : path.slice(slash + 1);
    const dot = filename.lastIndexOf('.');
    const name = dot > 0 ? filename.slice(0, dot) : filename;
    const extension = dot > 0 ? filename.slice(dot) : '';
    for (let suffix = 2; suffix <= 10_000; suffix += 1) {
        const candidate = normalizeRelativePath(`${directory}${name} (${suffix})${extension}`);
        if (!occupied.has(canonicalKey(candidate))) return candidate;
    }
    throw new RangeError('Unable to find a unique ad insertion path');
}

export function planAdInsertion(input: PlanAdInsertionInput): AdInsertionPlan {
    if (!input || !Array.isArray(input.files) || !Array.isArray(input.adAssets)) throw new TypeError('Invalid asset lists');
    const targetDirectory = input.targetDirectory ? normalizeRelativePath(input.targetDirectory) : '';
    if (!Number.isSafeInteger(input.maxDepth) || input.maxDepth < 0 || input.maxDepth > 32) throw new RangeError('Invalid maximum depth');
    if (input.selection !== 'ALL' && input.selection !== 'RANDOM') throw new TypeError('Invalid ad selection');
    if (input.conflictPolicy !== 'SKIP' && input.conflictPolicy !== 'RENAME' && input.conflictPolicy !== 'REPLACE') {
        throw new TypeError('Invalid conflict policy');
    }
    if (input.selection === 'RANDOM' && (!Number.isSafeInteger(input.count) || input.count! < 1)) {
        throw new RangeError('Random selection requires a positive count');
    }
    if (input.count !== undefined && (!Number.isSafeInteger(input.count) || input.count < 1 || input.count > 1000)) {
        throw new RangeError('Invalid ad count');
    }
    const files = validateUniqueAssets(input.files, 'input');
    const ads = validateUniqueAssets(input.adAssets, 'ad');
    if (ads.some(asset => asset.role !== 'AD_INSERT')) throw new TypeError('Only registered AD_INSERT assets can be copied');
    for (const file of files) {
        if (targetDirectory && file.relativePath !== targetDirectory && !file.relativePath.startsWith(`${targetDirectory}/`)) {
            throw new TypeError('Input asset is outside the target directory');
        }
    }
    const inputIds = new Set(files.map(file => canonicalKey(file.assetId)));
    if (ads.some(asset => inputIds.has(canonicalKey(asset.assetId)))) throw new TypeError('An input asset cannot be inserted into itself');
    const keywords = (input.directoryKeywords ?? []).map(keyword => {
        if (typeof keyword !== 'string' || !keyword.trim() || keyword.length > 100) throw new TypeError('Invalid directory keyword');
        return keyword.trim();
    });
    const selected = selectAds(ads, input, files);
    const directories = directoriesFor(files, targetDirectory, input.maxDepth, keywords);
    const occupied = new Map(files.map(file => [canonicalKey(file.relativePath), file.assetId]));
    const additions: AdInsertionDecision[] = [];
    const skipped: AdInsertionDecision[] = [];
    const replacedAssetIds = new Set<string>();
    for (const directory of directories) {
        for (const ad of selected) {
            const proposed = normalizeRelativePath([directory, ad.relativePath].filter(Boolean).join('/'));
            const key = canonicalKey(proposed);
            const existingAssetId = occupied.get(key);
            if ([...occupied.keys()].some(path => path !== key && (path.startsWith(`${key}/`) || key.startsWith(`${path}/`)))) {
                throw new TypeError('Ad insertion path conflicts with an existing directory');
            }
            if (existingAssetId && input.conflictPolicy === 'SKIP') {
                skipped.push({ sourceAssetId: ad.assetId, relativePath: proposed, conflictResult: 'SKIPPED' });
                continue;
            }
            if (existingAssetId && input.conflictPolicy === 'REPLACE') {
                occupied.set(key, ad.assetId);
                replacedAssetIds.add(existingAssetId);
                additions.push({ sourceAssetId: ad.assetId, relativePath: proposed, conflictResult: 'REPLACED', replacedAssetId: existingAssetId });
                continue;
            }
            if (existingAssetId || occupied.has(key)) {
                const renamed = uniqueRenamedPath(proposed, new Set(occupied.keys()));
                occupied.set(canonicalKey(renamed), ad.assetId);
                additions.push({ sourceAssetId: ad.assetId, relativePath: renamed, conflictResult: 'RENAMED' });
                continue;
            }
            occupied.set(key, ad.assetId);
            additions.push({ sourceAssetId: ad.assetId, relativePath: proposed, conflictResult: 'NONE' });
        }
    }
    return { additions, skipped, replacedAssetIds: [...replacedAssetIds].sort() };
}
