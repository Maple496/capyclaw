# @capyclaw/portal

DSH 端口活动台账：记录被操作过的服务 / 工作台（`id`、URL、标题、调用次数、最近时间），
供主区舞台（`@capyclaw/portal-hud-host`）补标题和最近使用信息。

> 2026-12-24 收口：旧的「服务就绪后弹置顶小窗」子系统（Win32 PowerShell agent、macOS Chromium app 窗口、
> `window` 配置与开关）已删除。主区内容统一由 `@capyclaw/portal-hud` 呈现；本包只保留台账。

## API

```js
import { recordActivity, readLedger, resetLedger, ledgerPath, servicePort } from '@capyclaw/portal'

recordActivity({ id: 'app-store', url: 'http://127.0.0.1:4321', title: '应用商店' })
const ledger = readLedger() // { version: 1, updatedAt, total, ports: [...] }
```

- `recordActivity(input)`：按 `id`（缺省按 URL）累加计数；同步原子落盘，写失败不影响调用方。
- `readLedger()`：按文件 `mtime + size` 缓存，文件被外部改动后自动重读；坏文件/缺失返回空台账。
- `resetLedger()`：清空台账。
- `ledgerPath()` / `servicePort(url)`：路径与端口解析辅助。

## 存储

- 文件：`$DSH_HOME/portal-ledger.json`（缺省 `~/.dsh/portal-ledger.json`），可用 `DSH_PORTAL_LEDGER` 覆盖（测试用）。
- 上限：最近 24 条端口（按 `lastAt` 倒序），计数上限 1024（UI 显示封顶 99+）。
- 历史遗留重复条目按 `id` 合并（服务重启换端口不会多出一条）。
