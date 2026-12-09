# Documentation

项目文档的统一入口。

## 目录结构

### guides/
开发指南和教程
- **plugin-development.md** - 插件开发完整指南
- **plugin-packaging.md** - 插件打包与分发
- **plugin-ux-standard.md** - 插件用户体验标准
- **plugin-quick-reference.md** - 快速参考手册
- **service-integration.md** - 服务集成指南
- **history/skin-aurora.md** - 极光皮肤（已归档）：token 皮肤插件的源码工程、构建、打包与安装

### reference/
参考文档和规范
- **service-standard.md** - 服务标准
- **plugin-source-standard.md** - 插件源码标准
- **plugin-structure.md** - 插件结构规范
- **public-plugins.md** - 公共插件清单
- **unification-verification.md** - 统一重构验证报告（2026-11-09 快照：e2e 六层矩阵 + 复杂度度量）
- **capability-routing.md** - **能力路由规范**：每个工具面领域必须声明路由卡（模型第一时间发现工具、准确选工具）
- **renderer-abi-draft.md** - **呈现层接口草案（v0.1，待评审）**：把 UI 线与宿主 GUI 外壳的呈现扩展收敛成 `renderer@1` / `layout@1` / `skin@1` 声明，含迁移顺序与待拍板项

### 顶层文档
- [../README.md](../README.md) - 流水线总览
- [ARCHITECTURE.md](ARCHITECTURE.md) · [仓库布局](repo-layout.md) - 架构与依赖方向（现状）
- [CONTRIBUTING.md](CONTRIBUTING.md) - 贡献流程与门禁
- [POLICY.md](POLICY.md) - **强制规则：所有插件基于 foundation 接口开发**
- [plugin-composition-standard.md](plugin-composition-standard.md) - **插件组合标准**：接口清单 + `dsh.interfaces` 声明 + 组合规则 + 迁移批次（取代 allowlist 的逐包豁免）
- [APP-STANDARD.md](APP-STANDARD.md) - **App 标准（强制）**：一个 app 的声明、目录、清单、拼装、闸门与新增流程；声明即注册（唯一拼装器/校验器）
- [APP-MARKETPLACE.md](APP-MARKETPLACE.md) - **App 装/卸接口**：随包清单字段、`capyclaw_apps` / `capyclaw_app_install` / `capyclaw_app_uninstall`、dry-run 与确认、数据目录与卸载边界、仓库侧加/删 app 的步骤与当前缺口
- [HOST-ADAPTER.md](HOST-ADAPTER.md) - 宿主适配层规范（dsh 是硬件，foundation 是操作系统）
- [FOUNDATION.md](FOUNDATION.md) - 基石层：目标态、ABI 与迁移路线
- [spec/plugin-abi.md](spec/plugin-abi.md) - 插件 ABI 规范 v1（规范性文档）
- [reports/foundation-benchmark.md](reports/foundation-benchmark.md) - 新旧规则量化对比报告
- [reports/real-dsh-verification.md](reports/real-dsh-verification.md) - 前期真实 dsh 环境验证（浏览器操控）
- [reports/foundation-hardening.md](reports/foundation-hardening.md) - 生命周期/Host 加固、当前源码真实 dsh 验证及交付审计
- [reports/no-new-ports.md](reports/no-new-ports.md) - 收敛端口：`os.web@1`、各插件改挂同源前缀、端口闸与可回滚说明
- [reports/session-surface.md](reports/session-surface.md) - 每会话一个界面、状态跨重启、共享 HTTP 工具去重与 L8 单端口协同层
- [PUBLISHING.md](PUBLISHING.md) - 发布到 npm
- [PLUGIN_DISTRIBUTION.md](PLUGIN_DISTRIBUTION.md) - 插件分发机制
- [SECURITY.md](SECURITY.md) - npm 包所有权与插件安全配置

## 快速开始

- 插件开发：[guides/plugin-development.md](guides/plugin-development.md)
- 发布流程：[PUBLISHING.md](PUBLISHING.md)

## 文档维护原则

1. **唯一权威来源** - 每个主题只有一份权威文档
2. **分层清晰** - 顶层（为什么）、guides（怎么做）、reference（是什么）
3. **保持更新** - 文档与代码同步更新

## 读之前先知道

- **读者只有 agent**。这个仓没有「人类读者」这个角色：读文档的是写代码、调工具、答问题的 agent。所以文档要短、要准、不重复；能一句话讲清就不写一段。
- **`history/` 是归档，不代表现状**。那里记录的是当时的事实（含曾经的端口方案），不要照着做；现状看 `reference/` 与 `ARCHITECTURE.md`。
- **地址只有一种写法**：作品 `/s/<会话id>/...`、工作台 `/capyclaw/<名字>/`，都是同源相对路径，**不写端口**。守卫 `npm run check:address` 会把任何写死端口的说明判失败。
