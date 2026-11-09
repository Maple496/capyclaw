# 第三方声明

本插件**不内置**上游源码，运行时通过 `uvx` 从 PyPI 安装并拉起
[Windows-MCP](https://github.com/CursorTouch/Windows-MCP)（`windows-mcp` 包）。
分发或再打包时请保留以下声明。

## windows-mcp

- 项目：Windows-MCP（CursorTouch）
- 许可证：MIT License
- 版权：Copyright (c) 2025 JEOMON GEORGE
- 说明：MCP 服务器本体；本插件只调用它的 CLI 与 Streamable HTTP 端点。

## Python-UIAutomation-for-Windows

- 项目：Python-UIAutomation-for-Windows（yinkaisheng）
- 许可证：Apache License 2.0
- 说明：`windows-mcp` 内置了该库的 UIAutomation 封装（`windows_mcp/uia/`）。
  如果要把 `windows-mcp` 源码拷进本仓库或 npm 包（方案 B：源码内置），
  必须同时保留 MIT 与 Apache-2.0 两份声明及 NOTICE 要求。
