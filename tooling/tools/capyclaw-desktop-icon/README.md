# capyclaw-desktop-icon

把 CapyClaw 的水豚 logo 变成 DeepSeek Harness **窗口 / 任务栏 / 托盘 / 快捷方式图标**的小补丁。

插件层做不到这件事：窗口和托盘图标来自 Electron 主进程（`BrowserWindow` 的 `icon`、
`process.resourcesPath/tray.ico`），而主进程被锁在 `resources/app.asar` 里，皮肤插件
（跑在渲染进程）没有任何通道能碰到它。所以这里走的是「改安装目录的几个文件」而不是
「加一个插件」。

## 它能换的位置

| 位置 | 文件 | 生效方式 |
| --- | --- | --- |
| 窗口图标、任务栏按钮、悬停预览/Alt-Tab 里的那张 | `resources/capyclaw.ico` | 需要 asar 里那行守卫选项 |
| 右下角托盘图标（含它的悬浮提示） | `resources/tray.ico` | 纯文件替换，进程启动时读一次 |
| 任务栏上钉住的那颗 | 钉住的 `.lnk` 的 `IconLocation` | 直接改快捷方式，指向 `resources/capyclaw.ico` |
| 桌面 / 开始菜单快捷方式 | 同上 | 同上 |

exe 自身的图标（资源管理器里那个文件图标、以及从 exe 直接启动时的默认窗口图标）改不了——
那要动 PE 资源，会让代码签名失效，不建议。

## asar 里插的那一行

`lib/main.js` 的 `createWindow()` 里，插在 `show,` 之后：

```js
...process.platform !== "darwin" && existsSync(join(process.resourcesPath, "capyclaw.ico")) ? { icon: join(process.resourcesPath, "capyclaw.ico") } : {},
```

## 它改了什么

| 文件 | 动作 |
| --- | --- |
| `resources/app.asar` | 只改 `lib/main.js` 这一处，其余 22102 个条目逐字节不变 |
| `resources/capyclaw.ico` | 新增：16–256px 多尺寸水豚图标（来自 `archive/legacy-projects/capyclaw-skin-clean/src/logo.svg`） |
| `resources/tray.ico` | 替换：16–64px 托盘图标，原文件备份为 `tray.ico.orig` |
| 桌面 / 开始菜单 `.lnk` | `IconLocation` 指向 `resources/capyclaw.ico` |

守卫写法是刻意的：**删掉 `resources/capyclaw.ico`，图标立刻回到 exe 自带的那张**，
不用回滚 asar。exe 本身不动，代码签名不受影响。

## 用法

```bash
# 0. 皮肤 logo 改过之后，先重生成图标（可用参数指定别的 svg）
node make-ico.mjs                                    # → assets/capyclaw.ico（16/24/32/48/64/128/256）
node make-ico.mjs --sizes=16,20,24,32,40,48,64 --out=assets/tray.ico

# 1. 试运行：构建并校验到临时目录，不碰已安装的程序
node apply-icon.mjs

# 2. 完全退出 DeepSeek Harness（含托盘图标），然后真正写入
node apply-icon.mjs --apply

# 3. 之后重新打开应用，窗口/任务栏/托盘图标就是水豚了
```

**应用正开着的时候 `--apply` 会失败**：Electron 以独占方式打开着 `app.asar`，
`rm`/`rename` 都会 EPERM。这正是 `apply-after-quit.ps1` 存在的原因——它在后台轮询
`app.asar` 是否被释放，你一退出就自动打补丁并（加 `-Restart` 时）把应用重新拉起来：

```bash
powershell -ExecutionPolicy Bypass -File apply-after-quit.ps1 -Restart
```

或者直接双击 `apply-after-quit.cmd`。

> `apply-after-quit.ps1` 里**只写 ASCII**：Windows PowerShell 5.1 会把没有 BOM 的文件按 ANSI
> 解码，中文注释会让整个脚本解析失败（`字符串缺少终止符`）。要写中文就存成带 BOM 的 UTF-8。

还原：

```bash
node apply-icon.mjs --restore   # 用 app.asar.orig 还原 asar，用 tray.ico.orig 还原托盘
```

只删 `resources/capyclaw.ico` 也够（窗口图标回退到 exe，asar 里的守卫保持休眠）。

默认目标目录 `%LOCALAPPDATA%\Programs\DeepSeek Harness`，可用 `DSH_DESKTOP_DIR` 覆盖。

## 已知边界

- **应用更新会被覆盖**：新版本会重写 `app.asar`，补丁消失，重跑一次即可；`capyclaw.ico` / `tray.ico`
  一般在更新后会留着（属于 resources 下的附加文件），但别指望。
- 快捷方式图标改的是 `.lnk` 的 `IconLocation`，指向 `resources/capyclaw.ico`；应用更新不会还原它。
- 写入前会校验：asar 数据区必须是紧凑排列、`createWindow` 锚点必须唯一命中一次、新 asar 能被重新解析且 `main.js` 通过 `node --check`。任一不满足就停止，不落地。
- `make-ico.mjs` 生成的是 PNG-in-ICO（各尺寸独立渲染）。`System.Drawing.Icon.ToBitmap()` 解不了这种 PNG 帧，会得到花屏——那是解码器的限制，不代表文件坏了；要看效果就把 `.ico` 丢进浏览器或资源管理器。
- `resources/icon.png`（macOS about 面板用的那张）没换：Windows 上没有可见效果。
