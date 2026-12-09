# 演示工作台（demo）

由 `node tooling/build/app-scaffold.mjs` 生成的 direct app 骨架：一个 app = 一个可安装套件，底座（tool-host / service-host / foundation / suite-kit / plugin-kit）按名引用、随拼装展开，本目录不拷贝、不复述底座。

## 结构

```text
capyclaw.app.json        app 声明（id = 目录名；surface = 唯一的 runtime 成员）
dsh-suite.json           套件清单：成员、能力供需、挂载路径、surfaceLifecycle 声明
cordis.patch.yml         由清单 compose 出的成员编排（改清单后 npm run suite:compose）
workbench/               表面（@capyclaw/demo-workbench，内核标准接口 workbench@1）
  plugin.mjs               声明：要 os.workbench 端口、装配 setup
  lib/host.mjs             setup：交给 suite-kit 的宿主胶水，只保留本 app 的差异
  lib/workbench.mjs        可单测的运行时：工具面 + HTTP 面 + MCP 入口 + 静态 UI
  lib/tools.mjs            工具与能力定义（工具名统一前缀 demo_）
  lib/routing.mjs          能力路由卡（模型据此判断「什么话进这个领域」）
  ui/                      无构建的静态页；embed.js / visibility.js 用内核呈现面提供的，不自带
  test/                    不起宿主的契约测试
skill/                   技能包（@capyclaw/demo-skill-demo-guide），正文在 skills/demo-guide/SKILL.md
```

## 示例能力

- 工具 `demo_text_stats`：输入 `{ "text": "……" }`，返回字符 / 不含空白字符 / 词段 / 行 / 非空行；纯本地计算，最长 100000 字符。
- 工具 `demo_ping`：工作台状态快照（`suite / mountPath / version / uptimeSeconds`）。
- HTTP `POST /api/stats`：与工具共用 `lib/tools.mjs` 的 `textStats`，UI 的「统计」按钮走它。
- 路由卡与技能正文已按这个能力写好：`lib/routing.mjs`、`skills/demo-guide/SKILL.md`。

## 继续扩展

1. 加工具：在 `lib/tools.mjs` 里 `defineTool` 并挂到能力下，同步路由卡 `entryTools`，再在本目录测试里补断言。
2. 加 HTTP 端点：在 `lib/workbench.mjs` 里 `app.post/get` + `guard`；自己产生的错误码在 `httpStatusFor` 第二参一次映射完。
3. 登记测试：把 `npm --prefix layers/l3-suites/demo/workbench test` 加进根 `package.json` 的 `test:all`（`check:test-manifest` 会核对）。
4. 自检与拼装：`npm run check:apps` → `npm run assemble -- --app demo` → `node tooling/build/assemble-app.mjs --check --app demo`。
5. 界面只在渲染面响应可见性（`ui/app.js` 的四个钩子），工具与数据面保持在线——这是 `demo.surfaceLifecycle` 的承诺。

## 常用命令

```bash
npm test                         # = npm --prefix workbench test（不起宿主的契约测试）
npm run suite:validate           # 清单合不合 schema
npm run suite:compose            # 由清单重新生成 cordis.patch.yml
```

规范全文：docs/APP-STANDARD.md；路由卡：docs/reference/capability-routing.md；表面可见性：docs/SURFACE-LIFECYCLE-STANDARD.md。
