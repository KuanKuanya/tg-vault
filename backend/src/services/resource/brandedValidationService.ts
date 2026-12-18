import { createHash } from 'node:crypto';
import { inspectDisclaimerContent, parseParenEncodedFileName } from './brandAssetService.js';

/**
 * BRANDED 成品校验（总方案 §8.5）。
 *
 * 校验项：
 * 1. 每个 INSERT/REPLACE 目标路径在 BRANDED 清单中存在；
 * 2. 目标文件 SHA-256 与计划快照一致；
 * 3. 目标路径无路径穿越（无 `..`、无绝对路径、无反斜杠、无控制字符）；
 * 4. 无重复冲突（同一目标路径不得被两条计划条目占用，清单内路径唯一）；
 * 5. 括号编码文件名正确（`name (2).txt` 必须有 `name.txt` 与连续的中间序号）；
 * 6. 广告与免责声明的数量、位置符合策略（数量与计划一致、目录在目标目录与深度上限内）；
 * 7. 声明文件可读且不含敏感凭据。
 *
 * 结论：未通过校验的 BRANDED 成品不得进入分发或发布（服务层阻断）。
 * 本文件是纯函数层：不查库、不做网络请求。
 */

/** 校验对象：计划条目。 */
export interface BrandedValidationItem {
    /** 目标相对路径。 */
    destinationPath: string;
    /** 计划动作。 */
    action: 'INSERT' | 'SKIP' | 'REPLACE';
    /** 插入角色。 */
    insertRole: 'AD' | 'DISCLAIMER';
    /** 计划快照里的期望指纹（品牌资产指纹或渲染后的声明指纹）。 */
    expectedSha256: string | null;
}

/** 校验对象：BRANDED 清单条目。 */
export interface BrandedValidationAsset {
    /** 相对路径。 */
    relativePath: string;
    /** 内容指纹。 */
    sha256: string | null;
    /** 字节数。 */
    sizeBytes: number | null;
    /** 资产角色。 */
    role: 'FILE' | 'COVER' | 'AD_INSERT' | 'DISCLAIMER';
}

/** 校验策略。 */
export interface BrandedValidationPolicy {
    /** 目标目录（相对路径，空串表示根目录）。 */
    targetDirectory: string;
    /** 目录深度上限。 */
    maxDepth: number;
    /** 选取策略。 */
    selection: 'ALL' | 'RANDOM';
    /** 期望的广告条目数量（来自计划快照）。 */
    expectedAdItems: number;
    /** 期望的免责声明条目数量（来自计划快照）。 */
    expectedDisclaimerItems: number;
}

/** 校验输入。 */
export interface BrandedValidationInput {
    /** 计划种类。 */
    planKind: 'AD_INSERT' | 'DISCLAIMER_INSERT' | 'MIXED';
    /** 计划条目。 */
    items: readonly BrandedValidationItem[];
    /** BRANDED 清单条目。 */
    assets: readonly BrandedValidationAsset[];
    /** 校验策略。 */
    policy: BrandedValidationPolicy;
    /** 声明文件正文（按目标路径索引）；缺失即视为不可读。 */
    disclaimerContents?: Readonly<Record<string, string>>;
}

/** 单条失败明细。 */
export interface BrandedValidationFailure {
    /** 稳定错误码。 */
    code: string;
    /** 相关路径。 */
    path?: string;
    /** 补充说明（不含凭据）。 */
    detail?: string;
}

/** 校验摘要（写入 resource_asset_sets.validation_summary）。 */
export interface BrandedValidationSummary {
    planKind: string;
    totalItems: number;
    insertItems: number;
    replaceItems: number;
    skipItems: number;
    adItems: number;
    disclaimerItems: number;
    manifestFileCount: number;
    missingPaths: string[];
    sha256Mismatches: string[];
    unsafePaths: string[];
    duplicatePaths: string[];
    invalidParenNames: string[];
    policyViolations: string[];
    unreadableDisclaimers: string[];
    failureCodes: string[];
}

/** 校验结论。 */
export interface BrandedValidationResult {
    state: 'PASSED' | 'FAILED';
    checkedAt: string;
    summary: BrandedValidationSummary;
    failures: BrandedValidationFailure[];
}

const UNSAFE_PATH_PATTERN = /(^|\/)\.{1,2}(\/|$)|^\/|\/$|\/\/|^[A-Za-z]:|[\u0000-\u001f\u007f]/;

/** 目录深度（相对目标目录）。 */
function depthWithin(directory: string, targetDirectory: string): number {
    const relative = targetDirectory ? directory.slice(targetDirectory.length).replace(/^\//, '') : directory;
    return relative ? relative.split('/').length : 0;
}

function directoryOf(relativePath: string): string {
    const slash = relativePath.lastIndexOf('/');
    return slash < 0 ? '' : relativePath.slice(0, slash);
}

/**
 * 校验 BRANDED 成品清单。
 *
 * 任何一项不满足即整体 FAILED——不做"部分通过"，避免未校验内容被下游当作可信成品。
 */
export function validateBrandedAssetSet(input: BrandedValidationInput, now: Date = new Date()): BrandedValidationResult {
    const failures: BrandedValidationFailure[] = [];
    const items = Array.isArray(input?.items) ? input.items : [];
    const assets = Array.isArray(input?.assets) ? input.assets : [];
    const policy = input?.policy;
    if (!policy) throw new TypeError('BRANDED 校验缺少策略');

    const assetByPath = new Map<string, BrandedValidationAsset>();
    for (const asset of assets) {
        const key = asset.relativePath.toUpperCase();
        if (assetByPath.has(key)) {
            failures.push({ code: 'BRANDED_DUPLICATE_ASSET', path: asset.relativePath, detail: '成品清单存在重复路径' });
            continue;
        }
        assetByPath.set(key, asset);
    }

    const missingPaths: string[] = [];
    const sha256Mismatches: string[] = [];
    const unsafePaths: string[] = [];
    const duplicatePaths: string[] = [];
    const invalidParenNames: string[] = [];
    const policyViolations: string[] = [];
    const unreadableDisclaimers: string[] = [];

    const seenDestination = new Set<string>();
    for (const item of items) {
        const path = item.destinationPath;
        const key = path.toUpperCase();
        if (seenDestination.has(key)) {
            failures.push({ code: 'BRANDED_DUPLICATE_PATH', path, detail: '同一目标路径被多条计划条目占用' });
            duplicatePaths.push(path);
        }
        seenDestination.add(key);

        if (UNSAFE_PATH_PATTERN.test(path) || path.includes('\\')) {
            failures.push({ code: 'BRANDED_PATH_UNSAFE', path, detail: '目标路径存在路径穿越或非法字符' });
            unsafePaths.push(path);
            continue;
        }

        if (item.action === 'SKIP') continue;

        const asset = assetByPath.get(key);
        if (!asset) {
            failures.push({ code: 'BRANDED_PATH_MISSING', path, detail: '成品清单缺少该目标路径' });
            missingPaths.push(path);
            continue;
        }
        if (item.expectedSha256 && asset.sha256 && item.expectedSha256.toLowerCase() !== asset.sha256.toLowerCase()) {
            failures.push({ code: 'BRANDED_SHA256_MISMATCH', path, detail: '成品内容指纹与计划快照不一致' });
            sha256Mismatches.push(path);
        }
        if (item.insertRole === 'DISCLAIMER') {
            const content = input.disclaimerContents?.[path];
            if (typeof content !== 'string') {
                failures.push({ code: 'BRANDED_DISCLAIMER_UNREADABLE', path, detail: '声明文件不可读' });
                unreadableDisclaimers.push(path);
            } else {
                const inspected = inspectDisclaimerContent(content);
                if (!inspected.readable) {
                    failures.push({ code: inspected.reason === 'DISCLAIMER_CONTAINS_CREDENTIAL' ? 'BRANDED_DISCLAIMER_CREDENTIAL' : 'BRANDED_DISCLAIMER_UNREADABLE', path, detail: inspected.reason ?? undefined });
                    unreadableDisclaimers.push(path);
                } else {
                    const digest = createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
                    if (item.expectedSha256 && digest !== item.expectedSha256.toLowerCase()) {
                        failures.push({ code: 'BRANDED_SHA256_MISMATCH', path, detail: '声明文件指纹与渲染哈希不一致' });
                        sha256Mismatches.push(path);
                    }
                }
            }
        }
    }

    // 括号编码文件名正确性：`name (n).ext` 必须有 `name.ext`，且 2..n-1 连续存在。
    const directoryFiles = new Map<string, Set<string>>();
    for (const asset of assets) {
        const directory = directoryOf(asset.relativePath);
        const name = asset.relativePath.slice(directory ? directory.length + 1 : 0);
        if (!directoryFiles.has(directory)) directoryFiles.set(directory, new Set());
        directoryFiles.get(directory)!.add(name);
    }
    for (const [directory, names] of directoryFiles) {
        const parsed = [...names].map(name => ({ name, parsed: parseParenEncodedFileName(name) }));
        for (const { name, parsed: info } of parsed) {
            if (info.index === null) continue;
            const baseName = `${info.base}${info.extension}`;
            if (!names.has(baseName)) {
                failures.push({ code: 'BRANDED_PAREN_NAME_INVALID', path: directory ? `${directory}/${name}` : name, detail: '括号编码文件缺少同名基准文件' });
                invalidParenNames.push(name);
                continue;
            }
            for (let index = 2; index < info.index; index += 1) {
                const expected = `${info.base} (${index})${info.extension}`;
                if (!names.has(expected)) {
                    failures.push({ code: 'BRANDED_PAREN_NAME_INVALID', path: directory ? `${directory}/${name}` : name, detail: '括号编码序号不连续' });
                    invalidParenNames.push(name);
                    break;
                }
            }
        }
    }

    // 数量与位置策略。
    const adItems = items.filter(item => item.insertRole === 'AD' && item.action !== 'SKIP').length;
    const disclaimerItems = items.filter(item => item.insertRole === 'DISCLAIMER' && item.action !== 'SKIP').length;
    if (policy.expectedAdItems >= 0 && adItems !== policy.expectedAdItems) {
        failures.push({ code: 'BRANDED_POLICY_COUNT_MISMATCH', detail: `广告条目数量 ${adItems} 与策略期望 ${policy.expectedAdItems} 不一致` });
        policyViolations.push(`ad-count:${adItems}!=${policy.expectedAdItems}`);
    }
    if (policy.expectedDisclaimerItems >= 0 && disclaimerItems !== policy.expectedDisclaimerItems) {
        failures.push({ code: 'BRANDED_POLICY_COUNT_MISMATCH', detail: `免责声明条目数量 ${disclaimerItems} 与策略期望 ${policy.expectedDisclaimerItems} 不一致` });
        policyViolations.push(`disclaimer-count:${disclaimerItems}!=${policy.expectedDisclaimerItems}`);
    }
    const targetDirectory = policy.targetDirectory ?? '';
    for (const item of items) {
        if (item.action === 'SKIP') continue;
        const directory = directoryOf(item.destinationPath);
        if (targetDirectory && directory !== targetDirectory && !directory.startsWith(`${targetDirectory}/`)) {
            failures.push({ code: 'BRANDED_POLICY_POSITION', path: item.destinationPath, detail: '目标路径不在目标目录内' });
            policyViolations.push(`position:${item.destinationPath}`);
            continue;
        }
        if (depthWithin(directory, targetDirectory) > policy.maxDepth) {
            failures.push({ code: 'BRANDED_POLICY_POSITION', path: item.destinationPath, detail: '目标路径超出目录深度上限' });
            policyViolations.push(`depth:${item.destinationPath}`);
        }
    }

    const summary: BrandedValidationSummary = {
        planKind: input.planKind,
        totalItems: items.length,
        insertItems: items.filter(item => item.action === 'INSERT').length,
        replaceItems: items.filter(item => item.action === 'REPLACE').length,
        skipItems: items.filter(item => item.action === 'SKIP').length,
        adItems,
        disclaimerItems,
        manifestFileCount: assets.length,
        missingPaths: [...new Set(missingPaths)].sort(),
        sha256Mismatches: [...new Set(sha256Mismatches)].sort(),
        unsafePaths: [...new Set(unsafePaths)].sort(),
        duplicatePaths: [...new Set(duplicatePaths)].sort(),
        invalidParenNames: [...new Set(invalidParenNames)].sort(),
        policyViolations: [...new Set(policyViolations)].sort(),
        unreadableDisclaimers: [...new Set(unreadableDisclaimers)].sort(),
        failureCodes: [...new Set(failures.map(failure => failure.code))].sort(),
    };

    return {
        state: failures.length ? 'FAILED' : 'PASSED',
        checkedAt: now.toISOString(),
        summary,
        failures,
    };
}
