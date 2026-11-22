/**
 * 前端查询面：把 work-store 的目录/版本/文档暴露成 HTTP，供后期的本地作品浏览界面调用。
 * 只读为主（浏览），写操作走服务 API；额外给一个 rollback 便利口。
 *
 *   GET  <base>/works                 列表（suite/kind/session/status/tag/q/sort/limit/offset）
 *   GET  <base>/works/stats           分类统计（仪表盘）
 *   GET  <base>/works/<id>            单个作品（目录元数据 + 当前状态摘要）
 *   GET  <base>/works/<id>/document   当前领域文档（?key=deck）
 *   GET  <base>/works/<id>/versions   版本列表
 *   GET  <base>/works/<id>/version/<n> 某版本快照
 *   GET  <base>/works/<id>/assets     引用的 blob 清单
 *   POST <base>/works/<id>/rollback   { version } 回滚
 *
 * 与 asset-service 一样返回裸 handler(req,res,u)，由宿主的 prefix 路由挂载。
 */
import { send, readBody } from '@capyclaw/plugin-kit/service/http'

export function createWorkRoutes({ store, basePath = '/works' }) {
  if (!store) throw new Error('createWorkRoutes 需要 store')
  const base = String(basePath).replace(/\/$/, '')

  return async function workRoutes(req, res, u) {
    const p = u.pathname
    if (!p.startsWith(base)) return false

    try {
      if (req.method === 'GET' && p === `${base}/works`) {
        const q = u.searchParams
        const result = store.listWorks({
          suite: q.get('suite') || undefined,
          kind: q.get('kind') || undefined,
          sessionId: q.get('session') ?? undefined,
          status: q.has('status') ? Number(q.get('status')) : undefined,
          tag: q.get('tag') || undefined,
          query: q.get('q') || undefined,
          sort: q.get('sort') || undefined,
          limit: q.get('limit') ? Number(q.get('limit')) : undefined,
          offset: q.get('offset') ? Number(q.get('offset')) : undefined,
          includeDeleted: q.get('deleted') === '1',
        })
        send(req, res, 200, result)
        return true
      }

      if (req.method === 'GET' && p === `${base}/works/stats`) {
        send(req, res, 200, store.stats())
        return true
      }

      /* ---- 产物信封查询面（workStore.artifacts，docs/suite-interop-standard.md §B） ---- */
      if (req.method === 'GET' && p === `${base}/artifacts`) {
        const q = u.searchParams
        send(req, res, 200, store.listArtifacts({
          workId: q.get('work') || undefined,
          sessionId: q.get('session') ?? undefined,
          type: q.get('type') || undefined,
          producer: q.get('producer') || undefined,
          producerSuite: q.get('suite') || undefined,
          query: q.get('q') || undefined,
          sort: q.get('sort') || undefined,
          limit: q.get('limit') ? Number(q.get('limit')) : undefined,
          offset: q.get('offset') ? Number(q.get('offset')) : undefined,
          includeDeleted: q.get('deleted') === '1',
        }))
        return true
      }
      if (req.method === 'GET' && p.startsWith(`${base}/artifacts/`)) {
        const restA = p.slice(`${base}/artifacts/`.length)
        const [aid, ...atail] = restA.split('/')
        const artifactId = decodeURIComponent(aid)
        if (atail[0] === 'chain') {
          send(req, res, 200, { artifactId, chain: store.artifactChain(artifactId) })
          return true
        }
        const env = store.getArtifact(artifactId)
        if (!env) { send(req, res, 404, { error: 'artifact not found' }); return true }
        const urlBase = u.searchParams.get('base')
        send(req, res, 200, urlBase ? store.resolveArtifact(artifactId, urlBase) : env)
        return true
      }

      const rest = p.slice(`${base}/works/`.length)
      if (!p.startsWith(`${base}/works/`) || !rest) return false
      const [id, ...tail] = rest.split('/')
      const workId = decodeURIComponent(id)

      if (req.method === 'GET' && tail.length === 0) {
        const work = store.getWork(workId)
        if (!work) { send(req, res, 404, { error: 'work not found' }); return true }
        const state = store.readState(workId)
        send(req, res, 200, { work, hasState: state != null, seq: state?.seq | 0, assets: store.listAssets(workId) })
        return true
      }

      if (req.method === 'GET' && tail[0] === 'document') {
        const key = u.searchParams.get('key') || undefined
        const doc = store.getDocument(workId, key)
        if (doc == null) { send(req, res, 404, { error: 'document not found' }); return true }
        send(req, res, 200, { workId, key: key || null, document: doc })
        return true
      }

      if (req.method === 'GET' && tail[0] === 'versions') {
        send(req, res, 200, { workId, versions: store.listVersions(workId) })
        return true
      }

      if (req.method === 'GET' && tail[0] === 'version' && tail[1]) {
        const v = store.getVersion(workId, Number(tail[1]))
        if (!v) { send(req, res, 404, { error: 'version not found' }); return true }
        send(req, res, 200, v)
        return true
      }

      if (req.method === 'GET' && tail[0] === 'assets') {
        send(req, res, 200, { workId, assets: store.listAssets(workId) })
        return true
      }

      if (req.method === 'POST' && tail[0] === 'rollback') {
        const body = await readBody(req, 64 * 1024)
        const version = Number(body?.version)
        if (!Number.isInteger(version)) { send(req, res, 400, { error: '缺少 version' }); return true }
        const work = store.rollback(workId, version)
        send(req, res, 200, { work })
        return true
      }

      return false
    } catch (error) {
      send(req, res, 500, { error: String(error?.message || error) })
      return true
    }
  }
}
