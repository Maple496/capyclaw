# @capyclaw/unkernel-workbench

Linux 沙箱工作台：宿主进程里跑一台真 Linux（内核 = WebAssembly，用户态 = 未修改的
aarch64 Alpine）。AI 用 `linux_term_exec` 在终端里执行命令，人和 AI 看同一块屏幕。

## 结构

- `plugin.mjs` — foundation ABI `workbench@1` 入口（`id: unkernel-workbench`，
  `mountPath: /capyclaw/linux`），只声明身份与 `setup`。
- `lib/host.mjs` — 业务装配：引擎生命周期、PTY 终端、会话回收、文件传输。
- `contract/` — 能力描述符；`ui/` — 黑底白字的终端页面。
- 配套 skill 包：`layers/l3-suites/unkernel/skill`（`linux-sandbox` 技能）。

## 测试

```bash
npm --prefix layers/l3-suites/unkernel/workbench test
```

已接进根 `npm run test:all`。

## 边界（写进工具描述，也必须写在这里）

- 只有 `/work` 可写；容器其余部分只读，重启即回滚。
- 默认**无网**；需要联网必须显式开 `allowNetwork`，不要假设沙箱能访问外网。
- 只有 aarch64 用户态：跑不了 x86_64 ELF；不是 WSL/虚拟机，没有 GUI。
- 空闲 10 分钟回收；wasm trap 会结束整个会话，不是单条命令失败。
- 不是完整 VT 仿真：`vi`/`top` 这类全屏程序显示不全。
- 不替代宿主 shell：读写宿主文件、构建本仓库代码请用文件工具/宿主命令。

## 部署

```bash
npm run assemble:unkernel && npm run check:assemble:unkernel
```

拼装后重启宿主；当前这一版同时依赖 `@capyclaw/unkernel-suite` 的 skill 包。
