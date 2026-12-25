## 这个 PR 做了什么

<!-- 一句话说明改动目的。本仓只维护框架（@capyclaw/framework），app 套件不在本仓。 -->

## 改动落在哪一层

> 本仓是框架工程，运行时源码按层组织、产物 gitignored。请勾选真实改动的位置——reviewer 会据此决定看哪些文件。

- [ ] `layers/l0-foundation/**` — 基石层（foundation / plugin-kit / framework bundle）
- [ ] `layers/l1-drivers/**` — 宿主驱动（每个包提供一个 ctx 服务）
- [ ] `layers/l2-libraries/**` — 被组合的库（suite-kit / portal / window-kit）
- [ ] `layers/l4-shell/**` — 框架内置插件与呈现外壳
- [ ] `tooling/build/**` `tooling/tools/**` — 框架构建与校验工具链
- [ ] `scripts/**` — 框架自检、发布、探针
- [ ] `meta/**` `docs/**` — 清单与文档
- [ ] `.github/**` `*.md` — 治理模板与说明

## 生成物

- [ ] 已运行 `npm run assemble:framework`；`artifacts/framework/package`（gitignored 的拼装产物）与源码一致
- [ ] `npm run check` 通过（含 `check:decoupling` 仓界闸与 `check:assemble:framework` 漂移检查）

> 本仓不提交任何构建产物；`artifacts/` 一律 gitignored。不要在本仓新增 app 套件源码、`capyclaw.app.json`
> 或 `layers/l3-suites` —— `check:decoupling` 会直接判红。

## 验证

- [ ] `npm run test:all`（框架全部包的测试）
- [ ] 改了导出面 / ABI / `visibility.js` / tool-host / suite-kit 等消费者依赖的入口：
      `npm run verify:consumer -- --app-repo ../capyclaw-app-suites`
- [ ] `npm run check:privacy`（未引入本机路径 / 真实邮箱 / 凭据；CI 会再跑一次）
- [ ] `npm run check:repro`（改了构建链或依赖时：两次干净拼装指纹一致）
