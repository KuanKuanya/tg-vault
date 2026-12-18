import { baiduNative } from './baiduNative.js';
import { quarkNative } from './quarkNative.js';
import {
    registerPanProviderFactory,
    registerProviderImplementationStatus,
    type PanProviderFactory,
} from './productionPanProvider.js';

/**
 * M7-S2 生产提供方工厂注册入口（总方案 §10.4「模拟 provider 不得进入生产验收结论」、§15.1 M7）。
 *
 * 背景（M7-S2 取证结论）：
 * - `baiduNative`（backend/src/services/pan/baiduNative.ts:868）导出的是 `NativeProvider`
 *   （`start` / `identify` / `drive`），`drive()` 返回的是云存 `CloudDrive`
 *   （inspect / save / verify / upload / download / remove / createOwnShare…），
 *   服务的是「扫码登录 + 分享转存 + 中继」这条链路；
 * - `quarkNative`（backend/src/services/pan/quarkNative.ts:544）导出的是同一个 `NativeProvider` 契约；
 * - 分发执行器需要的是 `PanProvider`
 *   （backend/src/services/pan/panProvider.ts:129：resolveShare / listShareFiles / remoteTransfer /
 *   getTransferStatus / downloadFile / uploadFile / listTargetFiles / verifyTarget / createShare /
 *   checkShare / revokeShare），两者的方法集合并不重合：
 *   两者都缺少「按条目下载/上传（流式 + sha256）」「按条目校验」「撤销分享」「转存任务状态轮询」，
 *   百度侧还没有「创建分享 / 分享可用性回读」。
 *
 * 因此：**这两个模块是真实远端实现，但不是 `PanProvider` 契约的实现**，把它们注册成生产分发工厂
 * 等于把「没有的能力」说成有，本入口按硬约束拒绝注册，并给出稳定原因码 `PROVIDER_NOT_IMPLEMENTED`。
 * 接入真正的 `PanProvider` 实现时，只需要在这里补一个 `factory`（审计会自动放行），无需再改门控。
 *
 * 约束：
 * - 注册必须幂等：重复调用不重复注册、不抛错；
 * - 审计结论只依据运行时真实导出的方法集合，不依据口头声明；
 * - 失败原因码与说明里绝不出现凭据、分享链接或提取码。
 */

/** `PanProvider` 契约必须实现的方法（backend/src/services/pan/panProvider.ts:129）。 */
export const PAN_PROVIDER_METHODS = [
    'resolveShare', 'listShareFiles', 'remoteTransfer', 'getTransferStatus', 'downloadFile', 'uploadFile',
    'listTargetFiles', 'verifyTarget', 'createShare', 'checkShare', 'revokeShare',
] as const;

/** 生产提供方审计结论。 */
export interface ProductionProviderAudit {
    /** 存储账号的 `type`（网盘类型）。 */
    type: string;
    /** 实现所在模块。 */
    module: string;
    /** 候选实现实际满足的契约。 */
    contract: 'PanProvider' | 'NativeProvider' | 'unknown';
    reasonCode: 'PROVIDER_REGISTERED' | 'PROVIDER_NOT_IMPLEMENTED' | 'PROVIDER_FACTORY_MISSING';
    /** 相对 `PanProvider` 契约缺少的方法（用于定位缺口）。 */
    missingMethods: readonly string[];
    detail: string;
}

interface ProviderCandidate {
    type: string;
    module: string;
    /** 候选实现对象：审计与注册都以它的真实导出为准。 */
    implementation: object;
    /** 生产工厂：只有审计通过（满足 `PanProvider` 契约）时才会被注册。 */
    factory?: PanProviderFactory;
}

/**
 * 已知网盘类型的生产候选实现。
 *
 * 这里放的是「真实远端实现」本身，工厂只有在候选满足 `PanProvider` 契约时才会被注册。
 */
const PROVIDER_CANDIDATES: readonly ProviderCandidate[] = [
    { type: 'baidu', module: 'backend/src/services/pan/baiduNative.ts', implementation: baiduNative },
    { type: 'quark', module: 'backend/src/services/pan/quarkNative.ts', implementation: quarkNative },
];

function missingPanProviderMethods(candidate: object): string[] {
    const target = candidate as Record<string, unknown>;
    return PAN_PROVIDER_METHODS.filter(method => typeof target[method] !== 'function');
}

function contractOf(candidate: object): ProductionProviderAudit['contract'] {
    const target = candidate as Record<string, unknown>;
    if (typeof target.start === 'function' && typeof target.identify === 'function' && typeof target.drive === 'function') {
        return 'NativeProvider';
    }
    if (missingPanProviderMethods(candidate).length === 0) return 'PanProvider';
    return 'unknown';
}

let audits: ProductionProviderAudit[] | null = null;

/**
 * 注册生产提供方工厂（幂等）。
 *
 * - 只有候选实现**确实满足 `PanProvider` 契约**时才注册，绝不注册模拟/桩实现；
 * - 不满足时登记稳定原因码 `PROVIDER_NOT_IMPLEMENTED`，供生产账号解析时产出可追溯失败记录。
 */
export function registerProductionPanProviders(): ProductionProviderAudit[] {
    if (audits) return audits;
    const result: ProductionProviderAudit[] = [];
    for (const candidate of PROVIDER_CANDIDATES) {
        const missing = missingPanProviderMethods(candidate.implementation);
        const contract = contractOf(candidate.implementation);
        if (missing.length) {
            const detail = `${candidate.module} 满足的是 ${contract} 契约，未实现 PanProvider（缺少 ${missing.join('、')}）：`
                + '不得作为生产分发实现注册，不会发起远端写入';
            registerProviderImplementationStatus(candidate.type, { reasonCode: 'PROVIDER_NOT_IMPLEMENTED', detail });
            result.push({ type: candidate.type, module: candidate.module, contract,
                reasonCode: 'PROVIDER_NOT_IMPLEMENTED', missingMethods: missing, detail });
            continue;
        }
        if (!candidate.factory) {
            const detail = `${candidate.module} 满足 PanProvider 契约但没有提供按账号构造的生产工厂：未注册`;
            registerProviderImplementationStatus(candidate.type, { reasonCode: 'PROVIDER_NOT_IMPLEMENTED', detail });
            result.push({ type: candidate.type, module: candidate.module, contract,
                reasonCode: 'PROVIDER_FACTORY_MISSING', missingMethods: [], detail });
            continue;
        }
        registerPanProviderFactory(candidate.type, candidate.factory);
        result.push({ type: candidate.type, module: candidate.module, contract, reasonCode: 'PROVIDER_REGISTERED',
            missingMethods: [], detail: '已注册生产提供方工厂' });
    }
    audits = result;
    return audits;
}

/** 当前审计结论；尚未注册时返回空数组。 */
export function productionProviderAudit(): ProductionProviderAudit[] {
    return audits ? [...audits] : [];
}
