# archive/legacy-projects/capyclaw-plugin-drop — 拖拽安装源码工程

这是 `@capyclaw/plugin-drop` 的**源码工程**。手写代码只放 `src/`，构建脚本只放 `build/`，
测试放 `test/`；生成的可安装包落 `layers/l4-shell/capyclaw-plugin-drop/`，zip 由发布器落 `artifacts/publish/`。

```text
archive/legacy-projects/capyclaw-plugin-drop/
├── src/
│   ├── index.js              宿主半：两条回环路由（health / prepare）
│   ├── archive.js            纯函数解包层：zip/tar/tgz、路径安全、插件根识别、落地
│   ├── client.js             浏览器半：插件页的拖放区
│   ├── package.json          插件清单（category: tool，带 web 客户端半）
│   ├── cordis.patch.yml      bundle patch
│   ├── locale/{zh,en}.json   插件管理/详情页文案
│   ├── icon.svg              图标
│   ├── README.md             随包分发的使用说明
│   └── LICENSE
├── build/build.mjs           复制 + 自检 + 写成品 / --check 防漂移
├── test/fixtures.mjs         内存里拼 zip/tar/tgz 的夹具
├── test/archive.test.mjs     解包、路径安全、插件根识别、落地目录
├── test/plugin.test.mjs      路由注册、方法/来源闸门、上传档案的失败形状
└── README.md
```

## 命令

```bash
cd archive/legacy-projects/capyclaw-plugin-drop

npm run build     # 生成 layers/l4-shell/capyclaw-plugin-drop（纯生成，勿手改）
npm run check     # 成品是否与源码同步 + 单测
npm run test      # 只跑单测
```

打包成可分发 zip（统一走发布器，不要手写 zip）：

```bash
node tooling/tools/capyclaw-plugin-release/bin/cli.mjs release capyclaw-plugin-drop
# 产物：artifacts/publish/capyclaw-plugin-drop-0.1.0.zip（B 独立类）
```

## 为什么需要一个宿主半

浏览器拿到的 `File` 递不进宿主：页面只能 `fetch` 一个字节流过去。所以本包只做三件事：

1. `POST /dsh-plugin-drop/prepare` 收下压缩包字节，在本地解到一个持久目录；
2. 把那个**绝对目录路径**当作 `spec` 返回给页面；
3. 页面把 `spec` 交给 DSH 自带的插件安装器 `install({ spec })`。

确认弹窗、进度、取消、pnpm 诊断全部留在自带插件页，本包不重实现安装流程。

## 设计要点

1. **`archive.js` 不碰 fs 之外的宿主能力**。没有 `child_process`，没有网络；
   `build/build.mjs` 会检查它没有引入这些东西 —— 一个接受任意压缩包的模块不该有执行能力。
2. **路径安全是硬边界**。绝对路径（含 UNC）、盘符、含 `..`、含 NUL 的条目一律丢弃；
   落地前再用 `isInside` 复核一次。写不出去的内容宁可不写，也不能写到 `storeRoot` 之外。
3. **解开的是「包」，不是「压缩包里的第一个目录」**。`inspectArchive` 取最浅一层带
   `package.json` 的目录，同层优先选声明了 `dsh.bundle` 的那个 —— 用户常常把整个
   「下载文件夹」压进来，外层还有个包装目录。
4. **失败也是 200**。`{ ok: false, error, message }` 让前端只有一条渲染路径；
   只有方法错（405）和来源不可信（403）才是非 200。
5. **来源闸门**。只接受无 `Origin`、loopback 拼法，或等于 `webServer.getOrigin()` 的调用 ——
   避免任意网页借用户浏览器往本地写文件。
6. **上限先于解析**。32 MB 请求体、4096 个条目，超了在解包前就拒。
7. **测试不往仓库塞二进制**。`test/fixtures.mjs` 在内存里拼 zip/tar 头（含 deflate 与
   `ustar` 校验和），所以每个拒绝分支都能造出反例，包括「method 12 不支持」这种冷门形状。
   测试显式用 `node test/*.test.mjs`，不走 `node --test` 的进程池。
