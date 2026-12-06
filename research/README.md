# research/：第三方研究快照

本目录只放**研究用的第三方源码/文档快照**，用于对照分析、验证设计取舍（例如
rsp 的多平台远程操控、输入注入、弱网恢复）。它**不参与**构建、拼装、打包、
测试或运行时加载：`layers/` 与 `mirror/` 不得 import 这里的任何文件，发布产物
（`artifacts/**`、`mirror/**`、`dist/**`）也不得包含本目录。

体积约 61 MB（约 2026-12 全仓跟踪文件的一半），主要是源码 zip 与解压目录。
只在需要复现研究结论时保留；不再需要时应整块删除，而不是零散删文件。

## 清单与许可证

| 路径 | 上游 | 许可证 | 复用边界 |
| --- | --- | --- | --- |
| `billd-desk/billd-desk-main/` | https://github.com/galaxy-s10/billd-desk | MIT（`LICENSE.txt`） | 可复用；保留版权与许可声明 |
| `billd-desk-server/billd-desk-server-main/` | https://github.com/galaxy-s10/billd-desk-server | MIT（`package.json` 声明；上游仓未附 LICENSE 文件） | 可复用；保留版权与许可声明 |
| `billd-desk-flutter/` | 同系列的 Flutter 分支 | 仅**文档快照**，无源码 | 只能参考文字，无可复用代码 |
| `crossdesk/crossdesk-mcp/` | https://github.com/kunkundi/crossdesk（mcp 分支） | **GPL-3.0-only**（`LICENSE`） | **只借思路/机制/API 选型**，禁止复制或链接代码；rsp 是独立重写 |
| 同上分析中的 server / web-client | crossdesk-server / crossdesk-web-client | **LGPL-3.0** | 同上：不得复制、不得链接 |
| `minirtc-readme.md` | https://github.com/kunkundi/minirtc | **LGPL-3.0** | 仅 README，无源码；同样不得链接 |
| `*.zip` | 上述仓库的打包快照 | 随上游 | 不参与构建；解压内容以对应目录为准 |
| `*-analysis.md`、`platform-matrix.md`、`billd-desk-latency.md`、`billd-desk-README-opensource.md` | 本项目原创 | MIT（随仓库） | 可直接引用 |

## 规则

1. **GPL / LGPL 材料只读**：可以读、可以总结机制，不得复制代码片段进
   `layers/`，也不得通过 import / 链接 / 打包把本仓库变成衍生作品。需要借用
   具体实现时，先确认许可证允许，或按 clean-room 重写（只带设计结论，不带代码）。
2. **MIT 材料**复用时保留上游版权与许可声明，并在提交说明里注明来源。
3. 新增研究材料必须同时更新上表（路径 / 上游 / 许可证 / 边界），否则
   `npm run check:privacy` 与人工审计都无法判断来源。
4. 本目录不进 `index.json`、不进整源包的发布清单；`npm run check:outputs`
   也不把这里当产物目录。