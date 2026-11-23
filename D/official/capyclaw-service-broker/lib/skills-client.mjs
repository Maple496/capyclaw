/**
 * 技能瘦客户端：把独立技能服务的 HTTP 面适配成进程内形状（list/get）。
 *
 * 定位（P1-10 决策）：技能的标准路径是 skillProvider@1 进程内注册 →
 * DSH 原生 SkillRegistry（ctx.skills）；本客户端只在显式配置 skills.url 的
 * standalone 模式下启用，默认不启用。
 *
 * 服务名刻意叫 **skillsHttp** 而不是 skills：'skills' 是 DSH 原生 SkillRegistry
 * 的服务名（foundation 经 getService(ctx,'skills') 取用，skillProvider@1 靠它的
 * registerProvider 挂载）。若本客户端 provide('skills') 会遮蔽原生注册表，且瘦
 * 客户端没有 registerProvider，全部 skillProvider@1 插件将 E_CAP_MISSING 挂载
 * 失败。改名后原生 ctx.skills 永不被遮蔽，两条路可共存。
 *
 * 服务端形状见 C/packages/capyclaw-skills-service（GET /skills、GET /skills/:name）。
 */
export function createSkillsClient(baseUrl) {
  const root = String(baseUrl || '').replace(/\/$/, '')
  return {
    api: { name: 'skillsHttp', version: '1.0.0', kind: 'thin-client' },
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
