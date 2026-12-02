# THIRD-PARTY NOTICES —— @capyclaw/unkernel-suite

本套件自身的代码以 MIT 授权。self-contained 拼装产物会**随套件分发**下列第三方组件，
它们的许可证与义务在此记录。

## 1. `unkernel`（npm 包，随套件 vendor 进 `node_modules/unkernel`）

- 版本：`0.2.0-261126-fd204d3`
- 许可证：**`MIT AND GPL-2.0-only`**（`unkernel` 的 npm 元数据原样声明）
- 上游：<https://github.com/pithings/unkernel>　作者：Pooya Parsa <pooya@pi0.io>
- 包内自带 `LICENSE`（GPL-2.0 全文）、`LICENSE-MIT`、`THIRD-PARTY.md`（随包分发，无需另抄）。

### 分发产物里携带的 GPL-2.0 组件

依 `unkernel` 包内 `THIRD-PARTY.md`：

| 组件 | 版本 | 许可证 | 源码 |
| --- | --- | --- | --- |
| Linux（内核，编译进 `dist/unkernel.wasm`） | 7.3 | GPL-2.0 | kernel.org 稳定 tag + `kernel/patches/linux` |
| BusyBox（base initramfs） | 1.37.0 | GPL-2.0 | <https://busybox.net>、Alpine aports |
| virglrenderer（`dist/virgl.wasm`、`dist/virgl.mjs`） | 1.3.0 | MIT | <https://gitlab.freedesktop.org/virgl/virglrenderer> |
| Emscripten 运行时（virgl 的 JS 胶水） | 6.0.13 | MIT | <https://emscripten.org> |
| musl（Emscripten libc） | — | MIT | <https://musl.libc.org> |
| compiler-rt（Emscripten 运行时库） | — | Apache-2.0 WITH LLVM-exception | <https://compiler-rt.llvm.org> |

其余随包组件（kwvk-naga.wasm 等）见 `node_modules/unkernel/THIRD-PARTY.md`，
该文件与 `LICENSE`、`LICENSE-MIT` 一并随产物分发，是本通知的权威来源。

### GPL-2.0 合规说明（重要）

- 编译进 `unkernel.wasm` 的 Linux 内核与 BusyBox 是 **GPL-2.0** 代码。我们以**未修改的
  上游 npm 包二进制**形式随套件分发，源码在 <https://github.com/pithings/unkernel>
  （构建脚本与 patch 同步在该仓库）。
- 若下游需要再分发本套件产物，必须**保留** `node_modules/unkernel/` 下的
  `LICENSE`、`LICENSE-MIT`、`THIRD-PARTY.md`，并保留本文件。
- 与 GPL-2.0 组件链接/聚合的是 `unkernel` 自己的 wasm 产物，不是本项目（`@capyclaw/*`）
  的代码；本套件的 JS 代码仅通过 `unkernel` 的公开 SDK 接口调用它。
- 发行方如对合规性有更高要求，可改为在首次运行时按需下载 `unkernel`（当前实现是
  self-contained 随包分发，因为 capyclaw 的发布器拒绝非 self-contained 套件）。

## 2. Alpine 用户态镜像（`alpine.erofs`，**不随 npm 包分发**）

- 由 `fetchDistro('alpine')` 在首次启动时从 unkernel 的 GitHub release 下载（约 4MB）
  并校验 sha256，缓存在 `distroCacheDir`（默认 `~/.cache/unkernel`）。
- 镜像内容为 Alpine Linux 3.24（含 BusyBox、apk-tools 等），各包按其自身许可证
  （多为 GPL-2.0 / MIT / BSD）分发；详见 Alpine 的 `LICENSE` 与各包元数据。
- 本套件不重新分发该镜像；离线部署由使用者自行放置，需自行满足相应许可证义务。

## 3. 联系与升级

升级 `unkernel` 时请同步复核上游 `THIRD-PARTY.md`（本文件第 1 节的表格以其为准），
并更新本节记录的版本号。