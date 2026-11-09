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
- **skin-aurora.md** - 极光皮肤：token 皮肤插件的源码工程、构建、打包与安装

### reference/
参考文档和规范
- **service-standard.md** - 服务标准
- **plugin-source-standard.md** - 插件源码标准
- **plugin-structure.md** - 插件结构规范
- **public-plugins.md** - 公共插件清单
- **unification-verification.md** - 统一重构验证报告（e2e 六层矩阵 + 复杂度度量）

### 顶层文档
- [../README.md](../README.md) - 流水线总览
- [ARCHITECTURE.md](ARCHITECTURE.md) - 架构与依赖方向（现状）
- [CONTRIBUTING.md](CONTRIBUTING.md) - 贡献流程与门禁
- [POLICY.md](POLICY.md) - **强制规则：所有插件基于 foundation 接口开发**
- [HOST-ADAPTER.md](HOST-ADAPTER.md) - 宿主适配层规范（dsh 是硬件，foundation 是操作系统）
- [FOUNDATION.md](FOUNDATION.md) - 基石层：目标态、ABI 与迁移路线
- [spec/plugin-abi.md](spec/plugin-abi.md) - 插件 ABI 规范 v1（规范性文档）
- [reports/foundation-benchmark.md](reports/foundation-benchmark.md) - 新旧规则量化对比报告
- [reports/real-dsh-verification.md](reports/real-dsh-verification.md) - 前期真实 dsh 环境验证（浏览器操控）
- [reports/foundation-hardening.md](reports/foundation-hardening.md) - 生命周期/Host 加固、当前源码真实 dsh 验证及交付审计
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
