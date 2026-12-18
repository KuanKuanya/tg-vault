import { registerCollectorAdapter } from './collectorRegistry.js';
import { manualAdapter } from './manualAdapter.js';
import { rssAdapter } from './rssAdapter.js';
import { websiteAdapter } from './websiteAdapter.js';
import {
    createUnavailableAdapter,
    SOURCE_ADAPTER_NOT_IMPLEMENTED,
    SOURCE_ADAPTER_PUSH_ONLY,
} from './unavailableAdapter.js';

/**
 * M6 采集适配器装配点。
 *
 * 只注册 M6 新增的来源类型；Telegram 采集沿用既有订阅扫描路径（`runCollectionTaskWithItems`），
 * 不在调度器注册表中注册，避免与 Telegram 服务争抢同一任务租约。
 *
 * 尚未实现的来源类型（api / qq_group / tieba / netdisk_share）注册为显式失败占位：
 * 能力缺失必须报错，不得静默成功。
 */
registerCollectorAdapter('manual', manualAdapter);
registerCollectorAdapter('rss', rssAdapter);
registerCollectorAdapter('website', websiteAdapter);
registerCollectorAdapter('api', createUnavailableAdapter('api', {
    code: SOURCE_ADAPTER_NOT_IMPLEMENTED,
    message: 'JSON / 官方 API 采集适配器尚未实现',
}));
registerCollectorAdapter('qq_group', createUnavailableAdapter('qq_group', {
    code: SOURCE_ADAPTER_NOT_IMPLEMENTED,
    message: 'QQ 群采集适配器尚未实现：请使用授权导出或人工导入路径',
}));
registerCollectorAdapter('tieba', createUnavailableAdapter('tieba', {
    code: SOURCE_ADAPTER_NOT_IMPLEMENTED,
    message: '贴吧采集适配器尚未实现',
}));
registerCollectorAdapter('netdisk_share', createUnavailableAdapter('netdisk_share', {
    code: SOURCE_ADAPTER_NOT_IMPLEMENTED,
    message: '网盘分享链接采集适配器尚未实现',
}));
registerCollectorAdapter('webhook', createUnavailableAdapter('webhook', {
    code: SOURCE_ADAPTER_PUSH_ONLY,
    message: 'Webhook 来源由推送驱动，没有拉取式采集实现',
}));

export { manualAdapter, rssAdapter, websiteAdapter };
