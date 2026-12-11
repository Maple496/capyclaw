# 开发环境手册（新机器完全重建）

> 目标：换一台电脑，`git clone` + 一条命令恢复全部构建/测试能力。
> CI（`.github/workflows/ci.yml`）在干净的 ubuntu + windows runner 上持续证明这套流程可重建。

## 一分钟版本

```bash
git clone git@github.com:Maple496/capyclaw.git
cd capyclaw
npm run bootstrap        # node 闸 → npm install → playwright chromium → L1 冒烟
```

带全量验证的重建（几分钟）：

```bash
npm run bootstrap -- --full
```

## 环境矩阵

| 依赖 | 要求 | 说明 |
|---|---|---|
| Node | **>= 20**（`.nvmrc` = 25.2.1） | `nvm install && nvm use`；`engines.node` 已锁，低版本 `npm install` 会告警 |
| npm | >= 10（随 Node 20+ 自带） | workspace + lockfile v3 |
| Git | 任意近期版本 | 仓库含 `package-lock.json`，依赖精确还原 |
| Playwright chromium | bootstrap 自动安装 | L6 真浏览器层用；浏览器二进制不进 node_modules，换机必装 |
| 网络 | registry.npmjs.org 可达 | 依赖安装与只读 registry 查询（无需登录）；`--skip-network` 可离线跑大部分层 |
| 平台 | Windows / Linux / macOS | e2e 全链已做跨平台分支（junction↔symlink、taskkill↔SIGTERM） |

不需要：dsh 桌面端、数据库、Docker。插件构建/测试/打包全部自包含。

## 日常命令速查

```bash
npm run assemble:framework  # 拼装框架产物 → artifacts/framework/package
npm run check              # 构建漂移 + exports/patches/foundation + 产物位置与新鲜度 + registry 一致性 + npm 清单
npm run test:all           # 框架全部包的测试（按 package 逐个 npm test）
npm run verify:install     # 沙箱安装形态验证（见下）
npm run release:framework  # 框架包：装配 → pack → 自包含闸 → 真机验证（不发布）
npm run release            # zip + index + 整源包 + 源校验（离线分发链，保留待退役）
npm run clean              # dist 回收计划（dry-run）；clean:apply 执行
```

> npm 上只维护框架包：`npm run release:framework`（装配 → 漂移闸 → pack → 自包含闸 → 真机验证 →
> 发布）。其它 `@capyclaw/*` 包不再同步到 npm，见 [PUBLISHING.md](PUBLISHING.md)。

> 套件的构建、e2e 七层验证、真浏览器验收不在这里：它们在独立仓
> `../capyclaw-app-suites`（用该仓自己的 `npm run build:ppt` / `test:e2e` 等命令）。
> 本仓 `test:all` 只覆盖框架包。

行尾：仓库以 `.gitattributes` 锁定 `eol=lf`（lock 的 sha256 与 build --check 的
字节级比对都依赖确定行尾；Windows 上 `core.autocrlf=true` 的检出会破坏一致性）。

## 沙箱安装形态验证（dsh 用户视角）

模拟「dsh 删除全部插件 → npm 全量重装 → 实测」：

```bash
npm run verify:install                # 全链：安装 + 加载 + canvas 真浏览器 + ppt 冒烟
npm run verify:install -- --keep      # 保留沙箱目录供排查
npm run verify:install -- --skip-browser
```

- registry 里**已发布**的包直接从 npm registry 安装（真实用户路径）
- **未发布**包走 `npm pack` tarball 同批安装（等价发布后形态，发布顺序见 PUBLISHING.md）
- 沙箱目录名**故意含空格**（`dsh plugin sandbox-*`）——Windows 用户路径的经典翻车点，全程无 shell 拼接
- 断言：依赖树 0 UNMET、28 插件 cordis 加载、canvas 22 工具真浏览器链路、ppt 27 工具冒烟

### 发布闸（`release:framework` 内置）

- **同版本漂移闸**：本地 tarball `dist.integrity` 与 registry 不一致 → 拒发并要求 bump（npm 禁止同版本重发）
- **自包含闸**：`check-self-contained --framework` 断言框架 tarball 内联了全部成员与底座依赖
- **真机三阶段**：一次性 sandbox 里装 npm 上的框架 / 框架 + suite / 卸载一套，验证加载与场景

## 平台差异

| 事项 | Windows | Linux/macOS |
|---|---|---|
| 目录链接（L4 伪造安装态） | `mklink /J` junction，无需管理员 | symlink（用户目录内无需特权） |
| 进程树回收 | `taskkill /T /F` | `SIGTERM` |
| Playwright 系统库 | 免 | 缺库时 `sudo npx playwright install-deps chromium` |
| npm 脚本 | 脚本内部统一 `shell: win32` 处理 | 同一套代码，无需改 |

## 发布（本仓只有框架包）

- 前置：发布机 `npm whoami` 已登录 capyclaw 发布账号，或设 `NODE_AUTH_TOKEN`
- 命令：`npm run release:framework`（干跑）→ `npm run release:framework -- --publish --confirm`（真发）
- 同版本号内容变化必须 bump（npm 禁止同版本重发），用 `scripts/release/bump.mjs
  @capyclaw/framework patch --write`（默认 dry-run），详见 PUBLISHING.md

## dsh 桌面端联调（可选）

构建产物是否合入 dsh 运行时由 `~/.dsh` 的 profile 决定，与本仓库解耦：

```bash
# 在目标 profile 安装（发布后）
dsh plugin --profile <name> add @capyclaw/canvas-suite
# 或本地联调：编辑 ~/.dsh/profiles/<name>/package.json 用 link: 指向本仓包目录
```

端口不约定：三个工作台都是宿主进程内插件（挂路由、不监听端口），其余独立服务
（如 skills）一律在清单里写 `"auto"`，由 broker 现分配并从
`~/.dsh/services.json`（discovery）读回真实端口。源码与文档里都不该再出现固定端口号。

### 发布前真实 dsh 复验（建议每次迁移/发布都跑）

本地 harness 用 fake ctx，测不出 Cordis Proxy、patch YAML、插件面板这些问题。
用应用自带 CLI 建隔离 profile 复验（不要改 desktop / web）：

```bash
# 1. 未发布包先 pack（等价发布后形态）
npm pack --pack-destination /tmp/tb ../capyclaw-app-suites/layers/l3-suites/browser/artifacts/plugin/capyclaw-browser-skill-api

# 2. 建隔离 profile
cp -r ~/.dsh/profiles/web ~/.dsh/profiles/realtest
# package.json：dsh.profile.bundles 加 foundation + 目标插件；dependencies 指向 tarball
dsh plugin --profile realtest add <tarball>

# 3. 先验配置组合，再启动
dsh --profile realtest --dump-config     # 必须无 "skipping profile bundle"
dsh --profile realtest --port 0 --no-open
```

验收点：`[foundation] ready`、无 `did not activate`、插件面板显示"运行中"、
模型能列出并加载技能。完整记录见
[reports/real-dsh-verification.md](reports/real-dsh-verification.md)。

## 故障排除

| 症状 | 处置 |
|---|---|
| L6 全挂：浏览器未安装 | `npx playwright install chromium`（bootstrap 第 3 步） |
| L4 跳过：broker 起不来 | 端口已改成清单里写 `"auto"` 由 broker 现分配，不再有固定端口冲突；若仍失败，看 discovery 文件 `~/.dsh/services.json` 与 broker 日志 |
| Windows 上 symlink 报权限 | 不应出现（用的是 junction）；若出现说明跑在非 NTFS 盘 |
| `npm install` 后 e2e 找不到 workspace 包 | 确认在仓库根执行（workspace 根 hoist） |
| L5 / 网络层失败 | 网络不通 registry.npmjs.org 时加 `--skip-network` |
