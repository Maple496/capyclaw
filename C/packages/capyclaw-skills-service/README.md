# capyclaw-skills-service

可选的 standalone 技能 HTTP 聚合服务：把技能内容（SKILL.md）搬出 dsh 进程，
聚合后经独立端口对外提供：

```
GET /healthz        { ok, service:"dsh-skills", pid, port, providers, skills }
GET /skills         全量技能清单（聚合各 provider）
GET /skills/:name   单技能正文（原 provider.get 形状）
```

## 定位与标准路径（P1-10 决策记录）

- **技能的标准路径 = `skillProvider@1` 进程内注册 → DSH 原生 SkillRegistry
  （`ctx.skills`）**。全部技能包（ppt/browser/canvas/rsp/conductor）默认走
  这条路：插件 `plugin.mjs` 经 foundation 的 skill-provider 适配器调用
  `ctx.skills.registerProvider`，不经过本服务。
- 本服务是**可选 standalone 模式，默认不启用**：全仓没有任何 `skills.url`
  配置，HTTP 聚合路从未激活。仅当显式给 `@capyclaw/service-broker` 配置
  `skills.url` 时才启用（broker 拉起本服务 + 提供瘦客户端）。
- **撞名解决**：broker 瘦客户端的服务名是 **`skillsHttp`**（`ctx.skillsHttp`），
  不是 `skills`。`'skills'` 归 DSH 原生 SkillRegistry；若瘦客户端
  `provide('skills')` 会遮蔽原生注册表，且瘦客户端只有 list/get、没有
  `registerProvider`，全部 `skillProvider@1` 插件会 E_CAP_MISSING 挂载失败。
  改名后两条路可共存，api 契约 major 保持 1 兼容。
- **为什么保留包而不是删除**：HTTP 聚合是服务解耦的合法形态（技能内容可独立
  于 dsh 进程演进/多实例共享），删除会丢掉这条可选路；故选择「保留 + 通用化
  + 明确定位 + 默认不启用」。

## 技能数据源

按**套件清单的 `provides.skills` 声明**发现技能包目录（不再按
`capyclaw-ppt-skill-*` 等目录名前缀猜测——旧硬编码已去除）：

- 清单方言与 `@capyclaw/suite-kit` 一致：`dsh-suite.json` / `suite.json`
  （`packages` 为「包名 → entry」对象）与 `suite-compose.json`
  （组合结果快照，`packages` 为 `[{name, entry, dir, …}]` 数组）。
- 只认 `entry.provides.skills` 为非空数组的条目；目录按 `entry.path` 相对
  清单目录解析（无 path 的 npm 解析风格声明则上溯找 `node_modules/<包名>`）。
- 每个技能包目录读 **`plugin.mjs`**（foundation ABI），宿主只提供 `ctx.skills`
  收集 provider——与 dsh 里的装配路径完全一致。

清单搜索覆盖四种布局：

- dev 树：`A/projects/<项目>/`（项目根清单）与
  `A/projects/<项目>/artifacts/plugin/`（成品套件包，如 capyclaw-ppt-suite）
- npm 扁平安装：`node_modules/@capyclaw/<套件包>`
- pnpm 提升可见：`<profile>/node_modules/@capyclaw/<套件包>`
- pnpm 严格布局：`.pnpm/@capyclaw+<name>@<ver>` 虚拟目录的真实树

可用 `--providers <dir>[[;|,]dir…]` 显式指定技能包目录，跳过清单发现。

## 由谁拉起

仅启用 standalone 模式时：`@capyclaw/service-broker` 按清单以独立进程拉起
（端口 `"auto"` 由 broker 现分配），dsh 侧经 broker 的 **`ctx.skillsHttp`**
瘦客户端（list/get 形状）访问本服务。默认配置下 broker 不拉起本服务。

## 独立运行

```bash
node server.mjs [--port 0] [--providers dir1,dir2]   # 0 = OS 随机分配
```