// 2026-11-30（macOS）：capyclaw 自身刚更新到磁盘、进程仍在跑旧版本的那个窗口里，DSH 的 recompose
// 会先停 rows、再拒绝发布它无法 live 应用的 generation（restartReason 'package-moved'），然后把
// rows 原样恢复。此时 repair 仍逐项执行 → 两个 suite 全部 cold-stop-refused、客户端停在半组合状态
// （侧栏会话列表空白）。窗口内必须整体拒绝，一条结果说清「先退出重启」。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { restartBarrierResult, manualActionFor } from '../index.js'

test('重启屏障结果：restart-required，并带版本与「什么都没改」的指引', () => {
  const r = restartBarrierResult({ from: '0.14.31', to: '0.14.32' })
  assert.equal(r.application, 'restart-required')
  assert.equal(r.ok, false)
  assert.equal(r.error.code, 'restart-required')
  assert.equal(r.error.from, '0.14.31')
  assert.equal(r.error.to, '0.14.32')
  assert.match(r.error.diagnostic, /0\.14\.32/)
  assert.match(r.error.diagnostic, /0\.14\.31/)
  assert.match(r.error.diagnostic, /Nothing was changed/)
  assert.match(r.error.diagnostic, /Fully quit DSH/)
  // 面板要给出「重启」动作，而不是一个无从下手的原始错误
  assert.deepEqual(manualActionFor(r), { kind: 'restart', name: '@environment' })
})

test('缺版本信息也能给出可读指引，不输出 undefined', () => {
  const r = restartBarrierResult(null)
  assert.match(r.error.diagnostic, /a newer build/)
  assert.match(r.error.diagnostic, /the previous build/)
  assert.equal(r.error.from, null)
  assert.equal(r.error.to, null)
})

test('修复与应用两个入口都在改动任何东西之前装了屏障（结构契约）', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const bodyOf = (name) => {
    const start = src.indexOf(`export async function ${name}(`)
    assert.ok(start > 0, `${name} 必须存在`)
    const next = src.indexOf('\nexport ', start + 10)
    return src.slice(start, next > 0 ? next : src.length)
  }
  const repair = bodyOf('executeRepair')
  assert.match(repair, /restartBarrier\(ctx\)/, 'executeRepair 必须检查 self-update 待重启窗口')
  assert.match(repair, /restartBarrierResult\(/, 'executeRepair 必须把它变成一条 restart-required 结果')
  assert.ok(
    repair.indexOf('restartBarrier(ctx)') < repair.indexOf('restoreQuarantine('),
    '屏障必须在 quarantine 恢复、计划执行等任何改动之前',
  )
  const plan = bodyOf('executeEnvironmentPlan')
  assert.match(plan, /restartBarrier\(ctx\)/, 'executeEnvironmentPlan 必须检查 self-update 待重启窗口')
  assert.match(plan, /restartBarrierResult\(/, 'executeEnvironmentPlan 必须在执行前整体拒绝')
  assert.ok(
    plan.indexOf('restartBarrier(ctx)') < plan.indexOf('const versionOf'),
    '屏障必须在任何 install/enable 分支之前',
  )
})