/** 测试夹具（不被 node --test 当成用例）：临时 profile + 会真的改 profile 的假 dsh CLI + HEAD 可用的假 fetch。 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { bundleMatches } from '../lib/install-state.mjs'

export const quiet = { warn() {}, info() {} }
export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

/** 临时 profile：<root>/profiles/test/package.json（name dsh-profile-test，bundles 缺省含 @deepseek-ai/dsh-base）。
 *  profile 名为 test、DSH_HOME=<root>（= profileDir 上两级），与 url 后端的推导规则一致。 */
export function makeProfile({ bundles = ['@deepseek-ai/dsh-base'], dependencies = {}, home } = {}) {
  const root = home || mkdtempSync(path.join(tmpdir(), 'app-store-profile-'))
  const profileDir = path.join(root, 'profiles', 'test')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-test', private: true, dependencies, dsh: { profile: { bundles } } }, null, 2))
  return {
    root, profileDir, clean() { rmSync(root, { recursive: true, force: true }) },
    pkg: () => readJson(path.join(profileDir, 'package.json')),
    /** 在 profile 的 node_modules 里放一个包（package.json 任意字段原样写入；目录可带 dsh-suite.json）。 */
    putPkg(name, pkg = {}) {
      const { version = '1.0.0', dependencies = {}, dsh, suite, ...rest } = pkg
      const dir = path.join(profileDir, 'node_modules', ...name.split('/'))
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version, dependencies, ...rest, ...(dsh ? { dsh } : {}) }, null, 2))
      if (suite) writeFileSync(path.join(dir, 'dsh-suite.json'), JSON.stringify(suite, null, 2))
      return dir
    },
    removePkg(name) { rmSync(path.join(profileDir, 'node_modules', ...name.split('/')), { recursive: true, force: true }) },
    hasPkg(name) { return existsSync(path.join(profileDir, 'node_modules', ...name.split('/'), 'package.json')) },
    setBundles(bundles) { const p = this.pkg(); p.dsh.profile.bundles = bundles; writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify(p, null, 2)) },
    addBundle(bundle) { const b = this.pkg().dsh.profile.bundles; if (!b.includes(bundle)) b.push(bundle); this.setBundles(b) },
  }
}

/** 假 dsh CLI（注入给 url 后端的 spawn）：`add <tarball>` 真往 profile 写包并启用；`remove <pkg>` 真移除
 *  （含短名 bundle 与 scoped/短名两种落盘位置）。命令行可能是参数数组，也可能是 cmd.exe /c 的整段字符串。
 *  opts.fail: { add?: {code, stderr}, remove?: {code, stderr} } 让对应命令失败且不改 profile。 */
export function makeDshCli(profile, { fail = {}, before } = {}) {
  const calls = []
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    const line = args.map(String).join(' ')
    const hit = /(?:^|\s)(add|remove)\s+("([^"]*)"|(\S+))/.exec(line)
    const kind = hit ? hit[1] : 'other'
    const target = hit ? (hit[3] ?? hit[4].replace(/"$/, '')) : ''
    let out = ''
    let code = 0
    let stderr = ''
    const child = {
      stdout: { on: (_ev, fn) => { child._out = fn } },
      stderr: { on: (_ev, fn) => { child._err = fn } },
      on(ev, fn) { (child[`_${ev}`] ||= []).push(fn); return child },
      kill() {},
    }
    queueMicrotask(() => {
      try {
        if (before) before(kind, target)
        if (kind === 'add' && !fail.add) {
          /* tarball 形如 .../capyclaw-<unscoped>-<version>.tgz → 包名 @capyclaw/<unscoped>，版本取 tarball 末段。 */
          const m = /capyclaw-(.+?)-(\d+\.\d+\.\d+)\.tgz$/.exec(target)
          const name = `@capyclaw/${m[1]}`
          const version = m[2]
          profile.putPkg(name, { version })
          const p = profile.pkg()
          p.dependencies[name] = target
          if (!p.dsh.profile.bundles.includes(name)) p.dsh.profile.bundles.push(name)
          writeFileSync(path.join(profile.profileDir, 'package.json'), JSON.stringify(p, null, 2))
          out = `+ ${name} ${version}\nDone in 200ms`
        } else if (kind === 'remove' && !fail.remove) {
          profile.removePkg(target)
          if (target.startsWith('@')) profile.removePkg(target.split('/')[1])
          const p = profile.pkg()
          delete p.dependencies[target]
          p.dsh.profile.bundles = p.dsh.profile.bundles.filter((b) => !bundleMatches(b, [target]))
          writeFileSync(path.join(profile.profileDir, 'package.json'), JSON.stringify(p, null, 2))
          out = `Packages: -1\nDone`
        } else if (fail[kind]) { code = fail[kind].code ?? 1; stderr = fail[kind].stderr || 'failed' }
        else { code = 1; stderr = `unknown command ${line}` }
      } catch (e) { code = 1; stderr = String(e) }
      child._out?.(Buffer.from(out))
      if (stderr) child._err?.(Buffer.from(stderr))
      for (const fn of child._close || []) fn(code)
    })
    return child
  }
  return { spawn, calls }
}

/** 假宿主插件管理器（Cordis 服务 pluginManager）：calls 记录 installBundle/removeBundle 调用。
 *  缺省 handler 真的改 profile（装/卸包 + dependencies + dsh.profile.bundles），让 verifyInstalled / verifyRemoved 通过；
 *  传 install / remove 可自定义返回（restart-required / failed / 抛错等），自定义 handler 不自动写盘。 */
export function makePluginManager(profile, { install, remove } = {}) {
  const calls = { installBundle: [], removeBundle: [] }
  const writeProfile = (fn) => {
    const p = profile.pkg()
    fn(p, p.dsh.profile)
    writeFileSync(path.join(profile.profileDir, 'package.json'), JSON.stringify(p, null, 2))
  }
  return {
    calls,
    async installBundle(spec, options = {}) {
      calls.installBundle.push({ spec, options })
      if (typeof install === 'function') return install(spec, options)
      const name = options?.expected?.name
      const version = options?.expected?.version || '1.0.0'
      if (!name) throw new Error('installBundle 缺 expected.name')
      profile.putPkg(name, { version })
      writeProfile((p, dsh) => {
        if (!p.dependencies) p.dependencies = {}
        p.dependencies[name] = spec
        if (!dsh.bundles.includes(name)) dsh.bundles.push(name)
      })
      return { application: 'applied', bundle: name, version, warnings: [] }
    },
    async removeBundle(name) {
      calls.removeBundle.push(name)
      if (typeof remove === 'function') return remove(name)
      profile.removePkg(name)
      if (name.startsWith('@')) profile.removePkg(name.split('/')[1])
      writeProfile((p, dsh) => {
        if (p.dependencies) delete p.dependencies[name]
        dsh.bundles = dsh.bundles.filter((b) => !bundleMatches(b, [name]))
      })
      return { application: 'applied', warnings: [] }
    },
  }
}

/** 假 fetch：HEAD tarball → 200 + content-length（默认与 catalog bytes 一致）；POST api/view → 200。 */
export function makeFetch({ head = {}, view = () => ({ ok: true, status: 200 }) } = {}) {
  const calls = []
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts })
    if (opts.method === 'HEAD') {
      const h = head[url] || head['*'] || {}
      if (h.throw) throw h.throw
      return { ok: h.status === undefined || h.status < 400, status: h.status ?? 200, headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(h.length ?? 1000) : null) } }
    }
    if (opts.method === 'POST') return view(url, opts)
    throw new Error(`unexpected fetch ${url}`)
  }
  fn.calls = calls
  return fn
}

export const TGZ = (id, version) => `https://capyclaw.com/packages/capyclaw/capyclaw-${id}-${version}.tgz`
export function urlApp(id, { version = '1.0.0', bytes = 1000, ...extra } = {}) {
  return {
    id, name: id.toUpperCase(), package: `@capyclaw/${id}`, version, author: 'capyclaw', license: 'MIT', icon: '📦', color: '#5b9bd5',
    tagline: `${id} 套件`, intro: `做 ${id} 事`, tags: ['t'], capabilities: [], tools: [`${id}_run`], community: false,
    install: { backend: 'capyclaw-url', package: `@capyclaw/${id}`, version, tarball: TGZ(id, version), bytes },
    ...extra,
  }
}
export function fakeSource(apps) {
  return {
    id: 'fake', title: 'fake', kind: 'local', realtime: false,
    async listApps() { return apps.map((a) => ({ ...a, sourceId: 'fake' })) },
    async getApp(id) { return apps.find((a) => a.id === id) || null },
    async refresh() { this.refreshed = (this.refreshed || 0) + 1 },
  }
}
