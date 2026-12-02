---
name: linux-sandbox
description: Linux 沙箱（引擎 unkernel）：宿主进程里有一台真 Linux（内核是 WebAssembly，用户态是未修改的 aarch64 Alpine），界面是一整块黑底白字的终端，你用 linux_term_exec 往里打命令、和用户看同一块屏幕。用户说「开个 Linux 沙箱 / 在 Linux 里跑一下 / 跑个 POSIX 脚本 / 装个 apk 试试 / 给我个干净的 Linux 环境」时用它。
whenToUse: 用户要在 Linux 环境里执行命令、跑 shell 脚本、验证 Linux 命令行为、在干净系统里装包/编译、跑 aarch64 程序，或需要一个和宿主隔离的一次性 Linux 时。不用于：读写宿主文件（用文件工具）、WSL/虚拟机管理、x86_64 ELF、GUI 程序、常驻服务、网络代理。
---

# Linux 沙箱（引擎 unkernel）

宿主进程内的一台真 Linux：内核（真 MMU）编译成 WebAssembly，用户态是**未修改的 aarch64
Alpine**。启动约 100ms，首次下载镜像约 4MB（之后走缓存）。不是 WSL，不是虚拟机管理接口。

## 四条必知

1. **只有一块终端**：页面 `/capyclaw/linux/` 整页就是它，用户和你**看同一块屏**。你敲的命令、
   输出都实时滚在用户眼前——所以别在屏幕上敲「调试噪音」。
2. **只有一个工具** `linux_term_exec`。`cd`、`export`、后台进程、`/work` 文件都跨调用保留：
   一条命令里串联 `a; b; c` 比分多次调用快。
3. **宿主可见面只有 `/work`**（= `<profile>/plugin-data/unkernel/work`，9p 挂载，权限恒 666，
   `chmod +x` 不生效 → 一律 `sh /work/x.sh`）。
4. **默认无网、无 GUI、只有 aarch64**：x86_64 ELF 跑不了；`apk add` 要用户先在套件 config 打开
   `allowNetwork`（没有开网工具，这是安全开关）。

## 工具

| 参数 | 说明 |
| --- | --- |
| `command` | 打进终端的命令行，可多行；`;` 串联多条 |
| `timeoutMs` | 等待上限，默认 `60000`，范围 1000–900000 |
| `reset` | `true` = 先按一次 Ctrl-C 清掉卡住的前台程序（上次 `timedOut` 时用） |
| `name` | 终端名，缺省 `default`（基本不用传） |

返回**极简**：正常只有 `{ exitCode, output }`（`output` 已去掉 pty 回显与哨兵）；超时才多
`timedOut: true` + `hint`；输出超过 1MB 才多 `truncated: true` + `hint`。

## 三个模板

**直跑**（多数情况）：

```
linux_term_exec command="uname -a; id -un; df -h"
```

**脚本**（长逻辑别塞命令行，heredoc 落到 `/work` 再跑）：

```
linux_term_exec command="cat > /work/check.sh <<'EOF'
#!/bin/sh
set -eu
uname -a; id
EOF
sh /work/check.sh"
```

pty 行规程一次约 4096 字节，超了会折成 `>` 续行，引号不闭合就卡死。塞大内容（脚本/ASCII art/
二进制）改用 base64 **分块 ≤600 字符**追加：

```
linux_term_exec command="echo 'PGRpdiB...' >> /tmp/x.b64"    # 多块
linux_term_exec command="base64 -d /tmp/x.b64 > /work/x.bin; wc -c /work/x.bin"
```

**长任务**（默认 60s 上限，后台跑 + 回头 tail）：

```
linux_term_exec command="sh -c 'long-task > /work/out.log 2>&1' >/dev/null 2>&1 & echo started"
linux_term_exec command="tail -n 40 /work/out.log"
```

## 坑（按出现频率排序）

| 现象 | 处理 |
| --- | --- |
| `timedOut: true` | 后台跑 + tail（见上），或调大 `timeoutMs`；卡在交互程序里就带 `reset: true` |
| 命令像"没反应" | 上一条里敲了 `exit` 把 shell 干掉了：再执行一次会自动开新终端（页面也会重连）。测退出码用 `sh -c '...; exit 3'`，不要在长流程里敲 `exit` |
| `truncated: true` | 输出超 1MB：重定向到 `/work/*.log` 再 `tail`，别一次打全量 |
| `output` 里有陌生杂音 / `xxx: not found` | 用户可能同时在页面上敲键盘；判定完成靠哨兵、取结果靠文件，别靠最后一行 |
| 页面空白 / 看不到终端 | 地址必须带结尾斜杠 `/capyclaw/linux/`；还不行让用户刷新页面 |
| 沙箱起不来 / `distro_offline` | 首次要下镜像；离线环境让用户把 `alpine.erofs` 放进 `distroCacheDir` |
| 反复失败 | 让用户重启宿主；`/work` 文件不丢 |

## 边界

- **不是完整 VT 仿真**：`vi`、`top`、`htop` 显示不全 → 改用 `ps`、`free`、`df` 这类一次性输出。
- **不能交互**：`y/n` 确认、密码提示一律别用 → `yes |`、`-y`、`--non-interactive`。
- **guest 默认 root**（沙箱内 root，不是宿主 root）；单核 + 256MiB，CPU 密集比原生慢很多
  （`apk add python3` 约 3.4s，20 万次 shell 循环约 7s）。
- **空闲 10 分钟回收**，最多同时 2 台；**wasm trap 会结束整个会话**（下次调用自动重启，`/work` 不丢）。
