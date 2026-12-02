# @capyclaw/ddr0-account

把 DSH 桌面端「设置 → 账号与余额」接到 [ddr0.com](https://ddr0.com) 的插件。
**不修改任何系统文件**：装上是接管，卸载即恢复内置 DeepSeek 账号。

## 它做了什么

DSH 的账号面板只认一个 Host 服务键 `deepseekAccount`，内置
`@deepseek-ai/dsh-deepseek-account-platform` 是它的提供者。本插件：

1. 在自己的 `cordis.patch.yml` 里把内置那一行 `disabled: true`；
2. 在同一文件里插入自己；
3. `apply()` 里用 `ctx.provide('deepseekAccount', …)` 提供同名服务。

面板、设置页、RPC 都是原生的，一行没改，只是数据换成了 ddr0 的。

| 面板元素 | 数据来源 |
|---|---|
| 登录 | 插件自带的本地登录页 → `POST https://ddr0.com/api/auth/login`（含 ALTCHA PoW） |
| 昵称 / 邮箱 / 头像 | `GET /api/auth/me` |
| 充值余额 | 同一个 `me` 的 `points / 100`（ddr0 的 points 单位是分） |
| 查询用量 | `https://ddr0.com/usage`（新标签打开） |
| 充值 | `https://ddr0.com/top_up`（新标签打开） |
| 更多账号信息 | `https://ddr0.com/` |
| 退出登录 | `POST /api/auth/logout` + 删除本地会话 |

## 登录流程

设置里未登录时没有「账号与余额」这一节（内置 UI 的规则），入口在
**左下角「账号菜单」→ 登录**：

1. 插件把登录页挂在 DSH 自带 Web 服务的 `/ddr0-account` 前缀下（不新起端口），并把它给 UI；
2. 页面收账号密码 → 自动求 ALTCHA PoW → 调 ddr0 登录；
3. 拿到的 `session_token` 存在
   `~/.dsh/profiles/<profile>/plugin-data/ddr0-account/state.json`（0600），
   **密码不落盘**；
4. 面板立刻变成已登录态。

会话失效时（ddr0 的 `/api/auth/me` 对无效会话返回 200 的游客载荷，`id: null`），
插件会清掉本地会话并发 `deepseek-account/session-expired`，界面提示重新登录。

## 安装 / 卸载

安装（在 DSH 里）：

```js
plugin_manager({ action: 'install_bundle', target: '<本目录绝对路径>' })
```

卸载：

```js
plugin_manager({ action: 'remove_bundle', target: '@capyclaw/ddr0-account' })
```

卸载后内置 DeepSeek 账号自动恢复（disable 是插件包带进来的，跟着走）。

## 配置

`cordis.patch.yml` 里一行：

```yaml
- id: ddr0-account
  name: '@capyclaw/ddr0-account'
  config:
    origin: 'https://ddr0.com'       # ddr0 站点来源
```

登录页没有端口可配：它挂在 DSH 自带 Web 服务的 `/ddr0-account` 前缀下，
地址由宿主现算，是宿主 origin 下的同源相对路径 `/ddr0-account/login`，不含端口。

调试时可用环境变量临时覆盖 `DDR0_ACCOUNT_ORIGIN`（用于对着本地 mock 跑端到端）。

## 自测

成品目录自带一份最小回归（无需联网/真实 ddr0）：

```bash
node --test test/plugin.test.mjs   # 10 项：watch 随 dispose 终止、in-flight fetch 随 dispose abort、
                                   # 卸载后登录 410 不落盘、登录失败消息、UTF-8 跨块用户名、
                                   # signOut 清文件、坏会话清状态+事件、dispose 幂等、startSignIn 幂等
```

更完整的契约测试与构建在源码工程 `B/projects/capyclaw-ddr0-account/` 里：

```bash
cd B/projects/capyclaw-ddr0-account
npm test        # 本机 mock 起的服务契约 + 登录页 + 坏会话路径，不联网
npm run build   # 生成 B/official/capyclaw-ddr0-account
```

## 边界

- 这是 **P1**：身份 + 钱包 + 充值/用量入口；模型调用仍走 API Key，**不扣 ddr0 余额**。
- 账号模式的模型路由不可用：`resolveToken()` 恒返回 `undefined`，不把 ddr0 会话
  发给任何模型端点。
- 不占端口：登录页是宿主 Web 服务上的一个前缀，端口冲突这种事不存在。
  宿主没提供 `ctx.webServer` 时插件直接报错，不退回自己监听。
