# capyclaw-service-host 运行时优化基准结果

日期：2026-11-25 · Node v25.2.1 · win32 x64 · 共享开发机（并行会话占用 CPU/磁盘）

## 方法

- 持久 harness：`bench/bench.mjs`（纯 node，直接 `import ../src/index.mjs`，临时目录做静态后端）。
  运行：`node bench/bench.mjs bench/metrics_before.json`（workdir = 包目录）。
- dispatch 微基准 N=2000（warmup 200），fakeReq/fakeRes 与 `test/session-path.test.mjs` 同形；
  HTTP 项 N=300（warmup 30）起真实本地 app，keepAlive 单连接。取 median/p95（µs）。
- **before** = 优化前工作树（21:15 实测，`metrics_before.json`）。注意：工作树含并行会话在 listen/lock/close 区域的
  未提交改动（非本次优化内容，before/after 两侧同样存在，不影响对比）；git HEAD ≠ 本次基线，故不用 HEAD 提取基线。
- **after** = 终版代码，跑 2 轮：官方 `metrics_after.json` = 第 1 轮，`metrics_after_rerun.json` = 第 2 轮（稳定性复核）。
- CPU profile：`--cpu-prof` 产物在 `../capyclaw-asset-service/bench/profile/host-before.cpuprofile`
  （writev 9.6%、socketOnData 8.5% 为传输固有开销；read 7.4% + open 4.8% = 静态每请求读盘；dispatch 1.9%、URL parse 1.9%）。

## before / after（median µs；官方 after = 第 1 轮）

| 指标 | before | after #1 | Δ | after #2 | 说明 |
|---|---|---|---|---|---|
| dispatch_plain | 1.4 | 1.3 | -7.1% | 1.2 | ≈持平（µs 级调度噪声 ±50%） |
| dispatch_prefix | 1.8 | 2.1 | +16.7% | 1.8 | ≈持平（#2 与 before 相同） |
| dispatch_session | 2.3 | 3.8 | +65.2% | 2.2 | #1 为调度离群（p95 9µs）；#2 -4.3% ⇒ ≈持平 |
| dispatch_session_root | 2.6 | 2.4 | -7.7% | 2.3 | 小幅改善 |
| dispatch_301 | 2.0 | 1.9 | -5.0% | 2.1 | ≈持平 |
| dispatch_404 | 3.0 | 1.8 | **-40.0%** | 1.9 (-36.7%) | routes 循环同步快路径（免每请求微任务） |
| dispatch_post_origin | 1.9 | 1.1 | **-42.1%** | 1.2 (-36.8%) | origin 判定结果缓存（纯函数，cap 64） |
| dispatch_shared_plain | 3.0 | 2.5 | -16.7% | 3.0 | 共享宿主 URL 一次性复用（省一次 parse） |
| dispatch_shared_session | 3.0 | 2.7 | **-10.0%** | 2.7 (-10.0%) | 同上，两轮一致 |
| http_ping | 176.6 | 153.4 | -13.1% | 172.5 | 小幅改善 |
| http_healthz | 192.0 | 118.2 | **-38.4%** | 117.0 (-39.1%) | 同步快路径，两轮一致 |
| http_metrics | 128.9 | 100.1 | **-22.3%** | 97.4 (-24.4%) | 同上 |
| http_static_small | 257.8 | 150.4 | **-41.7%** | 160.3 (-37.8%) | 静态 (size,mtime) LRU 读缓存 |
| http_static_large | 1260.8 | 1053.4 | **-16.4%** | 871.2 (-30.9%) | 同上（512KB 文件，免每请求读盘） |
| http_404 | 168.7 | 169.2 | +0.3% | 208.9 | ≈持平（#2 为噪声） |
| http_session | 106.2 | 78.2 | **-26.4%** | 92.7 (-12.7%) | /s/ 守卫 + 同步快路径 |
| http_shared_session | 113.8 | 108.0 | -5.1% | 133.1 | ≈持平（双层 dispatch 省一次 parse，量级小） |

p95 同向改善（例：http_static_large 3177.5→3035.7/1947.9；http_healthz 412.7→227/293.9）。
完整数据见 `metrics_before.json` / `metrics_after.json` / `metrics_after_rerun.json`。

**稳健结论（两轮一致项）**：healthz -38..-39%、metrics -22..-24%、static_small -38..-42%、
static_large -16..-31%、post_origin -37..-42%、dispatch_404 -37..-40%、shared_session -10%、http_session -13..-26%。
dispatch 纯路由微基准（plain/prefix/session/301）≈持平：URL parse 本身仅 ~1µs，优化省下的量级被 µs 级调度噪声覆盖，如实记录。

## 优化点（2 大项，5 处改动）

1. **dispatch 热路径**（`src/index.mjs`）：
   - routes 循环与 app.get/post 包裹改同步快路径：handler 同步返回时不再过 `Promise.resolve().then()`（原每请求 2 微任务）；
     thenable 仍 await，行为不变。→ dispatch_404 -40%、healthz -38%、metrics -22%。
   - 会话段正则前加 `startsWith('/s/')` 守卫：绝大多数非会话 URL 免正则 exec。
   - 非 GET/HEAD 的 loopback origin 判定结果缓存（`isLoopbackOrigin` 是纯函数，Map cap 64）。→ post_origin -42%。
   - createSharedHost.mount 预计算 `clean + '/'`；父 dispatch 未改写过 URL 时把已解析对象经 `req[kSharedUrl]`
     一次性传给子 dispatch（消费即删，raw req.url 比对防复用），省第二次 `new URL`。
     **语义闸**：父若做过 publicBasePath 剥离/会话段剥离（`kUrlMutated` 旗标）则不传，子照旧重解析 raw req.url——
     与原实现逐字节等价（原实现子 dispatch 本就重解析 raw URL，父的剥离对子不可见）。→ shared_session -10%。
2. **静态服务读缓存**：每挂载 (size,mtime) LRU（16MB / 64 条），每请求 statSync 校验，命中免 readFileSync；
   未命中读盘并登记、超限淘汰。响应头仍走 plugin-kit `staticBaseHeaders`（no-cache 等五项政策不变），
   畸形 % 编码 400 路径不变。信任模型与 editor-host 既有静态缓存相同（plugin-kit 注释先例）。
   → static_small -38..-42%、static_large -16..-31%。

公共 API/行为不变：createServiceApp/createSharedHost/listen/dispatch 签名、sid 白名单 `[A-Za-z0-9._~-]`、
301 补尾斜杠（location 带 stripPrefix+query）、healthz/metrics 字段、静态头政策、404/403 语义。
listen/lock/close/discovery 区域未动（含并行会话的未提交改动，保持原样）。

## 测试

`node --test --test-isolation=none test/*.test.mjs`（workdir=包目录）：**17/17 pass**（489ms，终版代码）。
含会话段契约 8 项（剥段 pathname/301 location/不剥误判/编码斜杠）、复用身份闸 8 项、静态编码 1 项。
注：沙箱下 `npm test` 的 spawn+piped stdio 触发 EPERM(-4048)，改用 in-process 隔离模式跑同一组测试，覆盖等价。
未修改任何现有测试。

## 未做项与原因

- 静态 cache-control 头改 immutable：no-cache 是与 editor-host 共享的五项头政策（plugin-kit），改头有契约风险；
  收益已由读缓存取得（每请求仍 stat 校验，语义上仍是 revalidate）。
- dispatch plain/prefix/session 微优化：实测 ≈持平（~1µs 量级，噪声 ±50%），已做的守卫/复用不再追加复杂度。
- listen/端口扫描/锁路径：非热路径（每进程一次），且含并行会话未提交改动，不碰。

## 文件清单

改动（运行时）：`src/index.mjs`（唯一；另删除一处死代码别名 `isLoopbackOrigin`，注释保留）。
新增（bench）：`bench/bench.mjs`、`bench/metrics_before.json`、`bench/metrics_after.json`、
`bench/metrics_after_rerun.json`、`bench/profile_run.json`（profile 轮产物）、本文件。
未触碰：package.json / dsh-suite.json（并行会话改动保持原样）、tuning.mjs、plugin-kit、根 package.json、dist/verification。

## 复现

```pwsh
cd layers/l1-drivers/capyclaw-service-host
node bench/bench.mjs bench/metrics_after.json
node --test --test-isolation=none test/*.test.mjs
```