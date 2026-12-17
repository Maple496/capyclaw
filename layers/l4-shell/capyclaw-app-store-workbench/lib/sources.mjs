/**
 * 信息源层（依赖倒置的核心 seam）。
 *
 * 商店核心（store.mjs）只依赖 CatalogSource / InstallBackend 两个接口，不依赖任何
 * 具体来源。内置 LocalDemoSource（离线 catalog.json）与 LocalDemoBackend（模拟安装）；
 * 后期接入 npm registry / 社区服务 / 任意 HTTP 目录时，实现同接口并 register 进来即可，
 * 商店核心与 UI 一行不改 —— 这就是「后期接入新信息源即变成实时更新的应用商店」。
 *
 * CatalogSource 接口：
 *   { id, title, kind: 'local'|'npm'|'http'|..., description,
 *     async listApps(): Promise<App[]>,          // 全量或增量快照
 *     async getApp(id): Promise<App|null>,
 *     async refresh?(): Promise<void>,           // 可选：拉取最新快照
 *     realtime?: boolean }                       // 是否支持推送/轮询实时刷新
 *
 * InstallBackend 接口：
 *   { id, title, kind: 'demo'|'local-path'|'npm'|...,
 *     canInstall(app): boolean,
 *     async install(app, { report }): Promise<InstallRecord>,   // report(stage, pct) 进度回调
 *     async uninstall(app, record): Promise<void> }
 *
 * App 形状见 lib/catalog.json：id/name/package/version/author/license/icon/color/
 * tagline/intro/tags/capabilities/tools/downloads/rating/updatedAt/community/install。
 * intro 是给 AI 读的能力简介（新任务判断「能否靠装这个插件解决」的依据）。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 源/后端注册表：商店核心经它取实现，配置决定启用哪些。 */
export function createRegistry() {
  const items = new Map()
  return {
    register(item) {
      if (!item || !item.id) throw new Error('[app-store] 注册项必须有 id')
      if (items.has(item.id)) throw new Error(`[app-store] 重复注册：${item.id}`)
      items.set(item.id, item)
      return item
    },
    get(id) { return items.get(id) || null },
    list() { return [...items.values()] },
    has(id) { return items.has(id) },
  }
}

/** 内置离线信息源：读包内 lib/catalog.json（静态内容随 lib/ 进产物；拼装器按约定剔除 data/ 运行时状态）；refresh 重读文件（改文件即更新目录）。 */
export function createLocalDemoSource({ catalogPath } = {}) {
  const file = catalogPath || path.join(HERE, 'catalog.json')
  let cache = null
  async function load() {
    const raw = await fs.readFile(file, 'utf8')
    cache = JSON.parse(raw)
    return cache
  }
  return {
    id: 'local-demo',
    title: '本地演示目录',
    kind: 'local',
    realtime: false,
    description: '内置离线快照，不联网；refresh 重读 catalog.json。',
    async listApps() {
      const data = cache || (await load())
      return data.apps.map((app) => ({ ...app, sourceId: 'local-demo' }))
    },
    async getApp(id) {
      const apps = await this.listApps()
      return apps.find((app) => app.id === id) || null
    },
    async refresh() { await load() },
    meta() { return cache ? cache.source : null },
  }
}

/**
 * 内置模拟安装后端（本地 demo，不联网、不动主系统）：
 * 按阶段 report 进度，落一条安装记录。真实后端（local-path / npm）实现同接口替换即可。
 */
export function createLocalDemoBackend({ stageDelayMs = 260 } = {}) {
  const STAGES = ['解析套件清单', '下载包（本地模拟）', '链接框架成员', '注册工作台表面', '激活路由与技能']
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  return {
    id: 'local-demo',
    title: '本地模拟安装',
    kind: 'demo',
    canInstall(app) { return !app?.install?.backend || app.install.backend === 'local-demo' },
    async install(app, { report = () => {} } = {}) {
      for (let i = 0; i < STAGES.length; i += 1) {
        report(STAGES[i], Math.round(((i + 1) / (STAGES.length + 1)) * 100))
        await wait(stageDelayMs)
      }
      report('完成', 100)
      return {
        appId: app.id,
        version: app.version,
        backend: 'local-demo',
        simulated: true,
        installedAt: new Date().toISOString(),
      }
    },
    async uninstall() { /* 模拟后端无副作用可清理 */ },
  }
}

/**
 * 预留的真实后端占位（不注册、仅声明接口形状）：接 npm 时实现 canInstall/install/uninstall，
 * install 内走 plugin_manager / npm pack + profile patch 的真实链路。
 */
export const NPM_BACKEND_CONTRACT = {
  id: 'npm',
  title: 'npm  registry 安装',
  kind: 'npm',
  canInstall: '(app) => boolean',
  install: '(app, { report }) => Promise<InstallRecord>',
  uninstall: '(app, record) => Promise<void>',
}
