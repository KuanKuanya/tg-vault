# 归档文档

本目录保存**已被替代或仅具历史参考价值**的设计文档，避免实现阶段误用旧约束、旧阶段顺序或旧接口假设。除非明确回溯历史，不要把这些文档作为当前实现依据。

当前有效文档以 [自动化资源运营平台总方案](../automated-resource-operations-platform-plan.md) 及 [docs 目录](../) 中未归档文档为准。

| 归档文档 | 原用途 | 归档原因 / 替代文档 |
| --- | --- | --- |
| [resource-platform-architecture.md](resource-platform-architecture.md) | TG Vault × Halo 早期总体架构、边界、数据流与下载授权设计 | 初始架构稿；数据库迁移假设、插件接口和平台运营模型已被后续实现与总方案更新。系统边界可参考总方案 §3 与 [Halo 插件改造计划](../halo-integration-plan.md) |
| [resource-collector-plan.md](resource-collector-plan.md) | 采集域初版二开计划、基础表与 Telegram 适配设想 | 去重、原始快照、多来源适配与主档模型已由总方案 §5/§6 升级；不再按旧采集阶段拆分实现 |
| [resource-platform-implementation-plan.md](resource-platform-implementation-plan.md) | 早期子代理分工与分期执行计划 | 阶段顺序已由 [总方案 §15](../automated-resource-operations-platform-plan.md#15-阶段实施计划与验收) 的 M0～M7 替代；实际进度见 [自动运营 A1 开发进度](../automation-development-progress.md) |
| [private-cloud-save.md](private-cloud-save.md) | Telegram 采集资源私有转存功能说明与验收范围 | 部分描述已过时（如 Halo 发布与真实网盘接入边界）；当前能力以总方案、[多网盘分发技术方案](../multi-pan-distribution-technical-plan.md) 和实际代码为准 |

已删除的过时文档：

- `local-ai-resource-assistant-plan.md`：内容已升级并并入 [自动化资源运营平台总方案](../automated-resource-operations-platform-plan.md)，不再保留独立 AI 方案。
