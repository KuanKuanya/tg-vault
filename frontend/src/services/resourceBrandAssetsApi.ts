import { apiJson } from './httpClient';
import { getApiHeaders } from './clients/clientHeaders';

/**
 * 品牌资产库（M4 内容加工）。
 *
 * 版本化品牌资产：同一 asset_key 的版本只增不覆盖，同一 asset_key 最多一条启用版本；
 * 文本类角色（DISCLAIMER / AD_TEXT）走受控占位符模板，二进制类角色（AD_IMAGE / AD_VIDEO / LOGO）
 * 复用既有 files 行（文件本体走既有上传链路，本模块不提供二进制上传通道）。
 */

/** 品牌资产角色。 */
export type BrandAssetRole = 'AD_IMAGE' | 'AD_VIDEO' | 'AD_TEXT' | 'DISCLAIMER' | 'LOGO';

/** 文本类角色：必须提供受控占位符模板，不接受文件引用。 */
export const BRAND_ASSET_TEXT_ROLES: readonly BrandAssetRole[] = ['DISCLAIMER', 'AD_TEXT'];

/** 免责声明模板允许的受控占位符（与后端白名单一致）。 */
export const DISCLAIMER_PLACEHOLDERS: readonly string[] = [
    'site_name', 'contact_channel', 'source_kinds', 'template_version', 'generated_at',
];

/** 品牌资产适用范围。 */
export interface BrandAssetScope {
    siteKeys?: string[];
    categories?: string[];
    sourceKinds?: string[];
}

/** 品牌资产版本记录。 */
export interface BrandAsset {
    id: string;
    assetKey: string;
    version: number;
    role: BrandAssetRole;
    language: string;
    title: string | null;
    contentTemplate: string | null;
    fileId: string | null;
    relativePath: string | null;
    fileName: string | null;
    sha256: string | null;
    mimeType: string | null;
    sizeBytes: number | null;
    scope: BrandAssetScope;
    enabled: boolean;
    effectiveFrom: string | null;
    effectiveUntil: string | null;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
}

/** 列表过滤条件。 */
export interface BrandAssetFilter {
    assetKey?: string;
    role?: BrandAssetRole;
    language?: string;
    enabledOnly?: boolean;
}

/** 新建品牌资产版本的入参。 */
export interface BrandAssetVersionInput {
    assetKey: string;
    role: BrandAssetRole;
    language?: string;
    title?: string;
    /** 文本类角色必填；二进制类角色必须不传。 */
    contentTemplate?: string;
    /** 二进制类角色必填（files 行 UUID）；文本类角色必须不传。 */
    fileId?: string;
    relativePath?: string;
    fileName?: string;
    sha256?: string;
    mimeType?: string;
    sizeBytes?: number;
    scope?: BrandAssetScope;
    enabled?: boolean;
    effectiveFrom?: string | null;
    effectiveUntil?: string | null;
}

/** 免责声明站点信息（受限配置）。 */
export interface DisclaimerSiteConfig {
    siteName: string;
    contactChannel: string;
    siteKey: string;
}

/** 免责声明渲染预览结果。 */
export interface DisclaimerPreview {
    brandAssetId: string;
    version: number;
    content: string;
    sha256: string;
    sizeBytes: number;
    placeholders: string[];
}

const brandAssetsPath = '/api/resource-brand-assets';

function post<Result>(path: string, body: object) {
    return apiJson<Result>(path, {
        method: 'POST', body: JSON.stringify(body),
        headers: getApiHeaders({ 'Content-Type': 'application/json' }),
    });
}

function filterQuery(filter: BrandAssetFilter): string {
    const params = new URLSearchParams();
    if (filter.assetKey) params.set('assetKey', filter.assetKey);
    if (filter.role) params.set('role', filter.role);
    if (filter.language) params.set('language', filter.language);
    if (filter.enabledOnly) params.set('enabledOnly', 'true');
    const query = params.toString();
    return query ? `?${query}` : '';
}

export const brandAssetsApi = {
    /** 列出品牌资产版本（按 asset_key 分组时返回全部版本）。 */
    listBrandAssets(filter: BrandAssetFilter = {}, signal?: AbortSignal) {
        return apiJson<{ assets: BrandAsset[] }>(`${brandAssetsPath}${filterQuery(filter)}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 读取单个品牌资产版本。 */
    getBrandAsset(brandAssetId: string, signal?: AbortSignal) {
        return apiJson<{ asset: BrandAsset }>(`${brandAssetsPath}/${encodeURIComponent(brandAssetId)}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 新建品牌资产版本（版本只增，不覆盖历史版本）。 */
    createBrandAssetVersion(body: BrandAssetVersionInput) {
        return post<{ asset: BrandAsset }>(brandAssetsPath, body);
    },
    /** 启用某个版本（同键启用版本唯一）。 */
    enableBrandAsset(brandAssetId: string) {
        return post<{ asset: BrandAsset }>(`${brandAssetsPath}/${encodeURIComponent(brandAssetId)}/enable`, {});
    },
    /** 停用某个版本（历史版本保留）。 */
    disableBrandAsset(brandAssetId: string) {
        return post<{ asset: BrandAsset }>(`${brandAssetsPath}/${encodeURIComponent(brandAssetId)}/disable`, {});
    },
    /** 读取免责声明站点信息（未配置时返回 null）。 */
    getDisclaimerSiteConfig(signal?: AbortSignal) {
        return apiJson<{ config: DisclaimerSiteConfig | null }>(`${brandAssetsPath}/disclaimer-config`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 保存免责声明站点信息。 */
    setDisclaimerSiteConfig(body: { siteName: string; contactChannel: string; siteKey?: string }) {
        return apiJson<{ config: DisclaimerSiteConfig }>(`${brandAssetsPath}/disclaimer-config`, {
            method: 'PUT', body: JSON.stringify(body),
            headers: getApiHeaders({ 'Content-Type': 'application/json' }),
        });
    },
    /** 渲染预览（只读，不落库）。 */
    previewDisclaimer(body: { brandAssetId: string; siteName?: string; contactChannel?: string; sourceKinds?: string[] }) {
        return post<DisclaimerPreview>(`${brandAssetsPath}/preview`, body);
    },
};
