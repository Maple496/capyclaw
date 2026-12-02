/**
 * UI 冒烟服务（非 node --test）：用 fixture maildir 起一个真实工作台页面，供人工/浏览器验证。
 *   HIMALAYA_BIN=... HIMALAYA_CONFIG=... node test/ui-smoke-server.mjs [port]
 */
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { createMailWorkbench } from '../lib/workbench.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const port = Number(process.argv[2] || 8799)
const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-ui-smoke-'))
const wb = createMailWorkbench({
  toolHost: createToolHost({}),
  serviceHost: createServiceHost({ hostDir }),
  config: { mountPath: '/', version: '0.1.0' },
})
await wb.app.listen({ port })
console.log(JSON.stringify({ url: wb.app.url, port }))
