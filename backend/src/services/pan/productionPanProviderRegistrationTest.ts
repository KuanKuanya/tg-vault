import assert from 'node:assert/strict';
import test from 'node:test';
import { providerImplementationStatus, registeredPanProviderTypes } from './productionPanProvider.js';
import { PAN_PROVIDER_METHODS, productionProviderAudit, registerProductionPanProviders } from './productionPanProviderRegistration.js';

/**
 * M7-S2 生产提供方注册入口单测。
 *
 * 关键断言：真实远端实现（baiduNative / quarkNative）**不满足** `PanProvider` 契约，
 * 因此绝不能被注册成生产分发工厂（模拟/桩实现不得冒充生产实现）。
 */

test('生产工厂注册是幂等的：重复调用不重复注册也不抛错', () => {
    const first = registerProductionPanProviders();
    const second = registerProductionPanProviders();
    assert.deepEqual(second, first);
    assert.equal(productionProviderAudit().length, first.length);
});

test('baidu/quark 的原生实现不满足 PanProvider 契约，必须拒绝注册', () => {
    const audits = registerProductionPanProviders();
    for (const type of ['baidu', 'quark']) {
        const audit = audits.find(entry => entry.type === type);
        assert.ok(audit, `缺少 ${type} 的审计结论`);
        assert.equal(audit!.reasonCode, 'PROVIDER_NOT_IMPLEMENTED');
        assert.equal(audit!.contract, 'NativeProvider');
        assert.ok(audit!.missingMethods.length > 0, '必须列出缺失的 PanProvider 方法');
        for (const method of PAN_PROVIDER_METHODS) {
            assert.ok(audit!.missingMethods.includes(method), `缺少 ${method}`);
        }
        assert.equal(registeredPanProviderTypes().includes(type), false, `${type} 不得被注册为生产分发工厂`);
        const status = providerImplementationStatus(type);
        assert.equal(status?.reasonCode, 'PROVIDER_NOT_IMPLEMENTED');
        assert.ok(status && status.detail.length > 0);
    }
});

test('审计结论里不得出现凭据、分享链接或提取码', () => {
    const audits = registerProductionPanProviders();
    const serialized = JSON.stringify(audits);
    assert.doesNotMatch(serialized, /cookie|BDUSS|stoken|extractionCode|pwd=|accessToken/i);
});
