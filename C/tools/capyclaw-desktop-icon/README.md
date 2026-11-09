# capyclaw-desktop-icon

把 CapyClaw 的水豚 logo 变成 DeepSeek Harness **窗口/任务栏图标**的小补丁。

插件层做不到这件事：任务栏图标来自 Electron 主进程的 `BrowserWindow`，而主进程被锁在
`resources/app.asar` 里，皮肤插件（跑在渲染进程）没有任何通道能碰到它。所以这里走的是
「改安装目录的两个文件」而不是「加一个插件」。

## 它改了什么

| 文件 | 动作 |
| --- | --- |
| `resources/capyclaw.ico` | 新增：16–256px 多尺寸水豚图标（来自 `B/projects/capyclaw-skin-clean/src/logo.svg`） |
| `resources/app.asar` | `lib/main.js` 的 `createWindow()` 里插一行守卫式选项（见下），其余 22101 个条目逐字节不变 |

插入的那一行：

```js
...process.platform !== "darwin" && existsSync(join(process.resourcesPath, "capyclaw.ico")) ? { icon: join(process.resourcesPath, "capyclaw.ico") } : {},
```

守卫写法是刻意的：**删掉 `resources/capyclaw.ico`，图标立刻回到 exe 自带的那张**，
不用回滚 asar。exe 本身不动，代码签名不受影响。

## 用法

```bash
# 0. 皮肤 logo 改过之后，先重生成图标（可用参数指定别的 svg）
node make-ico.mjs
node make-ico.mjs ../../B/official/capyclaw-skin-clean/logo.svg

# 1. 试运行：构建并校验到临时目录，不碰已安装的程序
node apply-icon.mjs

# 2. 完全退出 DeepSeek Harness（含托盘图标），然后真正写入
node apply-icon.mjs --apply

# 3. 之后重新打开应用，任务栏图标就是水豚了
```

还原：

```bash
node apply-icon.mjs --restore   # 用 app.asar.orig 还原 asar，并删掉 capyclaw.ico
```

只删 `resources/capyclaw.ico` 也够（图标回退，asar 里的守卫保持休眠）。

默认目标目录 `%LOCALAPPDATA%\Programs\DeepSeek Harness`，可用 `DSH_DESKTOP_DIR` 覆盖。

## 已知边界

- **应用更新会被覆盖**：新版本会重写 `app.asar`，补丁消失，重跑一次即可；`capyclaw.ico` 一般会留着。
- 只改窗口图标。exe 在资源管理器/开始菜单里的图标仍然是官方那只鲸鱼——那要改 exe 的 PE 资源，会让代码签名失效，不建议。
- 写入前会校验：asar 数据区必须是紧凑排列、`createWindow` 锚点必须唯一命中一次、新 asar 能被重新解析且 `main.js` 通过 `node --check`。任一不满足就停止，不落地。
- `make-ico.mjs` 生成的是 PNG-in-ICO（七个尺寸各自独立渲染）。`System.Drawing.Icon.ToBitmap()` 解不了这种 PNG 帧，会得到花屏——那是解码器的限制，不代表文件坏了；要看效果就把 `.ico` 丢进浏览器或资源管理器。
