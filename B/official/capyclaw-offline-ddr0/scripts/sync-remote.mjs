#!/usr/bin/env node
/**
 * 主站同步 CLI —— 手动把预装作品更新到上游最新版本（并预装新公开作品）。
 *
 * 与运行时 POST /api/local/sync 同一套 lib/sync.mjs 逻辑；离线优先，只在显式运行时出网。
 * 直连源站 IP（CDN 到期 512），SNI/Host=ddr0.com。令牌可选（公开读可空）。
 *
 * 用法：
 *   node scripts/sync-remote.mjs [--force] [--no-new] [--home <DSH_HOME>] [--mirror <dir>]
 *     --force    忽略版本门控强制重拉（仍 sha256 去重升版）
 *     --no-new   只更新已预装作品，不预装新公开作品
 *     --home     work-store 数据根（缺省 env DSH_HOME 或 ~/.dsh）
 *     --mirror   mirror 目录（缺省 插件包内 ./mirror）
 *   env：DSH_DDR0_SESSION（令牌）、DDR0_ORIGIN_IP、DDR0_ORIGIN_HOST
 *
 * 脚本直开 createWorkStore 句柄（V2-1 白名单：scripts/ 构建/运维工具，非运行时消费方）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorkStore } from '@capyclaw/work-store/src'
import { createRemoteClient } from '../lib/remote.mjs'
import { createSync } from '../lib/sync.mjs'

function argVal(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : null
}
const force = process.argv.includes('--force')
const includeNew = !process.argv.includes('--no-new')
const home = argVal('--home') || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const mirrorDir = argVal('--mirror') || fileURLToPath(new URL('../mirror', import.meta.url))

const log = {
  info: (m) => console.log(m),
  warn: (m) => console.warn(m),
  error: (m) => console.error(m),
}

async function main() {
  if (!fs.existsSync(path.join(mirrorDir, 'manifest.json'))) {
    console.error(`mirror 目录无 manifest：${mirrorDir}（先跑 capture-mirror.mjs 或指定 --mirror）`)
    process.exit(1)
  }
  const ws = createWorkStore({ env: { DSH_HOME: home } })
  try {
    const remote = createRemoteClient({
      originIp: process.env.DDR0_ORIGIN_IP,
      originHost: process.env.DDR0_ORIGIN_HOST,
      token: process.env.DSH_DDR0_SESSION || '',
      log,
    })
    const sync = createSync({ store: ws, remote, mirrorDir, log })
    console.log(`同步开始：源站 ${remote.originHost}（${remote.originIp}），令牌 ${remote.hasToken ? '有' : '无'}，mirror=${mirrorDir}`)
    const report = await sync.run({ force, includeNew })
    console.log('\n=== 同步报告 ===')
    console.log(`检查 ${report.checked} | 拉取 ${report.fetched} | 升版 ${report.updated} | 新装 ${report.seeded} | 跳过 ${report.skipped} | 失败 ${report.failed}`)
    if (report.error) console.log(`告警：${report.error}`)
    for (const d of report.details) {
      console.log(`  [${d.status}] ${d.id} ${d.name || ''}${d.version ? ` v${d.version}` : ''}${d.reason ? ` — ${d.reason}` : ''}`)
    }
    console.log(`台账 lastSyncAt=${report.lastSyncAt || '（未更新）'}`)
    process.exit(report.ok ? 0 : 2)
  } finally {
    try { ws.close() } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('同步失败：', err?.message || err)
  process.exit(1)
})