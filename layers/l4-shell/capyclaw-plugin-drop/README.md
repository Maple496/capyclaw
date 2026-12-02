# @capyclaw/plugin-drop

把插件压缩包拖到「插件」页，直接安装。

## 它做什么

装上之后，插件页多出一个 **拖拽安装** 标签。把一个 `.zip` / `.tgz` / `.tar.gz` 插件包拖进去，页面半把字节上传给宿主，宿主在本地解包、校验，再把结果交给插件页原有的安装对话框，最终以**链接包**的方式装进当前 profile。

链路一共三段，全在本机完成，不经过网络：

```
拖入文件 → POST /dsh-plugin-drop/prepare → 解包 + 校验 → 返回 { spec, name, version, files }
                                              ↓
                                    插件页安装对话框（原有流程）
```

## 支持的压缩包

| 格式 | 判定方式 |
| --- | --- |
| `.zip` | 文件头 `PK\x03\x04`，支持 store（method 0）与 deflate（method 8） |
| `.tgz` / `.tar.gz` | gzip 魔数 `0x1f 0x8b`，解压后按 tar 读 |
| `.tar` | 后缀 `.tar` |

上限：单个包 **32 MiB**、最多 **4096** 个条目。

## 校验规则

- **路径安全**：拒绝空路径、含 NUL、盘符、绝对路径、含 `..` 的条目 —— 压缩包不能让文件落到目标目录之外；
- **找插件根**：从最浅层开始找带 `package.json` 的目录（最多下探 3 层），多个候选取最浅的，同层优先带 `dsh.bundle` 的；
- **必须是 DSH 插件**：`package.json` 必须声明 `dsh.bundle.patch`，且该补丁文件真的在包里；
- 任何一条不满足都会回到页面半，弹出具体原因（例如「这个 package.json 没有声明 dsh.bundle.patch…」），不会装一半。

## 安全边界

- **只在 Web 版可用**：宿主半 `inject: ['webServer']`，桌面版没有这条路由，页面半会直接提示不可用；
- **只接受本机调用**：请求不带 `Origin`（同源 fetch 常见情况）放行；带 `Origin` 时只放行 `localhost` / `127.0.0.1` / `[::1]` / 与 `webServer.getOrigin()` 相同者，其余一律 403；
- **不覆盖已有目录**：每次安装写到一个以时间戳命名的新目录（`%LOCALAPPDATA%\dsh-drop-plugins\<时间戳>`，Linux/macOS 为 `$XDG_DATA_HOME` 或 `~/.local/share` 下的同名目录下的 `dsh-drop-plugins`），装坏了删目录即可。

## 安装

```bash
dsh plugin add @capyclaw/plugin-drop
```

或在插件管理器里用 `plugin_manager({ action: 'install_bundle', target: '<本包目录或 zip>' })`。

卸载：

```bash
dsh plugin remove @capyclaw/plugin-drop
```

卸载只移除插件本身，已经装好的其他插件不受影响。

## 已知限制

- 一次只能拖一个压缩包，批量安装请逐个拖；
- 压缩包里的插件仍需满足 DSH 的发布要求（`dsh.bundle.patch` 指向的文件必须存在），否则会被插件管理器拒绝 —— 本插件的校验只是提前把话说清楚，不替代插件管理器的检查。

## 开发

源码工程在 `archive/legacy-projects/capyclaw-plugin-drop/`，成品由构建生成，不要手改成品目录：

```bash
cd archive/legacy-projects/capyclaw-plugin-drop
npm test        # 解包 / 路径安全 / 插件根识别的单元测试，不联网
npm run build   # 生成 layers/l4-shell/capyclaw-plugin-drop
```
