# @capyclaw/rsp-workbench

RSP/1 远程屏幕控制端工作台：连接被控端（手机/PC/平板，也含本机自控），AI 通过 `rsp_*`
工具观察实时画面帧并注入鼠标/键盘/文本。**画面只读，操控只写**——两边是独立通道，
画面通道拿不到输入注入能力。

## 结构

- `plugin.mjs` — foundation ABI `workbench@1` 入口（`id: rsp-workbench`，
  `mountPath: /capyclaw/rsp`）；`requires: os.workbench@^1` 缺能力即 `E_CAP_MISSING`，不静默降级。
- `lib/host.mjs` — 业务装配：RSP 协议、画面流、操控通道、会话状态。
- `contract/` — 能力描述符（`capabilities.json` 原样下发）；`ui/` — 工作台页面。
- `scripts/`、`verify-e2e.mjs` — 本机自控/被控端联调与端到端验证脚本。

## 测试

```bash
npm --prefix layers/l3-suites/rsp/workbench test
```

已接进根 `npm run test:all`。协议契约在 `test/` 下，不要只靠手工抓屏判断协议改动。

## 边界

- 连接是**每会话独立**的：一个会话的操控不会抢占另一个会话的画面。
- 操控注入必须成对（`down` 后必须 `up`），拖拽用 `rsp_drag` 而不是手搓 move。
- 桌面 GUI 任务优先走这里，不要用 shell 起 GUI（`explorer.exe` 单实例 handoff 会以退出码 1
  结束，进程表也看不到，退出码不能当成败证据）。

## 部署

```bash
npm run assemble:rsp && npm run check:assemble:rsp
```

拼装后**重启宿主**；只改源码不拼装，宿主仍跑旧副本。
