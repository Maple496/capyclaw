/**
 * ddr0 作品 wire 契约 —— 单一真源（STANDARD v2 附录 A：消费方 wire 层）。
 *
 * 前端 static/index.html 原样复用 ddr0 单文件 SPA，按这套字段形状路由/渲染。
 * 本地 JSON 库（store.mjs）与 work-store 画廊桥（workstore.mjs）过去各维护一份
 * ~45 字段映射，改一处忘另一处就漂移。这里把「共享骨架 + 各源差异」收敛到一处：
 *   - wireItem(fields)：共享默认骨架，源只需覆盖差异字段；
 *   - localWire(input, id, ts)：本地 JSON 作品（含会话型）；
 *   - workstoreWire({work, id, title, truncateDesc})：work-store 作品（含预装）；
 *   - launchRuntime(...)：work-v1 启动契约；
 *   - 频道分类（categoryOfItem / 装饰器号解析）与 .works 分节标记也属 wire 契约。
 *
 * 纯函数、无 I/O、无存储状态：标题解析 / 数字 id 分配等桥接状态留在 workstore.mjs，
 * 解析好后传进来。字段值与重构前逐一对齐（前端零改）。
 */

/** 本地 work-store 作品的数字 id 基数。本地 JSON 库从 900000 起，互不撞。 */
export const WS_ID_BASE = 700000
/** PPTist 只读放映装饰器（mirror 里已打包，自包含离线）。 */
export const DECORATOR_WORK = 3686
export const DECORATOR_REF = 'WORKS-3686@15'
/** .works 单文件包分节标记。 */
export const SOURCE_SECTION = '%%%WORKS-WORKFLOW-SOURCE%%%'
export const META_SECTION = '%%%WORKS-META%%%'
export const CODE_SECTION = '%%%WORKS-CODE%%%'

/** ddr0 的频道（画廊左栏分组）。 */
export const CHANNELS = ['agent', 'game', 'ppt', 'word', 'excel', 'draw', 'skill', 'desktop_app']
/** 装饰器作品 → 频道：ddr0 真源站按「作品挂哪个装饰器」归类。 */
export const CHANNEL_BY_DECORATOR = { 3686: 'ppt', 3684: 'word', 3881: 'excel', 3691: 'draw', 3579: 'draw', 2592: 'agent' }
/** 频道 → 展示标签 / emoji（与真源站卡片观感一致）。 */
export const CHANNEL_LABELS = { ppt: 'PPT', word: 'WORD', excel: 'EXCEL', draw: '绘画', agent: '智能体', game: '游戏', desktop_app: '桌面应用', skill: '技能' }
export const CHANNEL_EMOJI = { ppt: '📑', word: '📃', excel: '📊', draw: '🎨', agent: '💬', game: '🎮', desktop_app: '💻', skill: '⚡' }
/** 无装饰器时（游戏/桌面应用/智能体等）按标签关键词归频道。 */
const TAG_CHANNEL = [
  [/^(智能体|agent)$/i, 'agent'],
  [/^(游戏|小游戏|game)$/i, 'game'],
  [/^(ppt|演示|幻灯片)$/i, 'ppt'],
  [/^(word|文档|canvas)$/i, 'word'],
  [/^(excel|表格)$/i, 'excel'],
  [/^(绘画|画板|笔迹|draw)$/i, 'draw'],
  [/^(技能|skill)$/i, 'skill'],
  [/^(桌面应用|桌面|desktop_app)$/i, 'desktop_app'],
]

/** 'WORKS-3686@15' → 3686；空/非法 → 0。 */
export function decoratorNum(ref) {
  if (!ref) return 0
  return Number(String(ref).replace(/^WORKS-/i, '').split('@')[0]) || 0
}

/** 推导一个 ddr0 item 的频道：显式 category > 装饰器 > 标签关键词；都不命中返回 null。 */
export function categoryOfItem(item) {
  if (!item || typeof item !== 'object') return null
  if (CHANNELS.includes(item.category)) return item.category
  const dec = item.view && item.view.decorator
  if (dec) {
    const n = decoratorNum(dec)
    if (CHANNEL_BY_DECORATOR[n]) return CHANNEL_BY_DECORATOR[n]
  }
  for (const t of String(item.tags || '').split(/[,，\s]+/).filter(Boolean)) {
    const hit = TAG_CHANNEL.find(([re]) => re.test(t))
    if (hit) return hit[1]
  }
  return null
}

/** work-v1 启动契约（本地与 work-store 共用，仅 work_ref/code_url/decorator 不同）。 */
export function launchRuntime({ workRef, codeUrl, decorator = '' }) {
  return {
    type: 'runtime',
    runtime: { contract: 'work-v1', work_ref: workRef, code_url: codeUrl, caps_url: '', decorator },
  }
}

/** 两源共享的字段骨架（值完全一致的字段）；源覆盖差异字段即可。 */
const WIRE_BASE = {
  image_url: '',
  thumb_url: '',
  status: 3,
  visible_to: [],
  is_pinned: false,
  is_locked: false,
  ban_hidden: false,
  author_id: 0,
  author_username: 'local',
  view_count: 0,
  like_count: 0,
  favorite_count: 0,
  fork_count: 0,
  referenced_count: 0,
  latest_version: 1,
  default_version: 1,
  forked_from_ref: '',
  fork_base_version: 0,
  description_truncated: false,
  description_next_offset: 0,
  has_code: true,
  item_type: 'works',
  local: true,
}

export function wireItem(fields) {
  return { ...WIRE_BASE, ...fields }
}

/**
 * 本地 JSON 作品 → wire（原 store.buildItem）。
 * input：{name, description, tags, emoji, author, session?, ingest_key?}。
 */
export function localWire(input = {}, id, ts) {
  const name = String(input.name || input.session?.title || '').trim() || `本地作品 ${id}`
  const description = String(input.description || '')
  const isSession = Boolean(input.session)
  const codeUrl = `/api/local/works/${id}/code`
  return wireItem({
    id,
    ref: `LOCAL-${id}`,
    name,
    tags: String(input.tags || (isSession ? '会话' : '本地')),
    emoji: String(input.emoji || (isSession ? '💬' : '📦')),
    author: String(input.author || '本地会话'),
    author_avatar: 'emoji:📦',
    description,
    brief: description.replace(/\s+/g, ' ').slice(0, 80),
    created_at: ts,
    last_published_at: ts,
    updated_at: ts,
    code_url: codeUrl,
    view: { kind: 'code' },
    launch: launchRuntime({ workRef: `LOCAL-${id}`, codeUrl }),
    local_kind: isSession ? 'session' : 'work',
    delivery_adopted: false,
    delivery_published: false,
    is_favorited: true,
    references: [],
    attachments: [],
    // 摄入幂等键（inbox sha256 / 显式 idempotency_key）：重复投递据此去重。
    ingest_key: String(input.ingest_key || ''),
  })
}

/**
 * work-store 作品 → wire（原 workstore.toItem）。
 * title 由桥接层解析好传入（resolveTitle）；id 为已分配的数字 id。
 * 预装作品（work.meta.ddr0）带原站门类/装饰器/标签；PPT 生成物默认挂 PPTist 装饰器。
 */
export function workstoreWire({ work, id, title, truncateDesc = false }) {
  const ddr0 = (work.meta && work.meta.ddr0) || null
  const decorator = ddr0 ? (ddr0.decorator || '') : DECORATOR_REF
  const decNum = decoratorNum(decorator)
  const category = (ddr0 && ddr0.category) || CHANNEL_BY_DECORATOR[decNum]
    || (work.suite === 'ppt' ? 'ppt' : null)
    || categoryOfItem({ tags: (work.tags || []).join(','), view: { decorator } }) || 'ppt'
  const label = CHANNEL_LABELS[category] || 'PPT'
  const tagsArr = (ddr0 && Array.isArray(ddr0.tags) && ddr0.tags.length) ? ddr0.tags
    : (Array.isArray(work.tags) && work.tags.length ? work.tags : [label, '本地'])
  const emoji = (ddr0 && ddr0.emoji) || CHANNEL_EMOJI[category] || '📑'
  const author = (ddr0 && ddr0.author) || '本地'
  const description = (ddr0 && ddr0.description) || ''
  const codeUrl = `/api/works/works/${id}/version/1/js`
  const updatedAt = iso(work.updatedAt)
  const trunc = Boolean(truncateDesc && description.length > 140)
  // 媒体作品（视频/音频，has_code:false）：sync 物化后把 media/launch/view 存进 meta.ddr0，
  // 这里原样透传（URL 已是本地直出路径），前端按 launch.inline 播放，不走代码运行时。
  const media = ddr0 && ddr0.media && ddr0.media.url ? ddr0.media : null
  const view = media
    ? { kind: 'code', ...(ddr0.view || {}) }
    : (decorator ? { kind: 'code', decorator, source: SOURCE_SECTION } : { kind: 'code' })
  // 预装作品的真实版本（主站同步写入 meta.ddr0.latest_version）；未同步过回落 1。
  const latestVersion = (ddr0 && Number(ddr0.latest_version)) || 1
  const defaultVersion = (ddr0 && Number(ddr0.default_version)) || latestVersion
  return wireItem({
    id,
    ref: ddr0 ? (ddr0.ref || `WORKS-${ddr0.id}`) : `LOCAL-WS-${id}`,
    name: title,
    tags: tagsArr.join(','),
    emoji,
    author,
    author_avatar: 'emoji:🗂️',
    description: trunc ? description.slice(0, 140) : description,
    description_truncated: trunc,
    description_next_offset: trunc ? 140 : 0,
    brief: work.brief || `${work.suite || 'ppt'} · 本地作品`,
    created_at: iso(work.createdAt),
    last_published_at: updatedAt,
    updated_at: updatedAt,
    latest_version: latestVersion,
    default_version: defaultVersion,
    code_url: media ? '' : codeUrl,
    has_code: media ? false : true,
    view,
    launch: media
      ? (ddr0.launch || { type: 'inline', media })
      : launchRuntime({ workRef: `LOCAL-WS-${id}`, codeUrl, decorator: decorator || '' }),
    ...(media ? { media, attachments: Array.isArray(ddr0.attachments) ? ddr0.attachments : [] } : {}),
    delivery_adopted: true,
    delivery_published: true,
    is_favorited: false,
    local_kind: ddr0 ? 'preinstalled' : 'workstore',
    category,
    session_id: work.sessionId || '',
    work_id: work.id,
    ...(ddr0 ? { ddr0_id: ddr0.id, preinstalled: true } : {}),
  })
}

function iso(ms) {
  if (!ms) return new Date().toISOString()
  try { return new Date(ms).toISOString() } catch { return new Date().toISOString() }
}
