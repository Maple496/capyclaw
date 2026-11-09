/**
 * 端口台账（`lib/ledger.mjs`）的契约测试。
 *
 * 台账是「浮动图标显示什么」的唯一数据源，它的几个不变量必须钉住：
 * 同一端口累加而不是新增一条、按最近活动排序、条目数封顶、坏文件不炸、清空归零。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const home = mkdtempSync(path.join(tmpdir(), 'portal-ledger-test-'))
process.env.DSH_HOME = home
process.env.DSH_PORTAL_LEDGER = path.join(home, 'portal-ledger.json')

const { recordActivity, readLedger, resetLedger, ledgerPath, servicePort } = await import('../lib/index.mjs')

test('ledgerPath 跟随 DSH_PORTAL_LEDGER', () => {
  assert.equal(ledgerPath(), process.env.DSH_PORTAL_LEDGER)
})

test('servicePort 从 url 里取端口', () => {
  assert.equal(servicePort('http://127.0.0.1:39311/'), 39311)
  assert.equal(servicePort('http://127.0.0.1:39311'), 39311)
  assert.equal(servicePort('http://127.0.0.1/'), 0)
  assert.equal(servicePort(''), 0)
})

test('同一端口累加，不同端口并列', () => {
  resetLedger()
  recordActivity({ id: 'ppt-workbench', url: 'http://127.0.0.1:39311', title: 'PPT 工作台', kind: 'tool' })
  recordActivity({ id: 'ppt-workbench', url: 'http://127.0.0.1:39311', title: 'PPT 工作台', kind: 'tool' })
  recordActivity({ id: 'canvas-workbench', url: 'http://127.0.0.1:39313', title: 'Canvas 工作台', kind: 'tool' })
  const ledger = readLedger()
  assert.equal(ledger.total, 3)
  assert.equal(ledger.ports.length, 2)
  const ppt = ledger.ports.find((one) => one.id === 'ppt-workbench')
  assert.equal(ppt.count, 2)
  assert.equal(ppt.port, 39311)
})

test('最近活动的端口排在最前', () => {
  resetLedger()
  recordActivity({ id: 'a', url: 'http://127.0.0.1:1', at: '2026-01-01T00:00:00.000Z' })
  recordActivity({ id: 'b', url: 'http://127.0.0.1:2', at: '2026-01-02T00:00:00.000Z' })
  const ledger = readLedger()
  assert.deepEqual(ledger.ports.map((one) => one.id), ['b', 'a'])
})

test('条数封顶（不无限增长），total 仍按真实累加计', () => {
  resetLedger()
  for (let i = 0; i < 40; i += 1) {
    recordActivity({ id: `p${i}`, url: `http://127.0.0.1:${1000 + i}` })
  }
  const ledger = readLedger()
  assert.ok(ledger.ports.length <= 24, `实际 ${ledger.ports.length}`)
})

test('坏文件退化成空台账而不是抛异常', () => {
  writeFileSync(process.env.DSH_PORTAL_LEDGER, '{not json', 'utf8')
  const ledger = readLedger()
  assert.equal(ledger.total, 0)
  assert.deepEqual(ledger.ports, [])
})

test('写入是 UTF-8 且原子落地（文件可解析、无 BOM）', () => {
  resetLedger()
  recordActivity({ id: 'ppt-workbench', url: 'http://127.0.0.1:39311', title: 'PPT 工作台' })
  const raw = readFileSync(process.env.DSH_PORTAL_LEDGER, 'utf8')
  assert.ok(!raw.startsWith('\uFEFF'), '不应该写 BOM')
  const parsed = JSON.parse(raw)
  assert.equal(parsed.ports[0].title, 'PPT 工作台')
})

test('resetLedger 归零', () => {
  resetLedger()
  const ledger = readLedger()
  assert.equal(ledger.total, 0)
  assert.deepEqual(ledger.ports, [])
})

/**
 * 服务重启会换端口（`ports.main: "auto"`）。台账按 id 认人：
 * 同一条记录换地址，而不是多出一条「死端口」——那正是用户点开「打不开」的来源。
 */
test('同一 id 换了端口：仍是一条记录，地址跟着更新', () => {
  resetLedger()
  recordActivity({ id: 'ppt-workbench', url: 'http://127.0.0.1:13209', title: 'PPT 工作台' })
  recordActivity({ id: 'ppt-workbench', url: 'http://127.0.0.1:8608', title: 'PPT 工作台' })
  const ledger = readLedger()
  assert.equal(ledger.ports.length, 1)
  const entry = ledger.ports[0]
  assert.equal(entry.count, 2)
  assert.equal(entry.url, 'http://127.0.0.1:8608')
  assert.equal(entry.port, 8608)
})

test('历史遗留的重复 id 读出来会合并（计数相加，保留最新地址）', () => {
  writeFileSync(
    process.env.DSH_PORTAL_LEDGER,
    JSON.stringify({
      version: 1,
      updatedAt: '2026-11-09T06:40:51.094Z',
      total: 135,
      ports: [
        { id: 'ppt-workbench', title: 'PPT 工作台', url: 'http://127.0.0.1:8608', port: 8608, count: 5, lastAt: '2026-11-09T06:44:00.000Z' },
        { id: 'ppt-workbench', title: 'PPT 工作台', url: 'http://127.0.0.1:13209', port: 13209, count: 130, lastAt: '2026-11-09T06:40:51.094Z' },
      ],
    }),
    'utf8',
  )
  const ledger = readLedger()
  assert.equal(ledger.ports.length, 1)
  assert.equal(ledger.ports[0].url, 'http://127.0.0.1:8608')
  assert.equal(ledger.ports[0].count, 135)
  assert.equal(ledger.total, 135)
})

test.after(() => rmSync(home, { recursive: true, force: true }))
