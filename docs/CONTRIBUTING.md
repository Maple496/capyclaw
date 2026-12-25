# 贡献指南

欢迎为 DeepSeek Harness 做出贡献！

---

## 开始之前

1. 阅读 [README.md](README.md) 了解项目概况
2. 阅读 [ARCHITECTURE.md](ARCHITECTURE.md) 了解架构设计

---

## 代码组织规范

### 目录职责

**遵循目录职责，不跨层放置代码**（完整说明见 [ARCHITECTURE.md](ARCHITECTURE.md)）：

- `layers/` - 框架运行时源码（l0-foundation / l1-drivers / l2-libraries / l4-shell，分层见
  [ARCHITECTURE.md](ARCHITECTURE.md)）
- `tooling/` - 构建期基建（框架拼装 `assemble-framework.mjs`、镜像与工具链）
- `tooling/tools/` - 插件工具链（校验 / 打包）
- `scripts/` - 仓库运维入口（checks、release、sandbox 探针）
- `docs/` - 工程文档（guides / reference / spec / reports）

> app 套件（ppt / canvas / browser / rsp / mail / unkernel / demo）的源码、构建流水线与文档
> 在独立仓 `../capyclaw-app-suites`，本仓不再有 `layers/l3-suites/`。改套件请去那个仓。

### 生成物不要手改

`meta/capyclaw-registry.json` 与 `meta/npm-table.md` 由 `gen-registry` / `gen-npm-table` 生成，
不要手改。它们都已在 `.gitattributes` 标记为 `linguist-generated`。

- 要改清单/外壳，改**生成它的模板**（`tooling/build/`、`scripts/release/`），不要改产物；
  否则下一次生成会覆盖，且 `npm run check` 会报漂移。
- **review PR 时请优先看 `layers/` 与 `tooling/` 源码**：`artifacts/framework/package` 是拼装结果，
  由 `npm run assemble:framework` 机械重写。

### 新增目录

**每个新目录必须包含 README.md**，说明：
- 目录职责
- 包含内容
- 使用方式
- 注意事项

### 依赖管理

**跨模块引用通过声明的 API**：

```javascript
// ✅ 正确：通过 package.json exports
import { stagePlugin } from '@capyclaw/plugin-kit/packaging/pack'

// ❌ 错误：直接引用内部路径
import { stagePlugin } from '../../layers/l0-foundation/capyclaw-plugin-kit/src/pack.mjs'
```

---

## 开发流程

### 1. 创建分支

```bash
git checkout -b feature/my-feature
# 或
git checkout -b fix/bug-description
```

### 2. 开发和测试

```bash
# 构建漂移 + 导出面 + 基石层准入（所有插件的统一闸）
npm run check

# 渲染层 golden 测试 + 双启动路径一致性测试（改 tooling/build/ 模板后必跑）
npm run test:build

# 内核单测（ABI / loader / 适配器）
npm run test:foundation

# 改了导出面 / ABI / visibility.js / tool-host / suite-kit 后：跨仓契约回归
npm run verify:consumer -- --app-repo ../capyclaw-app-suites

# 稳定交付闸：以上全部 + e2e L1–L5（离线、确定性）
npm run check

# 安装当前本地源码 tarball，检查精确版本和模块导入（不代表 dsh 激活）

# foundation/Host 改动需追加真实 dsh 激活与 L6 浏览器验证
```

基础交付闸与真实宿主认证分开：普通改动跑基础闸，foundation/Host 改动必须追加 `--with-dsh`。
没有 dsh 的机器应明确显示该层未验证；显式请求但找不到 CLI 必须失败，可通过 `DSH_CLI` 指定。
每次完整日志与 JSON 证据保存在 `dist/verification/`，CI 即使失败也上传证据。
L4 会重映射占用端口；自动选端口仍有操作系统分配竞态，不声称任意开发机状态绝对确定。

### 3. 提交代码

**提交规范**：

```
类型(scope): 简短描述

详细描述（可选）

Closes #issue_number
```

**类型**：
- `feat`: 新功能
- `fix`: 修复bug
- `docs`: 文档更新
- `refactor`: 重构
- `test`: 测试相关
- `chore`: 构建/工具相关

**示例**：
```
feat(plugin-kit): 添加打包验证功能

- 添加 manifest 语义校验
- 添加文件完整性检查
- 更新相关测试

Closes #123
```

### 4. 推送和PR

```bash
git push origin feature/my-feature
```

然后在 GitHub 创建 Pull Request。

---

## 代码规范

### JavaScript/Node.js

- 使用 ES modules (`.mjs`)
- 使用 `import`/`export`
- 函数和变量使用驼峰命名
- 常量使用大写下划线

### 文档

- 使用 Markdown 格式
- 一级标题使用 `#`
- 代码块指定语言
- 链接使用相对路径

### 测试

- 测试文件命名：`*.test.mjs`
- 使用 Node.js test runner
- 覆盖关键功能路径

---

## 插件开发

### 创建新插件

```bash
npm run validate-plugin -- <插件目录>
```

框架插件结构见 [插件结构规范](reference/plugin-structure.md)；app 套件开发见 `../capyclaw-app-suites/docs/guides/`

### 插件结构

```
dsh-my-plugin/
├── package.json
├── README.md
├── server.mjs
├── lib/
└── test/
```

### 插件验证

```bash
npm run validate-plugin -- path/to/plugin
```

---

## 提交检查清单

- [ ] 代码遵循项目规范
- [ ] 新插件基于 `@capyclaw/foundation` 接口开发（`npm run check:foundation`）
- [ ] 添加了必要的测试
- [ ] `npm run check` 与 `npm run test:all` 全绿
- [ ] 更新了相关文档
- [ ] 提交信息清晰准确
- [ ] 没有提交构建产物（`out/`）
- [ ] 没有提交用户数据
- [ ] 没有提交 `node_modules/`

---

## 注意事项

### 不要提交

- ❌ `out/` - 构建产物
- ❌ `node_modules/` - 依赖
- ❌ `.dshd/` - 运行时状态
- ❌ 用户数据
- ❌ 临时文件

### 保持依赖方向

```
layers/l4-shell/   → layers/ + 第三方
layers/l2-libraries/ → layers/（只向下）
tooling/           → layers/ + 第三方
scripts/           → layers/ + tooling/
```

**不允许**：
- `layers/` 依赖 `../capyclaw-app-suites/`（跨仓方向只能是套件仓 → 框架仓）
- 工具链之外的代码模仿 `tooling/tools/` 的深层相对路径引用

### 实验代码

实验性代码不进本仓库；请放在仓库之外独立验证，稳定后再作为插件或构建库引入。

---

## 获取帮助

- 查看文档：[docs/](.)
- 发布流程：[PUBLISHING.md](PUBLISHING.md)
- 提出 Issue：[GitHub Issues](#)

---

**感谢你的贡献！** 🎉
