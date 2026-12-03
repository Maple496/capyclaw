# 贡献指南

感谢参与。完整的分层规范、生成物规则与评审流程见 [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md)。
这份根目录文件只写「第一次提交前必须知道的几件事」。

## 环境

- Node.js >= 20（精确版本见 [.nvmrc](.nvmrc)），Windows / macOS / Linux 均可。
- `npm install` 后跑一次 `npm run bootstrap`（会补齐 Playwright chromium 等验证依赖）。
- 需要连接真实 DSH 宿主时，见 [docs/DEVENV.md](docs/DEVENV.md)。

## 提交前自检

```bash
npm run check          # 全部静态闸（含隐私闸 check:privacy）
npm run test:build     # 改了构建脚本 / 渲染层
npm run test:all       # 跨包单测
npm run verify:delivery # 完整交付闸（发 PR 前建议跑）
```

只改文档时至少跑 `npm run check:privacy`。

## 隐私红线（硬性）

本仓库是公开仓库，**任何本机私有信息都不得进入提交**：

- 不写本机绝对路径（`C:\Users\<你>\...`、`/Users/<你>/...`）；用 `os.homedir()`、
  `process.env`、`import.meta.url` 或仓库相对路径。
- 不写真实邮箱、真实内网 IP、真实主机名；示例统一用 `example.com`、`127.0.0.1`、
  `192.0.2.x`（TEST-NET）。
- 不提交截图、会话记录、bench 快照、浏览器 profile、日志；这些应由 `.gitignore` 挡住。
- `npm run check:privacy` 会在 CI 里强制执行。它报错时**改代码**，不要放宽规则；
  确需豁免时在脚本的 `EXEMPT` 表里写「文件 + 规则 + 理由」。

## 提交信息

采用约定式提交，scope 用层或包名：

```text
feat(ppt): 支持按版式批量替换图片
fix(foundation): 修复 ABI 版本比较在预发布版上的误判
test(delegation-channel): 补临时路径交接用例
docs: 更新贡献指南
```

## Pull Request

- 一个 PR 只做一件事；跨层改动拆成多个 PR。
- 生成物（`artifacts/**`）随源码重生后一起提交，不要手改。
- 在 PR 描述里勾选真实改动层与已跑过的验证命令；reviewer 会据此决定看哪些文件。
- 涉及安全问题的修复不要开公开 PR，先按 [SECURITY.md](SECURITY.md) 私下联系。

## 行为准则

参与本项目即表示同意遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
