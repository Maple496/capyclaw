# 邮件工作台套件（mail）

用本机 [Himalaya](https://github.com/pimalaya/himalaya) 做引擎，给 dsh 加一个邮件工作台：
三栏页面（`/capyclaw/mail`）+ `mail_*` 工具 + `mail` 技能。数据只认 Himalaya 的 JSON 输出，
套件不落库、不复制邮件、不保存凭据。

## 形态

- 新套件轨道（源码即产物）：`workbench/`（workbench@1 宿主插件 + suite-kit 脚手架）、`skill/`（skill provider）、`dsh-suite.json`。
- 工具（12 个，`mail_read` 带附件清单、`mail_status` 带邮箱清单，不重复开口）：
  `mail_status`、`mail_list`、`mail_search`、`mail_read`、`mail_save_attachment`、
  `mail_compose`、`mail_send_draft`、`mail_reply`、`mail_forward`、`mail_flag`、`mail_move`、`mail_delete`。
- 路由卡：domain `mail`，由 `lib/tools.mjs` 的 `ROUTING` 声明，`createRegistry(..., { domain:'mail', routing: ROUTING })` 接线。
- 发送默认=false（只存草稿）；描述符里发送类 `risk:high` + `confirm:true`。
- 表面生命周期：声明 `mail.surfaceLifecycle@1.0.0`（`surfaceLifecycle` 四钩子 + `headlessObservation`），
  实现是 `workbench/ui/visibility.js`（订阅 `capyclaw:workbench:visibility`）+ `ui/app.js` 的
  `suspendRender`/`resumeRender`/`rehydrate`：表面不可见时取消在途请求、释放正文 iframe，
  回前台重拉状态与列表并重开当前邮件。工具面与 Himalaya 进程不受 UI 可见性影响
  （AI 无头观察/读写照常，这是 `headlessObservation: true` 的事实依据）。
  合规由 `node tooling/build/check-visibility-conformance.mjs` 守护。

## 依赖

- Node >= 20；与 rsp 相同：`@capyclaw/tool-host`、`@capyclaw/service-host`、`@capyclaw/suite-kit`。
- 可选：`@capyclaw/file-center`（服务名 `fileCenter`）。启用时 `mail_save_attachment` 会把附件
  登记进文件中心并回 `@file/<id>`，可直接被 `mail_compose` / `ppt_image` / `browser_upload` /
  `office_*` 引用，跨会话有效；未启用时降级为只落盘 + 回本机路径（按 file-center 的约定，
  消费者缺席不得自造目录标准）。`/api/config` 的 `fileCenter` 字段汇报当前状态。
- 用户机器上需有 Himalaya 可执行文件与配置：
  - 二进制：`HIMALAYA_BIN`，或 PATH，或 `%LOCALAPPDATA%\himalaya\bin\himalaya.exe`；
  - 配置：`HIMALAYA_CONFIG`，或 `~/.config/himalaya/config.toml` / `%APPDATA%\himalaya\config.toml`。
  - 缺任一者时工具返回可行动错误（`binary_missing` / `no_config`），不静默。

## 开发/验证

```bash
npm --prefix layers/l3-suites/mail/workbench test
npm run assemble:mail
npm run check:assemble:mail
```

Windows 注意：Himalaya 的 `-c` 会把绝对路径按 `:` 拆成多段，适配层固定用
「cwd=配置目录 + `-c config.toml`」规避；`envelope search` 的查询是 variadic positional，
必须放在所有选项之后。
