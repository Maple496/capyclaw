# 框架 ↔ app 套件：消费者契约与验证

> 框架 = 操作系统，app 套件 = 应用。依赖方向只有一个：**app 套件仓 → 已拼装的框架产物
> `@capyclaw/framework`**。框架仓的源码、脚本、配置不得引用 app 套件仓，也不得猜测它的路径。

## 1. 框架承诺的入口只有一份真源

app 能 import 什么，以**拼装产物里每个包的 `package.json` `exports`** 为准；
本仓不另存一份消费者入口清单（第二份清单会漂移）。

框架侧的守卫：

| 命令 | 作用 |
| --- | --- |
| `npm run check:exports` | 所有 workspace 包声明导出的目标文件必须存在 |
| `npm run check:decoupling` | 仓界闸：框架代码/配置不得出现 app 套件仓目录名；不得携带 `capyclaw.app.json`、`layers/l3-suites`、`artifacts/suites`；`.gitignore`/`.gitattributes` 不得残留套件时代路径。已并入 `npm run check` |
| `npm run verify:consumer -- --app-repo <套件仓>` | 跨仓回归：拼装框架 → 核对消费者 import 能否在产物 `exports` 中解析 → 调消费者 `link:framework` → 跑消费者测试 |

`verify:consumer` 的消费者路径**只能由参数显式给出**（本仓不内置兄弟仓默认值）。常用选项：
`--skip-build`、`--no-link`、`--skip-tests`、`--consumer-script <npm脚本名>`（可重复；默认 `test`）。

```bash
# 改了导出面 / ABI / visibility.js / tool-host / suite-kit 之后
npm run verify:consumer -- --app-repo ../capyclaw-app-suites
```

## 2. app 套件侧怎么消费框架

- 只从已拼装框架产物解析框架成员（npm 安装 `@capyclaw/framework`，或把构件指到
  `artifacts/framework/package`）；不 import 框架源码相对路径，不复制框架实现。
- 消费者仓自己的升级流程：框架仓 `npm run assemble:framework` → 消费者仓
  `npm run link:framework` → `npm test`。`verify:consumer` 把后两步与本仓拼装并成一条命令。

## 3. 应用商店的 app 清单：显式注入，不做路径探测

内置 `app-store-workbench` 不向上/向兄弟目录找清单。清单根只来自：

- 工作台配置 `config.manifestRoots`（数组，或 `path.delimiter` 分隔的字符串），或
- 环境变量 `CAPYCLAW_APP_MANIFEST_ROOTS`（`path.delimiter` 分隔；配置优先，环境变量兜底）。

每个根内按 `<appId>/capyclaw.app.json`（工作区布局）或
`<appId>/package/capyclaw.app.json`（拼装产物布局）查找，按给出的根顺序取第一个命中。
没给根 / 读不到 → 返回空，商店按安装时快照工作；**不会**隐式去 `../capyclaw-app-suites` 找。

本地联调示例（清单根指向开发者自己的套件仓；路径按本机实际位置写）：

```powershell
# PowerShell（分隔符 ;）
$env:CAPYCLAW_APP_MANIFEST_ROOTS = "<套件仓>/layers/l3-suites;<套件仓>/artifacts/suites"
```

```bash
# bash（分隔符 :）
export CAPYCLAW_APP_MANIFEST_ROOTS="<套件仓>/layers/l3-suites:<套件仓>/artifacts/suites"
```
