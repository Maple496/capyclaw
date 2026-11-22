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
npm run build            # 构建全部项目产物（ppt + canvas + browser → A/projects/<id>/artifacts/plugin/）
npm run check            # 构建漂移 + exports/patches/foundation + 产物位置与新鲜度 + publisher 等价性 + npm 清单
npm run validate-all     # 全部插件结构校验
npm run test:e2e         # 七层验证（静态/单元/服务/broker/发布/真浏览器/宿主接线）
npm run verify:install   # 沙箱安装形态验证（见下）
npm run release          # zip + index + 整源包 + 源校验 + registry/npm 清单（不发布）
npm run clean            # dist 回收计划（dry-run）；clean:apply 执行
```

> npm 发布不在本仓：由 dsh 内的 `@capyclaw/publisher` 插件执行（`publisher_preview`
> / `publisher_execute`），见 [PUBLISHING.md](PUBLISHING.md)。

> 单元层取舍：L2 只跑 canvas 的 `node --test`（55 项）；ppt/browser 的
> `src/mcp`、`src/core` 无独立单测层，由 L3 服务冒烟（真实拉起 relay、走
> /mcp 全链）覆盖——这是有意取舍，新增纯逻辑模块时优先补进 canvas 式单测。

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

### 发布闸（dsh 内 @capyclaw/publisher 插件，preview 即生效）

- **同版本漂移闸**：本地 `npm pack` sha1 与 registry `dist.shasum` 不一致 → 拒发并要求 bump（npm 禁止同版本重发）
- **发布顺序闸**：待发包的 `@capyclaw/*` 依赖闭包必须「registry 已可解析」或「同批发布」，否则拒发——拦截「发了 suite 但 document-workbench 还没发」导致用户安装 404/ETARGET 的顺序手滑

## 平台差异

| 事项 | Windows | Linux/macOS |
|---|---|---|
| 目录链接（L4 伪造安装态） | `mklink /J` junction，无需管理员 | symlink（用户目录内无需特权） |
| 进程树回收 | `taskkill /T /F` | `SIGTERM` |
| Playwright 系统库 | 免 | 缺库时 `sudo npx playwright install-deps chromium` |
| npm 脚本 | 脚本内部统一 `shell: win32` 处理 | 同一套代码，无需改 |

## 发布（在 dsh 内执行，本仓无发布脚本）

- 前置：dsh 宿主机 `npm whoami` 已登录 capyclaw 发布账号，或设 `NODE_AUTH_TOKEN`
- 工具：`publisher_whoami` → `publisher_preview({ root })` → `publisher_execute({ root, confirm: true })`
  （`root` = 本仓 checkout 路径，或设 `DSH_PUBLISHER_ROOT`）
- 顺序纪律由插件的顺序闸自动把守（支撑库先于插件）；同版本号内容变化必须 bump
  （npm 禁止同版本重发），用 `scripts/release/bump.mjs`（默认 dry-run，`--write` 落盘；
  `--sync-refs` 收口 suite 引用），详见 PUBLISHING.md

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
npm pack --pack-destination /tmp/tb A/projects/browser/artifacts/plugin/capyclaw-browser-skill-api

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
