import { createHash } from 'node:crypto';
import { normalizeRelativePath } from './manifestService.js';

export type AdMatchMode = 'exact' | 'contains' | 'regex';
export type AdScanDisposition = 'KEEP' | 'QUARANTINE';

export interface AdPatternRule {
    id: string;
    mode: AdMatchMode;
    value: string;
    action?: 'QUARANTINE' | 'REVIEW';
}

export interface AdAllowRule {
    mode: 'exact' | 'contains';
    value: string;
}

export interface AdScanPolicy {
    allowlist: readonly AdAllowRule[];
    rules: readonly AdPatternRule[];
    allowedExtensions: readonly string[];
    maxDepth: number;
}

export interface AdScanAsset {
    assetId: string;
    relativePath: string;
}

export interface AdScanItem {
    assetId: string;
    relativePath: string;
    disposition: AdScanDisposition;
    suggestedAction: 'KEEP' | 'QUARANTINE' | 'REVIEW';
    reasonCode: 'ALLOWLISTED' | 'OUT_OF_SCOPE_EXTENSION' | 'OUT_OF_SCOPE_DEPTH' | 'NO_MATCH' | 'RULE_MATCH';
    ruleId: string | null;
}

export interface AdScanResult {
    assetSetId: string;
    scanVersion: string;
    policySnapshot: AdScanPolicy;
    items: AdScanItem[];
}

export interface ConfirmedAdScan {
    assetSetId: string;
    scanVersion: string;
    action: 'QUARANTINE' | 'KEEP_ALL';
    assetIds: string[];
}

const MAX_ASSETS = 20_000;
const MAX_ALLOW_RULES = 128;
const MAX_RULES = 100;
const MAX_REGEX_RULES = 100;
const MAX_REGEX_ASSETS = 2_000;
const MAX_RULE_VALUE_LENGTH = 512;
const MAX_REGEX_LENGTH = 200;
const MAX_DEPTH = 64;

function requiredText(value: unknown, field: string, maxLength: number): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new TypeError(`Invalid ${field}`);
    }
    return value.trim();
}

function normalizeNeedle(value: string): string {
    return value.normalize('NFC');
}

function validateBoundedRegex(value: string): void {
    if (value.length > MAX_REGEX_LENGTH) throw new TypeError('Regex rule exceeds the supported length');
    let inCharacterClass = false;
    let escaped = false;
    let quantifiers = 0;
    for (let index = 0; index < value.length; index++) {
        const character = value[index];
        if (escaped) {
            if (/[1-9]/u.test(character) || character === 'k') throw new TypeError('Regex backreferences are unsupported');
            escaped = false;
            continue;
        }
        if (character === '\\') {
            escaped = true;
            continue;
        }
        if (inCharacterClass) {
            if (character === ']') inCharacterClass = false;
            continue;
        }
        if (character === '[') {
            inCharacterClass = true;
            continue;
        }
        if (character === '(' || character === ')' || character === '|') {
            throw new TypeError('Regex groups, alternation and lookarounds are unsupported');
        }
        if (character === '*' || character === '+' || character === '?') {
            quantifiers++;
        } else if (character === '{') {
            const match = value.slice(index).match(/^\{(\d+)(?:,(\d*))?\}/u);
            if (!match) throw new TypeError('Invalid bounded regex quantifier');
            const minimum = Number(match[1]);
            const maximum = match[2] === undefined ? minimum : match[2] === '' ? Infinity : Number(match[2]);
            if (minimum > 255 || maximum > 255 || maximum < minimum) {
                throw new TypeError('Regex repetition must be bounded to 255 characters');
            }
            quantifiers++;
            index += match[0].length - 1;
        }
        if (quantifiers > 1) throw new TypeError('Regex rules support only one quantifier');
    }
    if (escaped || inCharacterClass) throw new TypeError('Incomplete regex escape or character class');
}

function normalizePolicy(input: AdScanPolicy): AdScanPolicy {
    if (!input || !Array.isArray(input.allowlist) || !Array.isArray(input.rules)
        || !Array.isArray(input.allowedExtensions) || !Number.isInteger(input.maxDepth)
        || input.maxDepth < 0 || input.maxDepth > MAX_DEPTH) {
        throw new TypeError('Invalid ad scan policy');
    }
    if (input.allowlist.length > MAX_ALLOW_RULES || input.rules.length > MAX_RULES) {
        throw new RangeError('Ad scan policy exceeds rule limits');
    }
    const allowlist = input.allowlist.map(rule => {
        if (!rule || (rule.mode !== 'exact' && rule.mode !== 'contains')) throw new TypeError('Invalid allowlist rule');
        return { mode: rule.mode, value: normalizeNeedle(requiredText(rule.value, 'allowlist value', MAX_RULE_VALUE_LENGTH)) };
    });
    const ids = new Set<string>();
    const rules = input.rules.map(rule => {
        if (!rule || !['exact', 'contains', 'regex'].includes(rule.mode)) throw new TypeError('Invalid ad rule mode');
        const id = requiredText(rule.id, 'ad rule ID', 128);
        if (ids.has(id)) throw new TypeError('Duplicate ad rule ID');
        ids.add(id);
        const value = normalizeNeedle(requiredText(rule.value, 'ad rule value', MAX_RULE_VALUE_LENGTH));
        if (rule.mode === 'regex') {
            validateBoundedRegex(value);
            try { new RegExp(value, 'iu'); }
            catch { throw new TypeError('Invalid regex rule'); }
        }
        const action = rule.action ?? 'REVIEW';
        if (action !== 'QUARANTINE' && action !== 'REVIEW') throw new TypeError('Invalid ad rule action');
        return { id, mode: rule.mode, value, action };
    });
    if (rules.filter(rule => rule.mode === 'regex').length > MAX_REGEX_RULES) {
        throw new RangeError('Ad scan policy exceeds regex rule limit');
    }
    const allowedExtensions = input.allowedExtensions.map(extension => {
        const normalized = requiredText(extension, 'file extension', 32).toLocaleLowerCase('en-US');
        const prefixed = normalized.startsWith('.') ? normalized : `.${normalized}`;
        if (!/^\.[a-z0-9][a-z0-9._+-]*$/u.test(prefixed)) throw new TypeError('Invalid file extension');
        return prefixed;
    });
    if (new Set(allowedExtensions).size !== allowedExtensions.length) throw new TypeError('Duplicate file extension');
    return { allowlist, rules, allowedExtensions: allowedExtensions.sort(), maxDepth: input.maxDepth };
}

function matches(mode: 'exact' | 'contains', needle: string, path: string, fileName: string): boolean {
    if (mode === 'exact') return path === needle || fileName === needle;
    const normalized = needle.toLocaleLowerCase('en-US');
    return path.toLocaleLowerCase('en-US').includes(normalized) || fileName.toLocaleLowerCase('en-US').includes(normalized);
}

function matchRule(rules: readonly AdPatternRule[], path: string, fileName: string): AdPatternRule | undefined {
    for (const mode of ['exact', 'contains', 'regex'] as const) {
        for (const rule of rules) {
            if (rule.mode !== mode) continue;
            if (mode === 'regex') {
                const matcher = new RegExp(rule.value, 'iu');
                if (matcher.test(fileName)) return rule;
            } else if (matches(mode, rule.value, path, fileName)) {
                return rule;
            }
        }
    }
    return undefined;
}

export function scanResourceAssets(input: {
    assetSetId: string;
    assets: readonly AdScanAsset[];
    policySnapshot: AdScanPolicy;
}): AdScanResult {
    const assetSetId = requiredText(input.assetSetId, 'asset set ID', 128);
    if (!Array.isArray(input.assets) || input.assets.length > MAX_ASSETS) throw new RangeError('Asset count exceeds scan limits');
    const policySnapshot = normalizePolicy(input.policySnapshot);
    const regexRuleCount = policySnapshot.rules.filter(rule => rule.mode === 'regex').length;
    if (regexRuleCount * input.assets.length > MAX_REGEX_ASSETS) throw new RangeError('Regex scan exceeds comparison budget');

    const assetIds = new Set<string>();
    const paths = new Set<string>();
    const normalized = input.assets.map(asset => {
        if (!asset) throw new TypeError('Missing scan asset');
        const assetId = requiredText(asset.assetId, 'asset ID', 128);
        if (assetIds.has(assetId)) throw new TypeError('Duplicate scan asset ID');
        assetIds.add(assetId);
        const relativePath = normalizeRelativePath(asset.relativePath);
        const pathKey = relativePath.toLocaleLowerCase('en-US').normalize('NFC');
        if (paths.has(pathKey)) throw new TypeError('Duplicate scan asset path');
        paths.add(pathKey);
        const parts = relativePath.split('/');
        return { assetId, relativePath, fileName: parts.at(-1)!, depth: parts.length - 1 };
    });
    const items = normalized.map(({ assetId, relativePath, fileName, depth }): AdScanItem => {
        if (policySnapshot.allowedExtensions.length) {
            const dot = fileName.lastIndexOf('.');
            const extension = dot > 0 ? fileName.slice(dot).toLocaleLowerCase('en-US') : '';
            if (!policySnapshot.allowedExtensions.includes(extension)) {
                return { assetId, relativePath, disposition: 'KEEP', suggestedAction: 'KEEP', reasonCode: 'OUT_OF_SCOPE_EXTENSION', ruleId: null };
            }
        }
        if (depth > policySnapshot.maxDepth) {
            return { assetId, relativePath, disposition: 'KEEP', suggestedAction: 'KEEP', reasonCode: 'OUT_OF_SCOPE_DEPTH', ruleId: null };
        }
        if (policySnapshot.allowlist.some(rule => matches(rule.mode, rule.value, relativePath, fileName))) {
            return { assetId, relativePath, disposition: 'KEEP', suggestedAction: 'KEEP', reasonCode: 'ALLOWLISTED', ruleId: null };
        }
        const rule = matchRule(policySnapshot.rules, relativePath, fileName);
        return rule
            ? { assetId, relativePath, disposition: 'QUARANTINE', suggestedAction: rule.action ?? 'REVIEW', reasonCode: 'RULE_MATCH', ruleId: rule.id }
            : { assetId, relativePath, disposition: 'KEEP', suggestedAction: 'KEEP', reasonCode: 'NO_MATCH', ruleId: null };
    });
    const identity = JSON.stringify({
        assetSetId,
        policySnapshot,
        assets: normalized.map(({ assetId, relativePath }) => ({ assetId, relativePath }))
            .sort((left, right) => left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1
                : left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0),
    });
    const scanVersion = `sha256:${createHash('sha256').update(identity).digest('hex')}`;
    return { assetSetId, scanVersion, policySnapshot, items };
}

export function confirmAdScan(input: {
    scan: AdScanResult;
    currentScanVersion: string;
    selectedAssetIds: readonly string[];
    action: string;
}): ConfirmedAdScan {
    if (!input.scan || input.currentScanVersion !== input.scan.scanVersion) {
        throw new Error('Stale ad scan version');
    }
    if (input.action === 'KEEP_ALL') {
        if (!Array.isArray(input.selectedAssetIds) || input.selectedAssetIds.length) throw new TypeError('KEEP_ALL requires an empty selection');
        return { assetSetId: input.scan.assetSetId, scanVersion: input.scan.scanVersion, action: 'KEEP_ALL', assetIds: [] };
    }
    if (input.action !== 'QUARANTINE') throw new Error('Only quarantine or keeping all assets is supported');
    if (!Array.isArray(input.selectedAssetIds) || !input.selectedAssetIds.length) {
        throw new TypeError('Select at least one scanned asset');
    }
    const selectable = new Set(input.scan.items
        .filter(item => item.disposition === 'QUARANTINE' && item.reasonCode === 'RULE_MATCH')
        .map(item => item.assetId));
    const selected = new Set<string>();
    for (const value of input.selectedAssetIds) {
        const id = requiredText(value, 'selected asset ID', 128);
        if (selected.has(id)) throw new TypeError('Duplicate selected asset ID');
        if (!selectable.has(id)) throw new Error('Selected asset is not a quarantine match in this scan');
        selected.add(id);
    }
    return { assetSetId: input.scan.assetSetId, scanVersion: input.scan.scanVersion, action: 'QUARANTINE', assetIds: [...selected].sort() };
}
