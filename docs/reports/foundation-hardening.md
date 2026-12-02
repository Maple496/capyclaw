# Foundation 稳定性加固与交付审计

日期：2026-11-06。本轮只修改本地源码、构建与测试，不发布 npm、不提交 Git，
不修改用户现有 desktop/web/realtest profile。实际验证采用新的隔离 DSH_HOME 和当前源码 tarball。
包清单仍为 0.1.4，不代表 npm 上同版本具备本轮修复；后续正式发布必须 bump。

## 目标与证据清单

| 目标 | 实现/测试 | 实际证据 |
|---|---|---|
| 启动失败不可假报可用 | abi/loader.mjs：状态、result、waitUntilReady、启动回滚 | loader-lifecycle / loader-reentry 测试 |
| 卸载等待异步退出 | loader、kernel、host、runtime-driver、lifecycle-hook | 延迟启动/停止、逆序清理、停止拒绝、重入回归 |
| 资源归属不串扰 | 同版本多提供者按实例登记，冲突拒绝，os.* 保留 | 提供者独立卸载、回滚释放版本预约、incompatible 报告 |
| 网络就绪可验证 | net.ready、关闭等待监听、关闭终态 | network-lifecycle 的延迟/拒绝/关闭测试 |
| UI 路径真实可访问 | shared mount 剥前缀一次，editor child basePath 为空 | 真实 loopback API、HTML、嵌套静态文件与 404 |
| Host 不是只有命名约定 | assertHostContract 校验 Host v1、完整能力方法 | host-contract 与共享 host-behavior 测试 |
| 工具实际执行而非只登记 | memory 与 dsh 服务组合调用同一契约 | 原生工具 lookup/execute 确定性结果 |
| 安装验证不偷换已发布旧代码 | 全部当前源码 pack，一次安装，精确版本集合 | 40 个 tarball、35/35 registry 包导入检查 |
| import 不冒充宿主激活 | 安装层准确命名；新增 --with-dsh | 真实 bundled dsh 启动、服务注册与调用 |
| 交付失败可追溯 | 每阶段 stdout/stderr + summary.json，CI 总是上传 | dist/verification 中每次独立证据目录 |

## 修复的具体问题

- 启动未完成时卸载可使进程在 stop 后重新出现；现在等待已进入的 start，取消后续 start，
  清理完成前保留唯一资源 ID。
- 旧 ready 在失败后也 resolve。保留兼容语义，但新增明确的 result()/waitUntilReady()；
  失败实例不再发布能力，回滚成功后释放资源预约。
- 异步 stop 的 Promise 被丢弃；现在等待并记录失败。broker 返回 stopped:false 也视为失败，
  不因 Promise 已兑现就假装进程已回收。
- 回滚回调重入 dispose/disposeAll 可看到半初始化任务；清理任务先登记，失败挂载先预约再回滚。
- 监听失败和关闭竞态未纳入插件状态；现在 HTTP/UI 启动等待监听结果，关闭幂等且可等待，关闭后不可重开。
- UI 的外部 mount 前缀被 sharedHost 与 editor 同时处理导致 404；子 editor 使用相对路径。
- 同名能力被后者覆盖，卸载前者却删除后者；现在每个提供者独立登记，同版本共存、异版本冲突拒绝。
- dsh 工具注册继续传原始未 inject 的 ctx；现在仅传已经解析的 tools 服务。
- 四个基建包自身 patch 仍引用旧 dsh-* 名称；真实安装时模块找不到，已改 @capyclaw/*。
- 沙箱按同版本 npm 包替代本地源码可能给出假绿；现在强制 pack 当前源码。

## 最终自动验证

命令：

```bash
npm run verify:delivery -- --with-install --with-browser --with-dsh
```

最终结果：**11/11 阶段通过**，退出码 0。

- foundation：80/80 测试。
- 交付验证器：17/17 回归测试（其中故意失败子任务用来证明失败不会被吞掉）。
- check、L1、L2、L3、L4、L5、当前源码安装、真实 dsh、L6 全通过。
- 发布链路网络检查仍 excluded；安装层外部依赖可能使用 npm 网络/缓存，不等于完全离线交付。

完整证据：

- `dist/verification/2026-11-06T09-45-16-739Z-26q2Qq/summary.json`
- `dist/verification/real-dsh-epYb6I/summary.json`
- `dist/verification/real-dsh-epYb6I/probe-state.json`

这些是本机 ignored 构建产物，仓库保留可重复运行的脚本；CI 上传对应日志。

## 真实 dsh 与浏览器观察

真实 bundled dsh 在隔离 home 中安装 7 个当前本地 tarball，使用真实 Cordis、tooling/tools/skills、
service-host/editor-host 和 service-broker。测试不是 LLM 自报成功，而是读取实际结果：

- 原生 tools registry lookup 并 execute，返回随机 nonce 与真实 PID。
- skills list/get 读取测试技能正文。
- HTTP API 和静态面板返回预期内容。
- broker 启动受控 Node 子进程，健康 PID 与登记 PID 一致。
- 六个 handle 的 dispose 结果均 ok，工具/技能反注册，子进程退出，端口关闭，dsh 正常退出。

另一次带限时 hold 的运行通过 Browser Use 实际打开 `/delivery-ui/` 并点击“运行接口探针”，
可见状态返回 nonce `560b256b-1304-4285-9ee3-5900923db7ed`、PID `16880`，与该次 probe-state 一致。
该次目录 `dist/verification/real-dsh-hB6ZE3` 最终 status=passed，资源已清理。

这验证的是真实 dsh 承载的接口探针页面，不是完整桌面/Web 应用或 LLM 全流程体验；
summary 中 fullBrowserUI/llm 仍保持 false，不篡改覆盖范围。

## 残余风险与未覆盖项

1. 一次全量运行出现 scrapling 子单测失败。单独 52/52、L3 连续两次及最后全量均通过，
   但旧调用仅保存 stderr，丢失了 stdout 中的失败断言，无法追溯根因。已补完整输出，不加自动重试掩盖；
   原失败证据保留在 `dist/verification/2026-11-06T09-37-11-035Z-tTldJz`，不能宣称完全无偶发问题。
2. 尚未认证第二个真实 agent。memory 和本地服务组合不是另一真实 agent 的兼容证明。
3. 当前支持本地 Node.js；Node HTTP、文件路径、broker spec 与 kit 中的 dsh 兼容实现仍有平台约束。
4. onInstall/onUpgrade 当前仅登记，没有自动安装/升级消费者；不声称这两个钩子已完成交付。
5. 不取消或永久挂起的宿主 start 会阻塞安全卸载。当前选择不提前释放资源和伪报成功，
   宿主应提供有界启动/停止；未来仍可增加超时隔离策略。
6. 17 个存量插件仍在显式豁免中，本轮不扩大生产插件迁移范围。
7. 现有源码改动尚未发布到 npm；生产使用发布版本不包含本轮所有修复。
