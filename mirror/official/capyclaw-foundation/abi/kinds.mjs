/**
 * 接口种类表：定义「插件可以是什么」。
 *
 * 一条记录 = 一种插件形状。应用插件不写装配代码，只产出这里的描述符；
 * 生命周期、注册、健康检查、日志包裹由内核的适配器统一完成。
 *
 * 版本规则：
 * - 主版本写在 kind 后缀里（`skill-provider@1`），主版本不同就是不同接口；
 * - 次版本只做增量字段，内核按主版本注册适配器；
 * - 破坏性变更 = 新 kind（@2）+ 旧 kind 至少并存一个大版本。
 */

import { CONTROL_MODES } from './control-mode.mjs'

const nonEmpty = { type: 'string', minLength: 1 }
const kebab = { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' }
/* controlMode 词表只在 control-mode.mjs 定义；入口写了词表外的值在 mount 期即 E_SCHEMA。 */
const controlModeSchema = { type: 'string', enum: [...CONTROL_MODES] }

export const ABI_MAJOR = 1

export const INTERFACE_KINDS = Object.freeze({
  'skill-provider@1': Object.freeze({
    kind: 'skill-provider@1',
    major: 1,
    title: '技能提供者',
    summary: '把一个 SKILL.md 目录注册进 dsh skills 服务，可选附带契约快照与契约注记。',
    unique: false,
    schema: Object.freeze({
      type: 'object',
      required: ['skill'],
      additionalProperties: false,
      properties: {
        name: kebab,
        skill: nonEmpty,
        contract: nonEmpty,
        rank: { type: 'number', min: 0, max: 1000 },
        note: { type: 'function' },
      },
    }),
  }),

  'tool-provider@1': Object.freeze({
    kind: 'tool-provider@1',
    major: 1,
    title: '工具提供者',
    summary: '声明一组工具并注册到工具面（注册表 / MCP 壳 / 能力报告）。',
    unique: false,
    schema: Object.freeze({
      type: 'object',
      required: ['provide'],
      additionalProperties: false,
      properties: {
        namespace: kebab,
        prefixNamespace: { type: 'boolean' },
        provide: { type: 'function' },
        instructions: nonEmpty,
        capabilities: { type: 'object' },
      },
    }),
    /* namespace 是「注册时给工具名加的前缀」，prefixNamespace:false 表示工具名已自带前缀、
     * 适配器不会再套命名空间（见 lib/adapters/tool-provider.mjs 的
     * `namespace = prefixNamespace === false ? '' : impl.namespace`）——此时 namespace 无意义。
     * schema 表达不了这种条件依赖，放在 extra 里校验，避免逼插件写一个用不到的字段。 */
    extra(impl, errors) {
      if (impl.prefixNamespace !== false && !impl.namespace) {
        errors.push('$.namespace 必填（除非 prefixNamespace:false）')
      }
    },
  }),

  'native-tools@1': Object.freeze({
    kind: 'native-tools@1',
    major: 1,
    title: '原生工具提供者',
    summary: '把一组 DSH 原生工具（ctx.tools.register）注册进宿主；tool-provider@1 面向 MCP/工具面注册表，二者不要混用。',
    unique: false,
    schema: Object.freeze({
      type: 'object',
      required: ['provide'],
      additionalProperties: false,
      properties: {
        /* 返回工具数组或 { tools }；每项必须是 DSH 原生工具定义（name/description/parameters/handler 等）。 */
        provide: { type: 'function' },
        start: { type: 'function' },
        stop: { type: 'function' },
      },
    }),
  }),

  'runtime-driver@1': Object.freeze({
    kind: 'runtime-driver@1',
    major: 1,
    title: '运行时驱动',
    summary: '一个长驻进程的启动、就绪、健康与回收；端口由内核分配，应用不自己 spawn。',
    unique: true,
    uniqueBy: 'id',
    schema: Object.freeze({
      type: 'object',
      required: ['id', 'entry'],
      additionalProperties: false,
      properties: {
        id: kebab,
        entry: nonEmpty,
        when: { type: 'function' },
        args: { type: 'array', items: { type: 'string' } },
        port: { type: ['number', 'string', 'function'] },
        portArg: nonEmpty,
        dir: nonEmpty,
        env: { type: 'function' },
        health: {
          type: 'object',
          required: ['path'],
          additionalProperties: false,
          properties: {
            path: nonEmpty,
            expect: { type: 'object' },
            timeoutMs: { type: 'number', min: 1 },
          },
        },
        restart: {
          type: 'object',
          additionalProperties: false,
          properties: {
            max: { type: 'integer', min: 0 },
            backoffMs: { type: 'number', min: 0 },
          },
        },
      },
    }),
  }),

  'http-router@1': Object.freeze({
    kind: 'http-router@1',
    major: 1,
    title: '路由挂载者',
    summary: '把一组 HTTP 路由挂到内核的共享宿主上，前缀冲突由内核检测。',
    unique: false,
    schema: Object.freeze({
      type: 'object',
      required: ['mount', 'routes'],
      additionalProperties: false,
      properties: {
        mount: { type: 'string', pattern: '^/' },
        routes: { type: 'function' },
        host: { type: 'string', enum: ['shared', 'own'] },
      },
    }),
  }),

  'ui-panel@1': Object.freeze({
    kind: 'ui-panel@1',
    major: 1,
    title: '界面面板',
    summary: '把静态资源目录挂到挂载点，缓存头与 404 兜底由内核处理。',
    unique: false,
    schema: Object.freeze({
      type: 'object',
      required: ['mount', 'root'],
      additionalProperties: false,
      properties: {
        mount: { type: 'string', pattern: '^/' },
        root: nonEmpty,
        index: nonEmpty,
        cache: { type: 'string', enum: ['no-store', 'revalidate', 'immutable'] },
      },
    }),
  }),

  'lifecycle-hook@1': Object.freeze({
    kind: 'lifecycle-hook@1',
    major: 1,
    title: '生命周期钩子',
    summary: '在安装 / 启动 / 停止 / 升级四个时点插入行为，时序与幂等由内核保证。',
    unique: false,
    schema: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: {
        onInstall: { type: 'function' },
        onStart: { type: 'function' },
        onStop: { type: 'function' },
        onUpgrade: { type: 'function' },
      },
    }),
    /** schema 表达不了「至少一个钩子」，用额外校验补。 */
    extra(impl, errors) {
      const hooks = ['onInstall', 'onStart', 'onStop', 'onUpgrade'].filter((key) => typeof impl[key] === 'function')
      if (!hooks.length) errors.push('$ 至少需要实现一个钩子（onInstall/onStart/onStop/onUpgrade）')
    },
  }),

  'host-event@1': Object.freeze({
    kind: 'host-event@1',
    major: 1,
    title: '宿主事件订阅',
    summary: '订阅宿主生命周期/界面注入事件；适配器负责在插件自己的 ctx 上注册与注销。',
    unique: false,
    schema: Object.freeze({
      type: 'object',
      required: ['event', 'handler'],
      additionalProperties: false,
      properties: {
        event: nonEmpty,
        handler: { type: 'function' },
      },
    }),
  }),

  'client-panel@1': Object.freeze({
    kind: 'client-panel@1',
    major: 1,
    title: '客户端面板',
    summary: '声明页面开机全局变量与可选静态目录；适配器负责 webserver/index-inject 注入与静态挂载。',
    unique: false,
    schema: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: {
        mount: { type: 'string', pattern: '^/' },
        root: nonEmpty,
        index: nonEmpty,
        prepare: { type: 'function' },
        bootGlobals: { type: 'function' },
      },
    }),
    extra(impl, errors) {
      if (!impl.root && !impl.prepare && !impl.bootGlobals) {
        errors.push('$ 至少需要 root / prepare / bootGlobals 之一')
      }
      if (impl.root && !impl.mount) errors.push('$ 提供 root 时必须同时提供 mount')
    },
  }),

  'own-server@1': Object.freeze({
    kind: 'own-server@1',
    major: 1,
    title: '自有 HTTP 面',
    summary: '宿主有网页端口时挂到该端口的前缀下（不新起端口），否则由 service-host 托管独立 loopback origin；需要多条宿主顶层前缀时用 mounts。',
    unique: true,
    uniqueBy: 'id',
    schema: Object.freeze({
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: {
        id: kebab,
        mount: { type: 'string', pattern: '^/' },
        port: { type: ['number', 'string', 'function'] },
        host: nonEmpty,
        handler: { type: 'function' },
        /** 多前缀形态：每条前缀一条 handler，只能嵌入宿主网页端口（无独立 origin）。 */
        mounts: {
          type: 'array',
          items: {
            type: 'object',
            required: ['path', 'handler'],
            additionalProperties: false,
            properties: {
              path: { type: 'string', pattern: '^/' },
              handler: { type: 'function' },
            },
          },
        },
        start: { type: 'function' },
        stop: { type: 'function' },
      },
    }),
    /* 单挂载与多前缀二选一：handler 或非空 mounts 恰好一个，且前缀不许重复——
     * 这两条是 schema 表达不了的交叉约束，放在 extra 里一次报清。 */
    extra(impl, errors) {
      const mounts = Array.isArray(impl.mounts) ? impl.mounts : []
      const hasSingle = typeof impl.handler === 'function'
      if (!mounts.length && !hasSingle) {
        errors.push('$ 需要 handler（单挂载）或非空 mounts（多前缀）之一')
        return
      }
      if (mounts.length && hasSingle) errors.push('$ handler 与 mounts 只能二选一')
      const seen = new Set()
      mounts.forEach((mount, index) => {
        const path = mount && typeof mount.path === 'string' ? mount.path : null
        if (path === null) return
        if (seen.has(path)) errors.push(`mounts[${index}].path 重复：${path}`)
        seen.add(path)
      })
    },
  }),

  'service-provider@1': Object.freeze({
    kind: 'service-provider@1',
    major: 1,
    title: '宿主服务提供者',
    summary: '向宿主 ctx 提供一个具名服务；服务工厂必须同步，异步启动放在 start 钩子里。',
    unique: true,
    uniqueBy: 'service',
    schema: Object.freeze({
      type: 'object',
      required: ['service', 'provide'],
      additionalProperties: false,
      properties: {
        service: nonEmpty,
        provide: { type: 'function' },
        when: { type: 'function' },
        start: { type: 'function' },
        stop: { type: 'function' },
      },
    }),
  }),

  'workbench@1': Object.freeze({
    kind: 'workbench@1',
    major: 1,
    title: '工作台宿主',
    summary: '一次声明装配工作台的多面（工具面/描述符面/自检/表面握手/活动台账），装配细节与宿主服务由内核适配器统一完成。',
    unique: true,
    uniqueBy: 'id',
    schema: Object.freeze({
      type: 'object',
      required: ['id', 'mountPath', 'domain', 'setup'],
      additionalProperties: false,
      properties: {
        id: kebab,
        mountPath: { type: 'string', pattern: '^/' },
        domain: kebab,
        title: nonEmpty,
        suite: nonEmpty,
        controlMode: controlModeSchema,
        setup: { type: 'function' },
      },
    }),
  }),

  'raw@1': Object.freeze({
    kind: 'raw@1',
    major: 1,
    title: '原生插件（逃生舱）',
    summary: '极少数需要自定义装配的插件；必须在 meta/foundation.allowlist.json 登记，且不得与其他接口混用。',
    unique: false,
    exclusive: true,
    schema: Object.freeze({
      type: 'object',
      required: ['apply'],
      additionalProperties: false,
      properties: {
        apply: { type: 'function' },
      },
    }),
  }),
})

/** 内核当前认识的 kind 列表（供错误信息与文档生成）。 */
export const INTERFACE_KIND_NAMES = Object.freeze(Object.keys(INTERFACE_KINDS))

/** 取接口定义；未知 kind 返回 undefined，由调用方转成 E_KIND_UNKNOWN。 */
export function getInterfaceKind(kind) {
  return INTERFACE_KINDS[kind]
}
