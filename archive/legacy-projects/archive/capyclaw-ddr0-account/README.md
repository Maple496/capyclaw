# B/projects/capyclaw-ddr0-account — ddr0 账号接管源码工程

这是 `@capyclaw/ddr0-account` 的**源码工程**。手写代码只放 `src/`，构建脚本只放 `build/`，
测试放 `test/`；生成的可安装包落 `B/official/capyclaw-ddr0-account/`，zip 由发布器落 `B/dist/`。

```text
B/projects/capyclaw-ddr0-account/
├── src/
│   ├── index.js              宿主半：deepseekAccount 服务替身 + 回环登录页 + ddr0 API 客户端
│   ├── package.json          插件清单（category: service）
│   ├── cordis.patch.yml      关掉内置账号行，插入本插件
│   ├── locale/{zh,en}.json   插件管理/详情页文案
│   ├── icon.svg              ddr0 图标
│   ├── README.md             随包分发的使用说明
│   └── LICENSE
├── build/build.mjs           复制 + 自检 + 写成品 / --check 防漂移
├── test/mock-ddr0.mjs        本地假 ddr0 服务（挑战、登录、me、登出）
├── test/account.test.mjs     服务契约 + 登录全链路 + 会话失效
└── README.md
```

## 命令

```bash
cd B/projects/capyclaw-ddr0-account

npm run build     # 生成 B/official/capyclaw-ddr0-account（纯生成，勿手改）
npm run check     # 成品是否与源码同步 + 单测
npm run test      # 只跑单测
```

打包成可分发 zip（统一走发布器，不要手写 zip）：

```bash
node C/tools/capyclaw-plugin-release/bin/cli.mjs release capyclaw-ddr0-account
# 产物：B/dist/capyclaw-ddr0-account-0.1.0.zip（B 独立类）
```

## 为什么这个包要「关掉」内置插件

DSH 的账户面板由内置的 `deepseek-account` 插件提供。这个包要做的是把面板换成 ddr0 的登录态，
所以 `cordis.patch.yml` 的第一项是：

```yaml
- id: deepseek-account
  disabled: true
```

然后才是插自己。`ctx.provide('deepseekAccount', …)` 的同名服务因此不会撞车 —— 内置那份没被加载。
这条「禁用一个内置行」的写法在 B 里是独一份，`scripts/checks/check-cordis-patches.mjs`
（以及本工程的 `build/build.mjs`）都为此单独放行了 `{ id, disabled: true }` 这种行形状。

## 设计要点

1. **服务面照抄平台契约**。`getState / getProfile / getBalance / startSignIn / cancelSignIn /
   signOut / watch / resolveToken / rejectToken / getPlatformSession / getDeviceIdentity`
   一个不多一个不少 —— 上层界面只认这些方法，换实现不换形状。
2. **登录走回环页，不碰浏览器里的密码**。`apply` 把一张表单页挂到 DSH 自带网页端口的
   `/ddr0-account` 前缀下（不自己开端口），`startSignIn` 返回该页的绝对 URL；用户在自己
   机器上填账号密码，凭据直接进宿主。
   页面上没有脚本、没有第三方资源，`Content-Security-Policy` 锁死。
3. **令牌落盘 0600**。`<profile>/plugin-data/ddr0-account/state.json`，只存令牌与联系人摘要，
   **永不存密码**；测试里专门断言了这一点。
4. **余额换算只有一处**。ddr0 的 `points` 以「分」为单位，展示值统一为
   `(points / 100).toFixed(2)`，currency `CNY`。
5. **失效要广播**。`/api/auth/me` 返回 `401/403`，或 200 但 `id` 为空（游客态）时，
   清状态 + `ctx.emit('deepseek-account/session-expired')`，否则界面会一直显示过期余额。
6. **联系人三级回退**。邮箱 → 手机号（`138****1234` 脱敏）→ 用户名，全空才回 `null`。
7. **构建期自检**。清单字段、patch 形状、locale 与清单标题一致、`node --check` 解析产物，
   免得把坏包交给发布器。
8. **测试不打真网**。`test/mock-ddr0.mjs` 在 `127.0.0.1:0` 起假服务，连 ALTCHA 的
   `challenge = sha256(salt + number)` 校验也实现了，所以 PoW 求解这一步是真跑通的，
   不是被 mock 掉的。测试显式用 `node test/account.test.mjs`，不走 `node --test` 的进程池。
