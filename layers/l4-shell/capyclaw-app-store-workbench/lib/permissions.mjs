/**
 * 权限声明：面向用户的「这个 app 会做什么」。
 *
 * 两个来源，归一成同一形状 [{ id, title, risk, source, via }]：
 *   - catalog：目录条目的 permissions 字段（发布时填，未安装时唯一来源）；
 *   - manifest：套件 dsh-suite.json 里各成员 requires.capabilities 的键（os.exec / host.http …）
 *     + 成员 package.json 的 dsh.requires.capabilities，由 datadirs.mjs 的 readPermissions 读出。
 * 风险分级是展示用的粗分，不是安全边界：high = 能执行系统命令 / 控制桌面 / 读凭据 / 开麦克风；
 * medium = 联网、读写声明目录之外的文件；low = 挂界面、注册工具、提供本机 HTTP。
 * 词表与 catalog.schema.json 的 permissionId 枚举保持一致；清单里出现词表外的能力键原样透出，risk=unknown。
 */
export const PERMISSIONS = {
  subprocess: { title: '启动子进程（执行系统命令）', risk: 'high' },
  'desktop-control': { title: '注入鼠标/键盘、截取屏幕', risk: 'high' },
  credentials: { title: '读取或保存凭据（密码 / 令牌 / 密钥）', risk: 'high' },
  microphone: { title: '访问麦克风', risk: 'high' },
  network: { title: '访问网络', risk: 'medium' },
  filesystem: { title: '读写声明目录之外的文件', risk: 'medium' },
  http: { title: '提供 HTTP 接口（本机）', risk: 'low' },
  tools: { title: '注册 AI 工具', risk: 'low' },
  workbench: { title: '挂载工作台界面', risk: 'low' },
}

/** 套件清单能力键 → 权限 id。新增能力键时在这里登记，否则按 unknown 透出。 */
export const CAPABILITY_PERMISSIONS = {
  'os.exec': 'subprocess',
  'os.workbench': 'workbench',
  'host.http': 'http',
  'tools.registry': 'tools',
  'tools.descriptors': 'tools',
}

const RISK_ORDER = { high: 0, medium: 1, low: 2, unknown: 3 }
export const riskRank = (risk) => (risk in RISK_ORDER ? RISK_ORDER[risk] : 3)

/** 能力键 → 权限（词表外原样透出，risk=unknown）。 */
export function capabilityToPermission(key, via = null) {
  const id = CAPABILITY_PERMISSIONS[key]
  if (id) return { id, title: PERMISSIONS[id].title, risk: PERMISSIONS[id].risk, via }
  return { id: key, title: key, risk: 'unknown', via }
}

/** 目录 permissions 字段归一：接受 'subprocess' 或 { id, title? }；无效条目丢弃。 */
export function normalizeDeclaredPermissions(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list) {
    const id = typeof item === 'string' ? item : (item && typeof item === 'object' ? item.id : null)
    if (typeof id !== 'string' || !id) continue
    const known = PERMISSIONS[id]
    out.push({ id, title: (typeof item === 'object' && typeof item.title === 'string' && item.title) || known?.title || id, risk: known?.risk || 'unknown', via: null })
  }
  return out
}

/** 按 id 去重（先到先得），按风险 high→low 排序。 */
export function mergePermissions(...lists) {
  const seen = new Set()
  const out = []
  for (const list of lists) for (const p of list || []) {
    if (!p?.id || seen.has(p.id)) continue
    seen.add(p.id)
    out.push(p)
  }
  return out.sort((a, b) => riskRank(a.risk) - riskRank(b.risk) || a.id.localeCompare(b.id))
}

/**
 * 从解析后的 dsh-suite.json 收集权限：
 *   packages[*].requires.capabilities 的键 + （给了 readMemberPackage 时）成员 package.json 的 dsh.requires.capabilities
 *   + 套件外壳 package.json 的 dsh.requires.capabilities（给了 shellRequires 时）。
 * readMemberPackage(memberPath) 由调用方按清单所在目录解析（工作区 / 拼装产物 / profile node_modules 路径形状不同）。
 */
export async function collectSuitePermissions(suite, { readMemberPackage = null, shellRequires = null } = {}) {
  const out = []
  const push = (key, via) => { out.push(capabilityToPermission(key, via)) }
  for (const [name, pkg] of Object.entries(suite?.packages || {})) {
    for (const key of Object.keys(pkg?.requires?.capabilities || {})) push(key, name)
    if (typeof readMemberPackage === 'function' && typeof pkg?.path === 'string') {
      try {
        const member = await readMemberPackage(pkg.path)
        for (const key of Object.keys(member?.dsh?.requires?.capabilities || {})) push(key, name)
      } catch { /* 成员读不到（未安装 / 路径不在本机）：跳过 */ }
    }
  }
  for (const key of Object.keys(shellRequires || {})) push(key, 'suite')
  return mergePermissions(out)
}
