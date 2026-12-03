## 这个 PR 做了什么

<!-- 一句话说明改动目的 -->

## 改动落在哪一层

> 本仓是插件工程，产物零手写。请勾选真实改动的位置——**reviewer 会据此决定看哪些文件**。

- [ ] `layers/l3-suites/<id>/src/**` — 业务实现（唯一手写处）
- [ ] `layers/l3-suites/<id>/build/build-plugin.mjs` — 本项目构建声明（端口 / 包外壳 / 套件 / skill 表）
- [ ] `tooling/build/**` — 三项目共用流水线（改这里影响全部 bridge）
- [ ] `layers/**` — 运行时基建（foundation / plugin-kit / 公共插件）
- [ ] `layers/l4-shell/**` — 官方插件本体
- [ ] `tooling/tools/**` `scripts/**` — 工具链与运维入口
- [ ] `docs/**` `*.md` — 文档

## 生成物

- [ ] 我已运行 `npm run build`，`layers/l3-suites/*/artifacts/**` 已随源码同步重生
- [ ] `npm run check` 通过（产物零漂移 / 无未登记文件）

> `artifacts/**` 是 B 段生成物（`.gitattributes` 标记 `linguist-generated`）。
> 它出现在本 PR 里是**预期**的——那是构建结果，不是手写内容。请优先审 `src/` 与 `tooling/build/`。

## 验证

- [ ] `npm run test:build`（渲染层 golden + 双入口一致）
- [ ] `npm run test:foundation`（改了 foundation / ABI 时）
- [ ] `npm run verify:delivery`（完整交付闸）
- [ ] `npm run verify:standalone`（改了打包 / suite 拼装时）
- [ ] `npm run check:privacy`（未引入本机路径 / 真实邮箱 / 凭据；CI 会再跑一次）

> 涉及 foundation 或 Host 契约的改动，须追加 `--with-install --with-browser --with-dsh`；
> 本机无 dsh 时该层显示为「未验证」，不得表述为已通过。
