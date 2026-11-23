/**
 * @capyclaw/service-broker：中间件插件（cordis 入口）。
 *
 * 这是 dsh 进程内**唯一**允许存在的插件角色——它不承载任何业务，
 * 只做三件事：
 *   1. 按清单（config.manifest 指向 services.json）把各服务作为独立进程拉起；
 *   2. 向同进程提供 ctx.serviceBroker（list/start/stop/apply 控制面）；
 *   3. 可选：config.skills.url 指向技能服务时，提供 ctx.skillsHttp 瘦客户端
 *      （数据来自 HTTP）。技能的标准路径是 skillProvider@1 进程内注册 →
 *      DSH 原生 SkillRegistry（ctx.skills）；此 HTTP 路是 standalone 可选模式，
 *      默认不启用。服务名用 skillsHttp 而非 skills，避免遮蔽原生注册表
 *      （详见 lib/skills-client.mjs 头注释，P1-10 决策）。
 *
 * 生命周期：keepAlive 服务（默认）不随插件卸载停止——服务独立于 dsh；
 * config.stopOnUnload === true 时才随卸载全停。
 */
import { defineDriver } from '@capyclaw/foundation/abi'
import { ServiceEngine } from './engine.mjs'
import { createControlServer } from './control.mjs'
import { createSkillsClient } from './skills-client.mjs'
import { loadManifest } from './manifest.mjs'

export const { name, inject, apply } = defineDriver({
  name: 'service-broker',
  service: 'serviceBroker',
  async apply(ctx, config = {}) {
  const engine = new ServiceEngine({
    discoveryPath: config.discoveryPath,
    logDir: config.logDir,
    log: (msg) => console.log(`[service-broker] ${msg}`),
    defaultWaitMs: Number(config.waitMs) || 20000,
  })

  const api = {
    api: { name: 'serviceBroker', version: '1.0.0', capabilities: ['apply', 'start', 'stop', 'list', 'doctor'] },
    engine,
    discoveryPath: engine.discoveryPath,
    list: () => engine.list(),
    start: (spec, options) => engine.apply([{ op: 'up', service: spec }], options),
    stop: (id) => engine.stop(id),
    apply: (commands, options) => engine.apply(commands, options),
    doctor: (id) => engine.doctor(id),
  }
  const disposeService = ctx.provide('serviceBroker', api)

  // 技能瘦客户端（可选 standalone 模式，默认不启用）：list/get 形状与进程内
  // 注册表一致，数据源改为 HTTP 技能服务。服务名 skillsHttp——'skills' 归 DSH
  // 原生 SkillRegistry，provide('skills') 会遮蔽它并令 skillProvider@1 插件
  // 因缺 registerProvider 挂载失败（P1-10 决策，见 lib/skills-client.mjs）。
  let disposeSkills = null
  if (config.skills?.url) {
    const client = createSkillsClient(config.skills.url)
    disposeSkills = ctx.provide('skillsHttp', client)
    console.log(`[service-broker] skillsHttp ← ${config.skills.url}`)
  }

  // 开机清单：有清单就按 up 命令投递给自己（幂等，复用优先）
  //
  // 这里**故意不阻塞**插件加载：broker 的依赖（relay）是独立进程，等它可能耗到
  // 数十秒，而 dsh 的启动不该被一个慢服务拖住。代价是"服务就绪"与"消费者连接"
  // 之间存在竞态，因此：
  //   - 暴露 `ctx.serviceBroker.ready`：需要确定性的调用方可以 await；
  //   - 失败时打印可操作的一行，而不是静默；
  //   - MCP 客户端侧用足够的 reconnect 预算兜住（见 A/build/bridge-build.mjs）。
  const bootState = { done: false, ok: false, services: [], errors: [] }
  let retryTimer = null
  let disposed = false
  const bootPromise = (async () => {
    let services = []
    /* manifest 显式给定时只吃那一份；只给 discover 时合并本 profile 全部套件。 */
    const manifestRef = config.manifest ?? (config.discover ? 'auto' : undefined)
    try { services = loadManifest(manifestRef) } catch (err) {
      bootState.done = true
      bootState.errors = [{ id: 'manifest', error: err.message }]
      console.warn(`[service-broker] 清单加载失败: ${err.message}`)
      return bootState
    }
    if (!services.length) {
      bootState.done = true
      bootState.ok = true
      console.log('[service-broker] 无开机清单，待命（服务可经控制端点/ctx.serviceBroker 投递）')
      return bootState
    }
    try {
      const result = await engine.apply(services.map((service) => ({ op: 'up', service })))
      bootState.done = true
      bootState.services = result.services
      bootState.errors = result.errors
      bootState.ok = result.errors.length === 0
      for (const err of result.errors) console.warn(`[service-broker] ✗ ${err.id}: ${err.error}`)
      if (bootState.ok) {
        console.log(`[service-broker] 开机清单完成：${result.services.length} 个服务就绪`)
      } else {
        console.warn(`[service-broker] 开机清单部分失败：${result.services.length} 就绪 / ${result.errors.length} 失败；按退避重试`)
        retryFailed(services, new Set(result.errors.map((err) => err.id)))
      }
    } catch (err) {
      bootState.done = true
      bootState.errors = [{ id: 'boot', error: err.message }]
      console.warn(`[service-broker] 开机清单投递失败: ${err.message}`)
      retryFailed(services, new Set(services.map((service) => service.id)))
    }
    return bootState
  })()

  /**
   * 开机失败退避重试：一次性失败（端口刚被释放、上一个进程还在退出、
   * 磁盘/杀软偶发拦截）不该让服务整个会话都缺席。最多 6 次，3s 起步翻倍。
   */
  function retryFailed(all, failed, attempt = 0) {
    if (disposed || !failed.size || attempt >= 6) return
    const delay = Math.min(60000, 3000 * 2 ** attempt)
    retryTimer = setTimeout(async () => {
      retryTimer = null
      if (disposed) return
      const pending = all.filter((service) => failed.has(service.id))
      if (!pending.length) return
      try {
        const result = await engine.apply(pending.map((service) => ({ op: 'up', service })))
        for (const err of result.errors) console.warn(`[service-broker] ✗ 重试 ${err.id}: ${err.error}`)
        const still = new Set(result.errors.map((err) => err.id))
        if (still.size) retryFailed(all, still, attempt + 1)
        else console.log(`[service-broker] 开机重试成功：${pending.length} 个服务就绪`)
      } catch (err) {
        console.warn(`[service-broker] 开机重试失败: ${err.message}`)
        retryFailed(all, failed, attempt + 1)
      }
    }, delay)
    retryTimer.unref?.()
  }
  api.ready = bootPromise
  api.bootState = () => ({ ...bootState })

  /* 可选的有限等待：只有显式配置 awaitBootMs 才阻塞激活，且绝不会超过该值。
   * 给"必须等服务起来才继续"的宿主用；默认 0 = 不阻塞。 */
  const awaitBootMs = Number(config.awaitBootMs) || 0
  if (awaitBootMs > 0) {
    await Promise.race([
      bootPromise,
      new Promise((resolve) => {
        const timer = setTimeout(resolve, awaitBootMs)
        timer.unref?.()
      }),
    ])
  }

  // 可选控制端点（embedded 一般不需要；外部投递走 standalone 形态）
  let controlServer = null
  if (Number(config.controlPort) > 0) {
    controlServer = createControlServer(engine, {
      token: process.env.DSH_BROKER_TOKEN,
      manifestPath: config.manifest,
    })
    /* listen 是 async：端口冲突会变 rejected/error 事件。不接住就是未捕获异常，
     * 被 cordis 当 load failure 杀掉整个宿主（与 conductor 2026-11-19 事故同类）。
     * embedded 降级：控制面不可用但服务照常守护，绝不把端口冲突升级成宿主崩溃（P1-6）。 */
    controlServer.on('error', (err) => {
      console.error(`[service-broker] 控制端点启动失败（${err.code || err.message}）：控制面不可用，服务照常守护；端口冲突请调整 controlPort`)
    })
    controlServer.listen(Number(config.controlPort), '127.0.0.1', () => {
      console.log(`[service-broker] 控制端点 http://127.0.0.1:${config.controlPort}/control/*`)
      console.log(controlServer.brokerTokenFile
        ? `[service-broker] 控制面鉴权: 需要 x-broker-token，token 见 ${controlServer.brokerTokenFile}`
        : '[service-broker] 控制面鉴权: 需要 x-broker-token（来自环境变量）')
    })
  }

  engine.startGuard({
    /* 2s 一轮存活检查：进程/端口一死，2 秒内拉回来（"马上复活"）。 */
    intervalMs: Number(config.guardIntervalMs) || 2000,
    maxConsecutive: Number(config.guardMaxConsecutive) || 3,
    maxUnhealthy: Number(config.guardMaxUnhealthy) || 3,
    requireTools: config.guardRequireTools !== false,
    /* 健康+工具的深探按 15s 节流，避免频繁打 HTTP。 */
    probeEveryMs: Number(config.guardProbeEveryMs) || 15000,
  })

  return async () => {
    disposed = true
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
    if (controlServer) await new Promise((resolve) => controlServer.close(resolve))
    if (typeof disposeService === 'function') await disposeService()
    if (typeof disposeSkills === 'function') await disposeSkills()
    await engine.shutdown({ stopAll: config.stopOnUnload === true })
  }
  },
})
