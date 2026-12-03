import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../artifacts/suites/browser/package/node_modules/@capyclaw/browser-workbench')
const mod = await import(pathToFileURL(path.join(dir, 'plugin.mjs')).href)

const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'act-'))
const ctx = {
  reflect: { get: () => null },
  get: () => null,
  webServer: null,
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  on() {},
  effect() {},
}
try {
  await mod.apply(ctx, { hostDir, mountPath: '/capyclaw/browser', port: 0 })
  console.log('apply ok')
} catch (err) {
  console.error('APPLY FAILED:', err && err.message)
  console.error(err && err.stack)
}
