/** 展示墙静态页（白名单路由，杜绝路径穿越）。 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { WALL_FILES } from '../constants.mjs'

export function createWorkbenchRoutes({ packageDir }) {
  const uiDir = path.join(packageDir, 'ui')
  return [
    async (req, res, u) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return false
      const entry = WALL_FILES[u.pathname]
      if (!entry) return false
      try {
        const content = await readFile(path.join(uiDir, entry[0]))
        res.writeHead(200, {
          'content-type': entry[1],
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(req.method === 'HEAD' ? undefined : content)
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('Not found')
      }
      return true
    },
  ]
}