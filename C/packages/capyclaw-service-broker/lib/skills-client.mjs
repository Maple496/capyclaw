/**
 * 技能瘦客户端：把「技能服务」的 HTTP 面适配成原 ctx.skills 的进程内形状。
 *
 * 技能内容（SKILL.md 正文）不再通过 ctx.skills.registerProvider 进程内注册，
 * 而是从独立技能服务拉取——dsh 进程里只剩这一个瘦适配层。
 * 服务端形状见 packages/capyclaw-skills-service（GET /skills、GET /skills/:name）。
 */
export function createSkillsClient(baseUrl) {
  const root = String(baseUrl || '').replace(/\/$/, '')
  return {
    api: { name: 'skills', version: '1.0.0', kind: 'thin-client' },
    async list(signal) {
      let res
      try {
        res = await fetch(`${root}/skills`, { signal: signal ?? AbortSignal.timeout(5000) })
      } catch (error) {
        throw new Error(`skills 服务不可达（${root}）：${error.message}`, { cause: error })
      }
      if (!res.ok) throw new Error(`skills list HTTP ${res.status}`)
      const body = await res.json()
      return Array.isArray(body?.skills) ? body.skills : []
    },
    async get(candidate, options = {}) {
      const name = typeof candidate === 'string' ? candidate : candidate?.name
      if (!name) throw new Error('skills get: 缺 name')
      let res
      try {
        res = await fetch(`${root}/skills/${encodeURIComponent(name)}`, {
          signal: options.signal ?? AbortSignal.timeout(10000),
        })
      } catch (error) {
        throw new Error(`skills 服务不可达（${root}）：${error.message}`, { cause: error })
      }
      /* 只有 404 才是「未知 skill」；500/503 是服务端故障，不能误导成名字写错。 */
      if (res.status === 404) throw new Error(`未知 skill ${name}（HTTP 404）`)
      if (!res.ok) throw new Error(`skills get ${name} 失败（HTTP ${res.status}，服务端错误）`)
      return res.json()
    },
  }
}
