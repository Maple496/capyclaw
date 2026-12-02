/**
 * 协同通道的「唯一实现」守卫。
 *
 * 背景（2026-11-27）：跨插件的协同只有三条腿——
 *   1. 能力探测：os.caps 宣告「我这一侧有什么」（基础设施负责，应用只消费）；
 *   2. 产物交接：os.files（file-center）以 @file/<id> 传递字节，不传路径；
 *   3. 服务解析：getService 跨 Cordis 隔离分支取到活着的服务实例。
 *
 * 第 3 条曾被复制成三份（foundation / suite-kit / tool-host），副本都写成
 * `ctx.reflect.get ?? ctx[name]`，不认识隔离分支：服务在别的隔离层 provide 时两路皆空，
 * 于是出现「服务明明活着、消费者却报缺席」（mail 的 fileCenter:false 即此症）。
 * 本文件锁死两件事：getService 的行为契约，以及仓库里不得再长出第二份实现。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findServiceByStore, getService } from '../lib/ctx-service.mjs'
import { detectDshCapabilities } from '../lib/host/caps.mjs'
import { createDshHost } from '../lib/host/dsh.mjs'
import { assertHostContract, HOST_SERVICE_CONTRACT } from '../lib/host/contract.mjs'

/** 构造只把服务放在「别的隔离分支」里的 ctx：ctx.get / ctx[name] 一律取不到。 */
function isolatedCtx(services) {
  const store = {}
  for (const [name, value] of Object.entries(services)) store[Symbol(name)] = { name, value }
  return { get: () => undefined, root: { store } }
}

const FILE_SURFACE = { put() {}, get() {}, materialize() {} }

test('getService 跨隔离：服务只活在别的隔离分支时仍能取到实例', () => {
  const ctx = isolatedCtx({ fileCenter: FILE_SURFACE })
  assert.equal(ctx.get('fileCenter'), undefined, '前置：常规 get 取不到（这正是旧副本的盲区）')
  assert.equal(ctx.fileCenter, undefined)
  assert.equal(findServiceByStore(ctx, 'fileCenter'), FILE_SURFACE)
  assert.equal(getService(ctx, 'fileCenter'), FILE_SURFACE)
})

test('getService 先走 ctx.get，缺席时安静返回 undefined（不抛）', () => {
  const service = {}
  assert.equal(getService({ get: (name) => (name === 'tools' ? service : undefined) }, 'tools'), service)
  assert.equal(getService({}, 'absent'), undefined)
  assert.equal(getService(null, 'absent'), undefined)
  assert.equal(getService({ get() { throw new Error('without inject') } }, 'absent'), undefined)
})

test('os.files：file-center 面齐备才 advertise，缺方法/缺席都不 advertise', () => {
  assert.equal(detectDshCapabilities(isolatedCtx({ fileCenter: FILE_SURFACE }))['os.files'], '1.0.0')
  assert.equal(detectDshCapabilities(isolatedCtx({ fileCenter: { put() {}, get() {} } }))['os.files'], undefined)
  assert.equal(detectDshCapabilities(isolatedCtx({}))['os.files'], undefined)
})

test('os.files 进入 Host v1 契约：advertise 时 files() 必须交出完整服务', () => {
  assert.deepEqual(HOST_SERVICE_CONTRACT['os.files'], ['files', ['put', 'get', 'materialize']])
  const host = createDshHost(isolatedCtx({ fileCenter: FILE_SURFACE }))
  assert.equal(host.files(), FILE_SURFACE)
  assert.equal(assertHostContract(host), host)

  // 服务面残缺 ⇒ 不 advertise ⇒ 契约校验按「缺席」处理，不因能力缺失而炸
  const broken = createDshHost(isolatedCtx({ fileCenter: { put() {} } }))
  assert.equal(broken.capabilities()['os.files'], undefined)
  assert.equal(assertHostContract(broken), broken)
})

test('结构守卫：全仓只有 getService 一份服务解析实现', () => {
  const packagesRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const OWNER = 'capyclaw-foundation'
  // 反射式探测与跨隔离查找只允许出现在基石层。
  const BANNED = [/\breflect\?\.get\?\.\(/, /\breflect\.get\(/, /\bfindServiceByStore\b/]

  const walk = (dir, out = []) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        walk(full, out)
      } else if (entry.name.endsWith('.mjs')) {
        out.push(full)
      }
    }
    return out
  }

  const offenders = []
  for (const pkg of fs.readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!pkg.isDirectory() || pkg.name === OWNER) continue
    const dirs = ['src', 'lib']
      .map((sub) => path.join(packagesRoot, pkg.name, sub))
      .filter((dir) => fs.existsSync(dir))
    for (const file of dirs.flatMap((dir) => walk(dir))) {
      const source = fs.readFileSync(file, 'utf8')
      const lines = source.split('\n')
      lines.forEach((line, index) => {
        if (BANNED.some((pattern) => pattern.test(line))) {
          offenders.push(`${pkg.name}/${path.basename(file)}:${index + 1}  ${line.trim()}`)
        }
      })
    }
  }

  assert.deepEqual(offenders, [], `第二份服务解析实现出现了，请改为 import { getService } from '@capyclaw/foundation/service'：\n${offenders.join('\n')}`)
})