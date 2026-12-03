/**
 * 测试夹具：在临时 DSH_HOME 里搭一个「当前注册」的 profile。
 *
 * 呈现的成员资格来自注册表，不是历史台账。注册表 = profile 的
 * `package.json dsh.profile.bundles` + 每个套件的 `dsh-suite.json rows[]`
 * （带 `config.mountPath` 的行就是一扇工作台）。这里把这两层文件写出来，
 * 让 `readRegistration()` 能读到，跟真实 desktop profile 的结构一致。
 *
 * 文件名不带 `.test.mjs`，`node --test test/*.test.mjs` 不会把它当测试跑。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/**
 * 写一个 profile 的注册。
 * @param home    临时 DSH_HOME
 * @param profile profile 名（对应 DSH_PROFILE）
 * @param bundles 启用的套件名数组（写进 dsh.profile.bundles）
 * @param suites  { [套件名]: rows[] }，每个套件写一份 dsh-suite.json
 */
export function writeProfile(home, profile, bundles, suites) {
  const dir = path.join(home, 'profiles', profile)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: `dsh-profile-${profile}`,
    dsh: { profile: { bundles } },
  }), 'utf8')
  for (const [name, rows] of Object.entries(suites || {})) {
    const suiteDir = path.join(dir, 'node_modules', name)
    mkdirSync(suiteDir, { recursive: true })
    writeFileSync(path.join(suiteDir, 'dsh-suite.json'), JSON.stringify({
      name,
      version: '0.0.0-test',
      title: name,
      rows,
    }), 'utf8')
  }
  return dir
}

/** 一扇工作台的注册行：id + 挂载路径（类型无关，ppt/canvas/excel 同形）。 */
export function workbenchRow(id, mountPath) {
  return { id, name: `@capyclaw/${id}`, config: { mountPath } }
}

/** 一个只含单扇工作台的套件 rows。 */
export function suiteRows(id, mountPath) {
  return [workbenchRow(id, mountPath)]
}
