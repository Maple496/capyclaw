/**
 * Himalaya CLI 适配层（v2.2.1 实测契约）。
 *
 * 设计约束：
 * - 不解析人眼文本，只消费 `--json` 结构化输出（错误也是 JSON，exit 1）。
 * - Windows 上 himalaya 的 `-c` 值按 `:` 拆分多个路径，绝对路径 `C:\...` 会被当成两个路径；
 *   因此统一把 cwd 设到配置文件所在目录，再传相对文件名。
 * - 套件不落盘邮件与凭据：账户/邮箱/消息全部实时来自 himalaya 配置与邮箱后端。
 */
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const IS_WIN = process.platform === 'win32'
const DEFAULT_TIMEOUT_MS = 60_000

/** 带可行动提示的错误：code 供工具/HTTP 面映射，hint 直接给用户看。 */
export class MailError extends Error {
  constructor(code, message, hint = '') {
    super(message)
    this.name = 'MailError'
    this.code = code
    this.hint = hint
  }
}

export function hintFor(code) {
  return ({
    binary_missing: '未找到 himalaya 可执行文件。安装方式：`cargo install himalaya`（或从 GitHub Releases 下载 himalaya.x86_64-windows.zip），'
      + '并确保它在 PATH 里；也可以用环境变量 HIMALAYA_BIN 指向可执行文件，或在套件 config 里设置 binary。',
    no_config: '未找到 himalaya 配置。创建 `%APPDATA%\\himalaya\\config.toml`（Windows）或 `~/.config/himalaya/config.toml`，'
      + '写入 accounts/inbox/sender 配置；也可以设置 HIMALAYA_CONFIG。配置示例见 mail 技能文档。',
    bad_input: '检查参数：邮箱名、消息 id、邮箱地址格式是否正确。',
    not_found: '消息/邮箱不存在：先 mail_list 或 mail_search 拿到有效 id，再按 id 读取。',
    timeout: 'himalaya 执行超时：邮箱服务器可能很慢或网络不通；稍后重试，或先用 mail_status 检查配置。',
    empty_output: 'himalaya 没有输出 JSON：确认 himalaya >= 2.2.0（旧版不支持 --json），并用 mail_status 查看版本。',
    himalaya_error: 'himalaya 报错：按 error 文本修复配置/网络后重试。',
  })[code] || ''
}

export function isDirectory(p) {
  try { return statSync(p).isDirectory() } catch { return false }
}

/** 候选配置路径（按优先级）。存在目录时补 config.toml。 */
export function configCandidates(env = process.env, home = os.homedir()) {
  const paths = []
  if (env.HIMALAYA_CONFIG) paths.push(env.HIMALAYA_CONFIG)
  if (env.XDG_CONFIG_HOME) paths.push(path.join(env.XDG_CONFIG_HOME, 'himalaya', 'config.toml'))
  if (IS_WIN && env.APPDATA) paths.push(path.join(env.APPDATA, 'himalaya', 'config.toml'))
  paths.push(path.join(home, '.config', 'himalaya', 'config.toml'))
  return paths
}

/** 解析配置文件路径；显式 configPath 优先，否则取第一个存在的候选。 */
export function resolveConfigPath(config = {}, env = process.env, home = os.homedir()) {
  const explicit = config.configPath || config.config
  const pick = (p) => (p && isDirectory(p) ? path.join(p, 'config.toml') : p)
  if (explicit) return pick(String(explicit))
  for (const candidate of configCandidates(env, home)) {
    const p = pick(candidate)
    if (p && existsSync(p)) return p
  }
  return null
}

/** 解析 himalaya 可执行文件：显式 binary → HIMALAYA_BIN → 常见安装目录 → PATH。 */
export function resolveBinary(config = {}, env = process.env, platform = process.platform) {
  if (config.binary) return String(config.binary)
  if (env.HIMALAYA_BIN) return String(env.HIMALAYA_BIN)
  const home = os.homedir()
  const candidates = platform === 'win32'
    ? [
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'himalaya', 'bin', 'himalaya.exe'),
        path.join(home, '.cargo', 'bin', 'himalaya.exe'),
        env.ProgramFiles && path.join(env.ProgramFiles, 'himalaya', 'himalaya.exe'),
      ]
    : [
        '/usr/local/bin/himalaya',
        '/opt/homebrew/bin/himalaya',
        path.join(home, '.local', 'bin', 'himalaya'),
        path.join(home, '.cargo', 'bin', 'himalaya'),
      ]
  for (const c of candidates) if (c && existsSync(c)) return c
  return 'himalaya'
}

/** 从输出里提取 JSON（兼容 --log-level 在 stdout 打日志的情况）。 */
export function parseJsonOutput(text) {
  const s = String(text || '').trim()
  if (!s) return null
  try { return JSON.parse(s) } catch { /* 继续找对象边界 */ }
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try { return JSON.parse(s.slice(start, end + 1)) } catch { /* 放弃 */ }
  }
  return null
}

function textOf(value) {
  if (!value || typeof value !== 'object') return ''
  if (typeof value.Text === 'string') return value.Text
  return ''
}

/** 解析 part headers 为 map（同名字段首个非空值生效）。 */
export function headerMap(parts) {
  const map = {}
  for (const part of parts || []) {
    for (const h of part?.headers || []) {
      const name = String(h?.name || '').toLowerCase()
      if (!name || map[name] !== undefined) continue
      map[name] = h.value
    }
  }
  return map
}

export function formatAddressList(value) {
  const list = value?.Address?.List
  if (!Array.isArray(list)) return []
  return list.map((p) => ({ name: p?.name || '', address: p?.address || '' })).filter((p) => p.address || p.name)
}

export function addressListText(list) {
  return (list || []).map((p) => (p.name ? `${p.name} <${p.address}>` : p.address)).filter(Boolean).join(', ')
}

function pad2(n) { return String(n ?? 0).padStart(2, '0') }

export function formatDateTime(dt) {
  if (!dt || typeof dt !== 'object') return ''
  const sign = dt.tz_before_gmt ? '-' : '+'
  return `${dt.year}-${pad2(dt.month)}-${pad2(dt.day)}T${pad2(dt.hour)}:${pad2(dt.minute)}:${pad2(dt.second)}${sign}${pad2(dt.tz_hour)}:${pad2(dt.tz_minute)}`
}

/** 从 part 里取 content-type / disposition 的属性。 */
function contentTypeOf(value) {
  const ct = value?.ContentType
  if (!ct) return null
  const attrs = {}
  for (const a of ct.attributes || []) if (a?.name) attrs[String(a.name).toLowerCase()] = a.value
  return { type: ct.c_type || '', subtype: ct.c_subtype || '', mime: [ct.c_type, ct.c_subtype].filter(Boolean).join('/'), attrs }
}

/** 把 himalaya 的 read JSON 归一化成 UI/工具好消费的形状。 */
export function normalizeMessage(raw) {
  const parts = Array.isArray(raw?.parts) ? raw.parts : []
  const headers = headerMap(parts)
  const findBody = (slot, key) => {
    for (const idx of slot || []) {
      const body = parts[idx]?.body
      if (body && typeof body[key] === 'string') return body[key]
    }
    for (const part of parts) {
      const body = part?.body
      if (body && typeof body[key] === 'string') return body[key]
    }
    return ''
  }
  const attachments = []
  parts.forEach((part, i) => {
    const disposition = contentTypeOf(headerMap([part]).content_disposition)
    const ct = contentTypeOf(headerMap([part]).content_type)
    const isAttachment = disposition?.type === 'attachment'
    if (!isAttachment) return
    const filename = disposition?.attrs?.filename || ct?.attrs?.name || `attachment-${i + 1}`
    attachments.push({
      id: String(i + 1),
      filename,
      mime: ct?.mime || 'application/octet-stream',
      size: Math.max(0, Number(part?.offset_end || 0) - Number(part?.offset_body || 0)),
      inline: disposition?.attrs?.inline === 'inline' || false,
    })
  })
  const html = findBody(raw?.html_body, 'Html')
  const text = findBody(raw?.text_body, 'Text') || findBody(raw?.html_body, 'Text')
  const from = formatAddressList(headers.from)
  const to = formatAddressList(headers.to)
  const cc = formatAddressList(headers.cc)
  return {
    subject: textOf(headers.subject),
    from,
    fromText: addressListText(from),
    to,
    toText: addressListText(to),
    cc,
    ccText: addressListText(cc),
    date: formatDateTime(headers.date?.DateTime),
    messageId: textOf(headers.message_id),
    inReplyTo: textOf(headers.in_reply_to),
    text,
    html,
    attachments,
    hasAttachments: attachments.length > 0,
  }
}

/** 信封归一化（list/search 通用）。 */
export function normalizeEnvelope(e) {
  const flags = Array.isArray(e?.flags) ? e.flags.map((f) => f?.iana || f?.raw).filter(Boolean) : []
  const from = (e?.from || []).map((p) => ({ name: p?.name || '', address: p?.email || '' }))
  const to = (e?.to || []).map((p) => ({ name: p?.name || '', address: p?.email || '' }))
  return {
    id: e?.id || '',
    messageId: e?.['message-id'] || '',
    subject: e?.subject || '',
    from,
    fromText: addressListText(from),
    to,
    toText: addressListText(to),
    date: e?.date || '',
    size: Number(e?.size || 0),
    flags,
    seen: flags.includes('seen'),
    hasAttachment: !!e?.['has-attachment'],
  }
}

/** 逗号分隔字符串或数组 → 去空数组。 */
export function toList(value) {
  if (value == null) return []
  const list = Array.isArray(value) ? value : String(value).split(',')
  return list.map((v) => String(v).trim()).filter(Boolean)
}

/** 存草稿的目标邮箱（himalaya 按角色别名解析）。 */
export const DRAFT_MAILBOX = 'drafts'

/** 探测新草稿时翻几封信封：只认「存之前不在、存之后在」的那封，够覆盖并发场景。 */
export const DRAFT_PROBE_SIZE = 20

/**
 * 从「存草稿之前的 id 集合」和「存草稿之后的信封列表」里认出这次新存下的那一封。
 *
 * 为什么需要它：himalaya 的 `message compose --save <box>` 只回一句文本（"Message successfully
 * saved"），**不返回服务端分配的 id**。而「存草稿 → 用户确认 → 发同一封」是我们的主流程，
 * 拿不到 id 就只剩两条歪路：再猜一次（取草稿箱最新/唯一）或者重写正文。差集是唯一确定的做法。
 *
 * 三种结果都如实回报，不猜：
 * - `unique`   恰好一封新增 → 就是它，可直接交给 mail_send_draft
 * - `not-found` 一封都没识别出来（邮箱不暴露 / 已被别的客户端发走）→ draftId 为 null
 * - `ambiguous` 多封新增（用户同时在别的客户端存信）→ 列候选，由调用方挑
 */
export function pickNewDraft(beforeIds, afterEnvelopes) {
  const before = beforeIds instanceof Set ? beforeIds : new Set((beforeIds || []).map(String))
  const fresh = (afterEnvelopes || []).filter((e) => !before.has(String(e.id)))
  if (fresh.length === 1) return { draftResolved: 'unique', draftId: String(fresh[0].id), draftCandidates: [] }
  if (fresh.length === 0) return { draftResolved: 'not-found', draftId: null, draftCandidates: [] }
  return {
    draftResolved: 'ambiguous',
    draftId: null,
    draftCandidates: fresh.map((e) => ({ id: String(e.id), subject: e.subject || '', date: e.date || '' })),
  }
}

function assertEmails(list, field) {
  for (const addr of list) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) {
      throw new MailError('bad_input', `${field} 里的地址不合法：${addr}`)
    }
  }
}

/**
 * 创建 CLI 运行器。binary/configPath 可注入（测试与自定义安装位置）。
 * @param {{binary?:string, configPath?:string|null, env?:object, timeoutMs?:number}} [options]
 */
export function createHimalaya(options = {}) {
  const binary = options.binary || resolveBinary(options)
  const configPath = options.configPath === null ? null : resolveConfigPath(options)
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS
  const cwd = options.cwd || (configPath ? path.dirname(configPath) : os.homedir())
  const env = { ...process.env, ...(options.env || {}) }
  /* 进程执行端口由宿主注入（内核端口 os.exec.spawn）：套件不直连 node:child_process。 */
  const spawnFn = options.spawn

  function argvFor(args, account) {
    const argv = []
    if (configPath) argv.push('-c', path.basename(configPath))
    if (account) argv.push('-a', String(account))
    argv.push(...args)
    return argv
  }

  function execRaw(args, { account = null, input = null, timeout = timeoutMs, env: extraEnv = null } = {}) {
    const argv = argvFor(args, account)
    return new Promise((resolve, reject) => {
      let child
      try {
        if (typeof spawnFn !== 'function') {
          throw new MailError('internal', '进程执行端口缺失（内核端口 os.exec.spawn）',
            '宿主未提供 os.exec：请确认 @capyclaw/foundation 已加载并启用')
        }
        child = spawnFn(binary, argv, {
          cwd,
          env: extraEnv ? { ...env, ...extraEnv } : env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (err) {
        if (err instanceof MailError) { reject(err); return }
        reject(new MailError('binary_missing', `无法启动 himalaya（${binary}）：${err?.message || err}`, hintFor('binary_missing')))
        return
      }
      const out = []
      const errOut = []
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        reject(new MailError('timeout', `himalaya 超过 ${Math.round(timeout / 1000)}s 未返回`, hintFor('timeout')))
      }, timeout)
      child.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err?.code === 'ENOENT') {
          reject(new MailError('binary_missing', `未找到 himalaya 可执行文件：${binary}`, hintFor('binary_missing')))
        } else {
          reject(new MailError('himalaya_error', `启动 himalaya 失败：${err?.message || err}`, hintFor('himalaya_error')))
        }
      })
      child.stdout.on('data', (chunk) => out.push(chunk))
      child.stderr.on('data', (chunk) => errOut.push(chunk))
      child.on('close', (code, signal) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({
          code: code ?? (signal ? 1 : 0),
          signal: signal || null,
          stdout: Buffer.concat(out),
          stderr: Buffer.concat(errOut).toString('utf8'),
        })
      })
      if (input != null) {
        try { child.stdin.end(input) } catch { /* EPIPE：进程已退出 */ }
      } else {
        try { child.stdin.end() } catch { /* ignore */ }
      }
    })
  }

  async function execJson(args, opts = {}) {
    const res = await execRaw(args, opts)
    const stdout = res.stdout.toString('utf8')
    const data = parseJsonOutput(stdout)
    if (res.code !== 0) {
      if (data && data.error) {
        throw new MailError('himalaya_error', String(data.error), hintFor('himalaya_error'))
      }
      const detail = res.stderr.trim() || stdout.trim() || `退出码 ${res.code}`
      throw new MailError('himalaya_error', detail, hintFor('himalaya_error'))
    }
    if (data && data.error) throw new MailError('himalaya_error', String(data.error), hintFor('himalaya_error'))
    if (data == null) throw new MailError('empty_output', 'himalaya 未返回 JSON 输出', hintFor('empty_output'))
    return data
  }

  /**
   * 信封列表的唯一实现。envelopes / search 之外的内部调用（草稿 id 探测）都走这里，
   * 免得为了「再看一眼草稿箱」另写一份 IMAP 读取。
   */
  async function listEnvelopes({ mailbox = 'inbox', page = 1, size = 30, hasAttachment = false, account = null } = {}) {
    const args = ['envelope', 'list', '--json', '-m', mailbox, '-p', String(Math.max(1, page)), '-s', String(Math.min(100, Math.max(1, size)))]
    if (hasAttachment) args.push('--has-attachment')
    const data = await execJson(args, { account })
    return { queued: Number(data.queued || 0), envelopes: (data.envelopes || []).map(normalizeEnvelope) }
  }

  /** 草稿箱 id 集合（探测用，只要 id）。 */
  async function draftIds(account) {
    const { envelopes } = await listEnvelopes({ mailbox: DRAFT_MAILBOX, page: 1, size: DRAFT_PROBE_SIZE, account })
    return new Set(envelopes.map((e) => String(e.id)))
  }

  /**
   * 写信类动作的统一收尾：存草稿的补上 draftId，直接发的原样返回。
   *
   * compose / reply / forward 共用这一份，返回形状因此只有一处定义——
   * 「send=false 时一定有 draftId 字段」是契约，不是三个 handler 各自的约定。
   */
  async function draftResult({ send, account, sentMessage, savedMessage, run }) {
    const before = send ? null : await draftIds(account)
    const data = await run()
    const result = { ok: true, sent: send, saved: !send, message: data?.message || (send ? sentMessage : savedMessage) }
    if (send) return result
    const { envelopes } = await listEnvelopes({ mailbox: DRAFT_MAILBOX, page: 1, size: DRAFT_PROBE_SIZE, account })
    return { ...result, draftMailbox: DRAFT_MAILBOX, ...pickNewDraft(before, envelopes) }
  }

  return {
    binary,
    configPath,
    cwd,
    timeoutMs,

    async version() {
      if (!configPath) {
        // 版本查询不需要配置；--version 走同一套 spawn 以复用超时/错误处理。
      }
      const res = await execRaw(['--version'], { timeout: 15_000 })
      if (res.code !== 0) throw new MailError('himalaya_error', `himalaya --version 失败：${res.stderr.trim() || res.code}`, hintFor('himalaya_error'))
      return res.stdout.toString('utf8').trim().split(/\r?\n/)[0] || ''
    },

    assertReady() {
      if (!configPath) throw new MailError('no_config', '未找到 himalaya 配置文件', hintFor('no_config'))
    },

    async accounts() {
      this.assertReady()
      const data = await execJson(['account', 'list', '--json'])
      return (data.accounts || []).map((a) => ({ name: a.name, default: !!a.default, backends: a.backends || [] }))
    },

    async mailboxes(account = null) {
      this.assertReady()
      const data = await execJson(['mailbox', 'list', '--json'], { account })
      return (data.mailboxes || []).map((m) => ({ id: m.id, name: m.name, role: m.role || null }))
    },

    async envelopes({ mailbox = 'inbox', page = 1, size = 30, hasAttachment = false, account = null } = {}) {
      this.assertReady()
      return listEnvelopes({ mailbox, page, size, hasAttachment, account })
    },

    async search({ query, mailbox = 'inbox', page = 1, size = 30, account = null } = {}) {
      this.assertReady()
      const q = Array.isArray(query) ? query.join(' ') : String(query || '').trim()
      if (!q) throw new MailError('bad_input', '搜索需要 query（如 `from alice and subject invoice order by date desc`）', hintFor('bad_input'))
      // 查询是 variadic positional：必须放在所有选项之后，否则会被 himalaya 当成查询的一部分。
      const args = ['envelope', 'search', '--json', '-m', mailbox, '-p', String(Math.max(1, page)), '-s', String(Math.min(100, Math.max(1, size))), q]
      const data = await execJson(args, { account })
      return { queued: Number(data.queued || 0), envelopes: (data.envelopes || []).map(normalizeEnvelope) }
    },

    async read({ id, mailbox = 'inbox', markSeen = false, account = null } = {}) {
      this.assertReady()
      if (!id) throw new MailError('bad_input', 'read 需要消息 id', hintFor('bad_input'))
      const args = ['message', 'read', String(id), '--json', '-m', mailbox]
      if (markSeen) args.push('--seen')
      const data = await execJson(args, { account })
      return normalizeMessage(data)
    },

    /** 原始 RFC5322（Buffer），用于「发送草稿」等需要原样转发的场景。 */
    async raw({ id, mailbox = 'inbox', account = null } = {}) {
      this.assertReady()
      if (!id) throw new MailError('bad_input', 'raw 需要消息 id', hintFor('bad_input'))
      const res = await execRaw(['message', 'read', String(id), '--raw', '-m', mailbox], { account })
      if (res.code !== 0) throw new MailError('himalaya_error', res.stderr.trim() || `读取原始消息失败（退出码 ${res.code}）`, hintFor('himalaya_error'))
      return res.stdout
    },

    async attachments({ id, mailbox = 'inbox', account = null } = {}) {
      this.assertReady()
      if (!id) throw new MailError('bad_input', 'attachments 需要消息 id', hintFor('bad_input'))
      const data = await execJson(['attachment', 'list', String(id), '--json', '-m', mailbox], { account })
      return (data.attachments || []).map((a) => ({
        id: String(a.id),
        filename: a.filename || `attachment-${a.id}`,
        mime: a.mime || 'application/octet-stream',
        size: Number(a.size || 0),
        inline: !!a.inline,
      }))
    },

    async download({ id, mailbox = 'inbox', attachmentIds = [], dir, account = null } = {}) {
      this.assertReady()
      if (!id) throw new MailError('bad_input', 'download 需要消息 id', hintFor('bad_input'))
      const target = dir || mkdtempSync(path.join(os.tmpdir(), 'dsh-mail-'))
      const args = ['attachment', 'download', String(id), ...attachmentIds.map(String), '-m', mailbox, '-d', target, '--json']
      const data = await execJson(args, { account, timeout: Math.max(timeoutMs, 120_000) })
      return { dir: target, attachments: data.attachments || [] }
    },

    async compose({ from, to, cc, bcc, subject, body, attachments, send = false, account = null } = {}) {
      this.assertReady()
      const toList_ = toList(to)
      if (!toList_.length) throw new MailError('bad_input', 'compose 至少需要一个收件人（to）', hintFor('bad_input'))
      const ccList = toList(cc)
      const bccList = toList(bcc)
      assertEmails([...toList_, ...ccList, ...bccList], '收件人')
      const files = toList(attachments)
      for (const f of files) {
        if (!existsSync(f)) throw new MailError('bad_input', `附件不存在：${f}`, hintFor('bad_input'))
      }
      if (!send && !subject) throw new MailError('bad_input', '草稿需要 subject（或显式 send=true 直接发送）', hintFor('bad_input'))
      const args = ['message', 'compose']
      if (from) args.push('--from', String(from))
      for (const t of toList_) args.push('--to', t)
      for (const t of ccList) args.push('--cc', t)
      for (const t of bccList) args.push('--bcc', t)
      args.push('--subject', String(subject || ''), '--body', String(body || ''))
      for (const f of files) args.push('--attach', f)
      if (send) args.push('--send', '--save', 'sent')
      else args.push('--save', 'drafts')
      args.push('--json')
      return draftResult({
        send, account, sentMessage: '已发送', savedMessage: '草稿已保存',
        run: () => execJson(args, { account, timeout: Math.max(timeoutMs, 120_000) }),
      })
    },

    async reply({ id, mailbox = 'inbox', body, to, cc, send = false, account = null } = {}) {
      this.assertReady()
      if (!id) throw new MailError('bad_input', 'reply 需要消息 id', hintFor('bad_input'))
      if (!send && !body) throw new MailError('bad_input', '回复草稿需要 body', hintFor('bad_input'))
      const args = ['message', 'reply', String(id), '-m', mailbox]
      for (const t of toList(to)) args.push('--to', t)
      for (const t of toList(cc)) args.push('--cc', t)
      if (body) args.push('--body', String(body))
      if (send) args.push('--send', '--save', 'sent')
      else args.push('--save', 'drafts')
      args.push('--json')
      return draftResult({
        send, account, sentMessage: '回复已发送', savedMessage: '回复草稿已保存',
        run: () => execJson(args, { account, timeout: Math.max(timeoutMs, 120_000) }),
      })
    },

    async forward({ id, mailbox = 'inbox', to, body, send = false, account = null } = {}) {
      this.assertReady()
      const recipients = toList(to)
      if (!id) throw new MailError('bad_input', 'forward 需要消息 id', hintFor('bad_input'))
      if (!recipients.length) throw new MailError('bad_input', 'forward 需要收件人（to）', hintFor('bad_input'))
      assertEmails(recipients, '收件人')
      const args = ['message', 'forward', String(id), '-m', mailbox]
      for (const t of recipients) args.push('--to', t)
      if (body) args.push('--body', String(body))
      if (send) args.push('--send', '--save', 'sent')
      else args.push('--save', 'drafts')
      args.push('--json')
      return draftResult({
        send, account, sentMessage: '已转发', savedMessage: '转发草稿已保存',
        run: () => execJson(args, { account, timeout: Math.max(timeoutMs, 120_000) }),
      })
    },

    /** 发送一份原始 RFC5322 消息（用于发送已存在的草稿）。 */
    async sendRaw({ raw, saveMailbox = 'sent', account = null } = {}) {
      this.assertReady()
      if (!raw || !raw.length) throw new MailError('bad_input', 'sendRaw 需要原始消息内容', hintFor('bad_input'))
      const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-mail-send-'))
      const file = path.join(dir, 'message.eml')
      try {
        writeFileSync(file, raw)
        const args = ['message', 'send']
        if (saveMailbox) args.push('--save', saveMailbox)
        // himalaya v2: MESSAGE 是 last=true 的位置参数，必须置于 -- 之后；选项必须在前
        args.push('--json', '--', file)
        const data = await execJson(args, { account, timeout: Math.max(timeoutMs, 120_000) })
        return { ok: true, message: data.message || '已发送' }
      } finally {
        try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    },

    /**
     * 发送一封已存在的草稿：读原始 RFC5322 → message send → 默认清掉草稿。
     * 这是「先存草稿、等用户确认、再发」的主干路径；工具面与 HTTP /api/send-draft 共用。
     */
    async sendDraft({ id, mailbox = 'drafts', removeDraft = true, account = null } = {}) {
      this.assertReady()
      if (!id) throw new MailError('bad_input', 'sendDraft 需要消息 id', hintFor('bad_input'))
      const raw = await this.raw({ id, mailbox, account })
      const sent = await this.sendRaw({ raw, saveMailbox: 'sent', account })
      let draftRemoved = false
      if (removeDraft) {
        try {
          await this.remove({ ids: [id], mailbox, account })
          draftRemoved = true
        } catch { /* 发送已经成功，清理失败不影响结果 */ }
      }
      return { ok: true, sent: true, saved: false, message: sent.message || '已发送', draftRemoved }
    },

    async flag({ action = 'add', flag = 'seen', ids = [], mailbox = 'inbox', account = null } = {}) {
      this.assertReady()
      const list = toList(ids)
      if (!list.length) throw new MailError('bad_input', 'flag 需要 ids', hintFor('bad_input'))
      if (!['add', 'set', 'remove'].includes(action)) throw new MailError('bad_input', `flag action 必须是 add/set/remove，收到 ${action}`, hintFor('bad_input'))
      if (!['seen', 'answered', 'flagged', 'draft'].includes(flag)) throw new MailError('bad_input', `不支持的 flag：${flag}`, hintFor('bad_input'))
      const data = await execJson(['flag', action, '--flag', flag, ...list, '-m', mailbox, '--json'], { account })
      return { ok: true, ids: list, flags: data.flags || [] }
    },

    async move({ ids = [], to, from, account = null } = {}) {
      this.assertReady()
      const list = toList(ids)
      if (!list.length) throw new MailError('bad_input', 'move 需要 ids', hintFor('bad_input'))
      if (!to) throw new MailError('bad_input', 'move 需要目标邮箱 to', hintFor('bad_input'))
      const args = ['message', 'move', '-t', String(to)]
      if (from) args.push('-f', String(from))
      args.push(...list, '--json')
      const data = await execJson(args, { account })
      return { ok: true, ids: list, to, message: data.message || '已移动' }
    },

    async remove({ ids = [], mailbox = 'inbox', account = null } = {}) {
      this.assertReady()
      const list = toList(ids)
      if (!list.length) throw new MailError('bad_input', 'delete 需要 ids', hintFor('bad_input'))
      const data = await execJson(['message', 'delete', ...list, '-m', mailbox, '--json'], { account })
      return { ok: true, ids: list, message: data.message || '已移入回收站' }
    },
  }
}
