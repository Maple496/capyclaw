/**
 * Phase1 最小闭环验证（docs/suite-interop-standard.md §D 的本地可验证段）：
 *   ppt renderDeckToPptx → registerBytesArtifact(work-store + 真实 file asset store)
 *   → materializeArtifact → dev browser engine.upload → 页面真收到 pptx 字节
 * 全程引用交接：套件之间只传 artifactId/assetRef，字节只在两端物化。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve('.')
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href)
const { createWorkStore } = await imp('C/packages/capyclaw-work-store/src/index.mjs')
const { registerBytesArtifact, materializeArtifact } = await imp('C/packages/capyclaw-work-store/src/interop.mjs')
const { createFileAssetStore } = await imp('C/packages/capyclaw-asset-service/src/index.mjs')
const { renderDeckToPptx } = await imp('A/projects/ppt/src/mcp/tools/domains/pptx-export.mjs')
const { createBrowserEngine } = await imp('A/projects/browser/src/mcp/engine.mjs')
const browserRequire = createRequire(path.join(ROOT, 'A/projects/browser/package.json'))
const playwright = browserRequire('playwright')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'interop-loop-'))
const store = createWorkStore({ dir: path.join(tmp, 'works') })
const assets = createFileAssetStore({ dir: path.join(tmp, 'assets') })

/* 1. ppt 生产端：真实渲染一份 pptx */
const deck = {
  title: '互联闭环演示',
  slides: [{
    background: { type: 'solid', color: '#ffffff' },
    elements: [{ type: 'text', content: '<p>一句话到上线：套件互联最小闭环</p>', left: 80, top: 200, width: 800, height: 120 }],
  }],
}
const { buffer, stats } = await renderDeckToPptx(deck)
assert.ok(buffer.length > 1000, 'pptx 字节非空')
assert.equal(stats.slides, 1)

/* 2. 信封注册：字节进 blob 仓，套件间只留引用 */
const work = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 'loop', title: '闭环演示' })
const envelope = await registerBytesArtifact(store, assets.put, buffer, {
  type: 'pptx', title: '闭环演示.pptx', producer: 'ppt_export_pptx', producerSuite: 'ppt',
  workId: work.id, sessionId: 'loop',
})
assert.equal(envelope.type, 'pptx')
assert.match(envelope.assetRef, /^@asset\/[a-f0-9]{64}$/)
const resolved = store.resolveArtifact(envelope.artifactId, 'http://127.0.0.1:14502')
assert.ok(resolved.url.startsWith('http://127.0.0.1:14502/assets/'), '引用可展开为 URL')
assert.equal(resolved.assetRef, envelope.assetRef, '规范引用保持不变')

/* 3. browser 消费端：物化到本机路径（browser 不知道信封存在） */
const { path: filePath, envelope: env2 } = await materializeArtifact(store, assets.get, envelope.artifactId, {
  dir: path.join(tmp, 'out'), name: '闭环演示.pptx',
})
assert.equal(env2.artifactId, envelope.artifactId)
assert.ok(Buffer.compare(fs.readFileSync(filePath), buffer) === 0, '物化字节与生产端一致')

/* 4. 真浏览器上传：页面收到真实 pptx */
const html = `<!doctype html><meta charset="utf-8"><input type="file" id="f"><div id="out"></div><script>
document.getElementById('f').addEventListener('change', (e) => {
  const f = e.target.files[0]
  document.getElementById('out').textContent = f ? f.name + ':' + f.size : '(empty)'
})</script>`
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html) })
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const engine = await createBrowserEngine({
  hostDir: path.join(tmp, 'host'), playwright,
  config: { headless: true, allowEvaluate: true, idleTimeoutMs: 0, restoreTabs: false, reapOrphans: false },
})
try {
  await engine.navigate({ url: `http://127.0.0.1:${server.address().port}/` })
  const up = await engine.upload({ selector: '#f', files: [filePath] })
  assert.equal(up.count, 1)
  const out = await engine.evaluate({ script: 'document.getElementById("out").textContent' })
  assert.equal(out.result, `闭环演示.pptx:${buffer.length}`, '页面收到的文件名与字节数 = 生产端 pptx')
  console.log(`CLOSED-LOOP PASS: pptx(${buffer.length}B) → 信封 ${envelope.artifactId} → 物化 → 浏览器上传，全程引用交接`)
} finally {
  await engine.close()
  server.close()
  store.close()
  fs.rmSync(tmp, { recursive: true, force: true })
}
