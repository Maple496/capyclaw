# capyclaw-publisher 源码工程

`B/official/capyclaw-publisher` 是**纯生成物**，不要手改。改代码改这里，然后：

```powershell
cd B/projects/capyclaw-publisher
npm run build      # src/ → B/official/capyclaw-publisher/
npm run check      # 成品与源码一致 + 全量测试
npm run test       # 只跑测试（95 个用例，跑的是生成后的成品）
```

出分发 zip（统一由通用打包器做，别手工压）：

```powershell
cd <LOCAL_PATH>
npm run release-plugin -- capyclaw-publisher
# → B/dist/capyclaw-publisher-<version>.zip（B 类，自带 node_modules）
```

## 目录

```
projects/capyclaw-publisher/
├── src/                  手写源码（构建输入）
│   ├── package.json      分发包清单（dsh.bundle.patch / dsh.client / files 白名单）
│   ├── plugin.mjs        宿主半：raw@1 入口，注册 publisher_* 工具 + /publisher-drop 路由
│   ├── server/           发布引擎：impl（闸门与批量发布）、drop（版本规划与 npm 调用）、
│   │                     archive（zip/tgz/tar 解包）、routes（4 条 HTTP 路由）、tools（工具面）、relay
│   ├── client/client.js  浏览器半：插件页「拖拽发布」tab
│   ├── locale/{zh,en}.json  插件管理器里的标题与简介
│   ├── icon.svg          插件图标
│   └── cordis.patch.yml  bundle patch：foundation + tool-host + publisher 三行
├── build/build.mjs       src → official，含构建期校验与 --check 防漂移
└── test/                 95 个用例（单元 / 路由 / 客户端 / 入口 / 模糊）
```

## 构建期会拦下什么

- 清单退化：`name`/`version`/`type`/`main`/`exports`/`dsh.*`/`engines.dsh`/`publishConfig.access` 缺一项就失败；
- `files` 白名单覆盖不到成品必需文件；
- `cordis.patch.yml` 不是恰好 foundation + tool-host + publisher 三行；
- 宿主半少了 `rawPlugin` / `webServer` / `registerWithDsh` 等关键实现；
- 浏览器半少了 `__ModuleLoader__`、包 id、`/publisher-drop` 等关键实现；
- 文案：`locale/zh.json` 的 `meta.title` 必须等于 `package.json` 的 `meta.title`；
- 图标不是 SVG、没有 `viewBox`、超过 256 KiB；
- 任一 JS 文件语法错误（逐个 `node --check`）；
- 任一文件出现 U+FFFD（说明某次编辑把中文写坏了）。

## 为什么不用 foundation 的 http-router

拖拽上传要打在**与 GUI 同源**的 `/publisher-drop/*` 上。foundation 的 `http-router@1` /
`own-server@1` 只能另起 loopback origin（浏览器侧要跨域 + CORS + 端口发现），
`client-panel@1` 的 index 注入又需要二次刷新，所以入口走 `raw@1` 拿 `ctx.webServer`，
工具面在 apply 内经 `toolHost.registerWithDsh` 注册（与 `tool-provider` 适配器同一条路径）。
`raw@1` 与 `tool-provider@1` 不能混用，豁免登记在 `meta/foundation.allowlist.json` 的 `raw` 段。
