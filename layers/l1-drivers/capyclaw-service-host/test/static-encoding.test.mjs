/**
 * service-host P2 静态路由回归：畸形百分号编码 → 400（原 decodeURIComponent
 * 未包 try/catch，URIError 一路冒成 500）。正常文件仍 200。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createServiceApp } from '../src/index.mjs'

test('静态路由：畸形 % 编码回 400，正常文件仍 200', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'service-host-static-'))
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'service-host-static-host-'))
  fs.writeFileSync(path.join(dir, 'index.html'), '<title>ok</title>')
  const app = createServiceApp({ id: 'static-demo', title: 'Static', version: '0.2.0', contractVersion: '1.0.0' })
  app.static('/', dir)
  const started = await app.listen({ port: 0, hostDir, lockFile: path.join(hostDir, 's.lock'), strictPort: true })
  const base = `http://127.0.0.1:${started.port}`
  try {
    const ok = await fetch(`${base}/index.html`)
    assert.equal(ok.status, 200)
    assert.equal(await ok.text(), '<title>ok</title>')
    for (const bad of ['/%zz', '/%E0%A4%A', '/%']) {
      const r = await fetch(base + bad)
      assert.equal(r.status, 400, `${bad} 应回 400`)
      await r.text()
    }
  } finally {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(hostDir, { recursive: true, force: true })
  }
})