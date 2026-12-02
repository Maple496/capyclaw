import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { validateCapabilityDescriptor } from '@capyclaw/suite-kit/capability'
import { createMailWorkbench } from '../lib/workbench.mjs'
import { normalizeEnvelope, normalizeMessage, MailError } from '../lib/himalaya.mjs'
import { MAIL_DESCRIPTORS } from '../lib/descriptors.mjs'

const ENVELOPE = normalizeEnvelope({
  id: '1700000000.M1P1.fixture',
  'message-id': '<m1@example.org>',
  subject: '月报',
  from: [{ name: 'Alice', email: 'alice@example.org' }],
  to: [{ name: '', email: 'me@example.org' }],
  date: '2026-11-26T10:00:00+08:00',
  size: 291,
  'has-attachment': true,
  flags: [{ raw: '\\Seen', iana: 'seen' }],
})

const MESSAGE = normalizeMessage({
  html_body: [1, 2],
  text_body: [1, 2],
  attachments: [2],
  parts: [
    {
      headers: [
        { name: 'from', value: { Address: { List: [{ name: 'Alice', address: 'alice@example.org' }] } } },
        { name: 'to', value: { Address: { List: [{ name: '', address: 'me@example.org' }] } } },
        { name: 'subject', value: { Text: '合同' } },
        { name: 'date', value: { DateTime: { year: 2026, month: 11, day: 26, hour: 9, minute: 5, second: 0, tz_before_gmt: false, tz_hour: 8, tz_minute: 0 } } },
      ],
      body: { Multipart: [1, 2] },
    },
    { headers: [], body: { Text: '你好，附件是合同。' } },
    {
      headers: [
        { name: 'content_type', value: { ContentType: { c_type: 'application', c_subtype: 'pdf', attributes: [{ name: 'name', value: 'contract.pdf' }] } } },
        { name: 'content_disposition', value: { ContentType: { c_type: 'attachment', c_subtype: null, attributes: [{ name: 'filename', value: 'contract.pdf' }] } } },
      ],
      body: { Binary: [37, 80, 68, 70] },
    },
  ],
})

function fakeHimalaya(overrides = {}) {
  /* 记录 compose 实参：附件桥要在发送前把 @file 引用物化成路径，得看真实传给 himalaya 的东西。 */
  const calls = { compose: [] }
  return {
    calls,
    binary: 'himalaya',
    configPath: 'C:/tmp/himalaya/config.toml',
    async version() { return 'himalaya 2.2.1-test' },
    async accounts() { return [{ name: 'test', default: true, backends: ['maildir'] }] },
    async mailboxes() { return [{ id: 'inbox', name: 'inbox', role: 'inbox', total: 1, unread: 0 }] },
    async envelopes() { return { queued: 0, envelopes: [ENVELOPE] } },
    async search({ query }) { return { queued: 0, query, envelopes: [ENVELOPE] } },
    async read() { return MESSAGE },
    async attachments() { return { attachments: MESSAGE.attachments } },
    async download({ dir }) {
      fs.mkdirSync(dir, { recursive: true })
      const p = path.join(dir, 'contract.pdf')
      fs.writeFileSync(p, '%PDF')
      return { attachments: [{ ...MESSAGE.attachments[0], path: p }] }
    },
    async compose(args) { calls.compose.push(args || {}); return { message: args?.send ? 'Message successfully sent' : 'Message successfully saved' } },
    async sendDraft({ id, removeDraft }) { return { ok: true, sent: true, saved: false, message: 'Message successfully sent', draftRemoved: removeDraft !== false, id } },
    async reply() { return { message: 'Message successfully saved' } },
    async forward() { return { message: 'Message successfully saved' } },
    async flag({ flag }) { return { flags: [flag] } },
    async move() { return { message: 'Messages successfully moved' } },
    async remove() { return { message: 'Messages successfully deleted' } },
    ...overrides,
  }
}

async function setup(t, overrides = {}) {
  const toolHost = createToolHost({})
  const serviceHost = createServiceHost({})
  const hm = fakeHimalaya(overrides)
  const wb = createMailWorkbench({
    toolHost,
    serviceHost,
    himalaya: hm,
    fileCenter: overrides.fileCenter || null,
    getFileCenter: overrides.getFileCenter || null,
    config: { mountPath: '/capyclaw/mail' },
  })
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mail-test-'))
  const l = await wb.app.listen({ port: 0, hostDir })
  const published = wb.publishDescriptors(l.url, { validate: validateCapabilityDescriptor })
  /* 先关服务（放锁）再删目录：否则每跑一次就在 %TEMP% 留一个 dsh-mail-test-* 垃圾。 */
  t.after(async () => {
    await wb.close()
    try { fs.rmSync(hostDir, { recursive: true, force: true }) } catch { /* 删不掉不影响测试结论 */ }
  })
  return { wb, hm, url: l.url, published }
}

const call = (wb, name, args = {}) => wb.registry.TOOL_IMPL[name](args)
const parse = (r) => JSON.parse(r.content[0].text)

test('工具集：12 个 mail_* 工具 + mail 路由卡', async (t) => {
  const { wb } = await setup(t)
  assert.equal(Object.keys(wb.registry.TOOL_IMPL).length, 12)
  for (const name of ['mail_status', 'mail_list', 'mail_search', 'mail_read',
    'mail_save_attachment', 'mail_compose', 'mail_send_draft', 'mail_reply', 'mail_forward',
    'mail_flag', 'mail_move', 'mail_delete']) {
    assert.ok(wb.registry.TOOL_IMPL[name], `缺少工具 ${name}`)
    assert.equal(wb.registry.TOOL_META[name].domain, 'mail')
  }
  /* 合并不代表遗忘：附件清单归 mail_read，邮箱清单归 mail_status。 */
  assert.equal(wb.registry.TOOL_IMPL.mail_attachments, undefined)
  assert.equal(wb.registry.TOOL_IMPL.mail_mailboxes, undefined)
  const card = wb.registry.ROUTING
  assert.ok(card, '缺少 ROUTING 路由卡')
  assert.match(card.whenToUse, /邮件/)
  assert.deepEqual(card.entryTools, ['mail_status', 'mail_list', 'mail_read'])
  assert.equal(card.skill, 'mail')
  assert.equal(card.order, 40)
})

test('mail_list / mail_read：规范化结果透传给模型', async (t) => {
  const { wb } = await setup(t)
  const list = parse(await call(wb, 'mail_list', { mailbox: 'inbox', pageSize: 10 }))
  assert.equal(list.envelopes.length, 1)
  assert.equal(list.envelopes[0].seen, true)
  assert.equal(list.envelopes[0].from, 'Alice <alice@example.org>')

  const read = parse(await call(wb, 'mail_read', { id: ENVELOPE.id, markSeen: true }))
  assert.equal(read.message.subject, '合同')
  assert.equal(read.message.attachments[0].filename, 'contract.pdf')
})

test('mail_compose：默认存草稿，send=true 才发送', async (t) => {
  const { wb } = await setup(t)
  const draft = parse(await call(wb, 'mail_compose', { to: 'bob@example.org', subject: 'hi', body: 'hello' }))
  assert.equal(draft.message, 'Message successfully saved')
  const sent = parse(await call(wb, 'mail_compose', { to: 'bob@example.org', subject: 'hi', body: 'hello', send: true }))
  assert.equal(sent.message, 'Message successfully sent')
})

test('mail_compose：把客户端解析出的 draftId 原样交给调用方（契约：存草稿一定带 draftId 字段）', async (t) => {
  const seen = []
  const { wb } = await setup(t, {
    async compose(args) {
      seen.push(args)
      return { ok: true, sent: false, saved: true, message: 'Message successfully saved', draftMailbox: 'drafts', draftId: '42', draftResolved: 'unique', draftCandidates: [] }
    },
  })
  const draft = parse(await call(wb, 'mail_compose', { to: 'bob@example.org', subject: 'hi', body: 'hello' }))
  assert.equal(draft.draftId, '42')
  assert.equal(draft.draftMailbox, 'drafts')
  assert.equal(draft.draftResolved, 'unique')
  assert.equal(seen[0].send, false, '存草稿不应带 send=true')
})

test('mail_compose：draftResolved 不是 unique 时，候选一并透出（不假装知道是哪封）', async (t) => {
  const { wb } = await setup(t, {
    async compose() {
      return {
        ok: true, sent: false, saved: true, message: 'Message successfully saved',
        draftMailbox: 'drafts', draftId: null, draftResolved: 'ambiguous',
        draftCandidates: [{ id: '7', subject: 'A', date: 'd1' }, { id: '8', subject: 'B', date: 'd2' }],
      }
    },
  })
  const draft = parse(await call(wb, 'mail_compose', { to: 'bob@example.org', subject: 'hi', body: 'hello' }))
  assert.equal(draft.draftId, null)
  assert.equal(draft.draftResolved, 'ambiguous')
  assert.deepEqual(draft.draftCandidates.map((c) => c.id), ['7', '8'])
})

test('mail_send_draft：直接用 mail_compose 给的 draftId 发同一封', async (t) => {
  const { wb } = await setup(t, {
    async compose() {
      return { ok: true, sent: false, saved: true, message: 'saved', draftMailbox: 'drafts', draftId: '42', draftResolved: 'unique', draftCandidates: [] }
    },
  })
  const draft = parse(await call(wb, 'mail_compose', { to: 'bob@example.org', subject: 'hi', body: 'hello' }))
  const sent = parse(await call(wb, 'mail_send_draft', { id: draft.draftId, mailbox: draft.draftMailbox }))
  assert.equal(sent.sent, true)
  assert.equal(sent.id, '42')
})

test('mail_send_draft：把已存在的草稿原样发出', async (t) => {
  const { wb } = await setup(t)
  const sent = parse(await call(wb, 'mail_send_draft', { id: ENVELOPE.id, mailbox: 'drafts' }))
  assert.equal(sent.sent, true)
  assert.equal(sent.draftRemoved, true)
  const kept = parse(await call(wb, 'mail_send_draft', { id: ENVELOPE.id, removeDraft: false }))
  assert.equal(kept.draftRemoved, false)
})

test('REST：status / mailboxes / message / 静态页', async (t) => {
  const { url } = await setup(t)
  const status = await (await fetch(`${url}/api/status`)).json()
  assert.equal(status.ok, true)
  assert.equal(status.configFound, true)
  assert.equal(status.version, 'himalaya 2.2.1-test')
  assert.equal(status.accounts[0].name, 'test')

  const boxes = await (await fetch(`${url}/api/mailboxes`)).json()
  assert.equal(boxes.mailboxes[0].id, 'inbox')

  const msg = await (await fetch(`${url}/api/message?id=${encodeURIComponent(ENVELOPE.id)}`)).json()
  assert.equal(msg.message.subject, '合同')

  const page = await fetch(`${url}/`)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /邮件工作台/)
})

test('附件：服务端下载后以字节流回浏览器', async (t) => {
  const { url } = await setup(t)
  const r = await fetch(`${url}/api/attachment?id=${encodeURIComponent(ENVELOPE.id)}&attId=3`)
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-disposition'), /contract\.pdf/)
  assert.equal(await r.text(), '%PDF')
})

test('错误映射：no_config → 503 且带可行动 hint', async (t) => {
  const { url } = await setup(t, {
    async envelopes() { throw new MailError('no_config', 'Himalaya 配置不存在', '创建 config.toml 或设置 HIMALAYA_CONFIG') },
  })
  const r = await fetch(`${url}/api/envelopes?mailbox=inbox`)
  assert.equal(r.status, 503)
  const body = await r.json()
  assert.equal(body.ok, false)
  assert.equal(body.code, 'no_config')
  assert.match(body.hint, /config\.toml/)
})

test('描述符：12 条与能力清单一致', async (t) => {
  const { published } = await setup(t)
  assert.equal(MAIL_DESCRIPTORS.length, 12)
  assert.equal(published.length, 12)
  const names = published.map((e) => e.descriptor?.name ?? e.name ?? e.id)
  assert.deepEqual(names.sort(), MAIL_DESCRIPTORS.map((d) => d.name).sort())
})

/* ---- 附件资产桥：接上文件中心与缺席降级 ---- */

function fakeFileCenter() {
  const puts = []
  return {
    puts,
    async put(buffer, input = {}) {
      const fileId = `fid-${puts.length + 1}`
      puts.push({ buffer, input })
      return { ref: `@file/${fileId}`, fileId, sha256: `sha-${puts.length}` }
    },
    async materialize(ref) {
      return { path: path.join(os.tmpdir(), `materialized-${String(ref).replace('@file/', '')}.pdf`) }
    },
  }
}

test('mail_save_attachment：接上 fileCenter 后附件变成 @file 引用', async (t) => {
  const fc = fakeFileCenter()
  const { wb } = await setup(t, { fileCenter: fc })
  const out = parse(await call(wb, 'mail_save_attachment', { id: ENVELOPE.id }))

  assert.equal(out.ok, true)
  assert.equal(out.fileCenter, true)
  assert.equal(out.registerFailed, undefined, '全部登记成功时不该有失败计数')
  assert.equal(out.attachments[0].ref, '@file/fid-1')
  assert.equal(out.attachments[0].filename, 'contract.pdf')
  assert.match(out.attachments[0].path, /contract\.pdf$/, '落盘路径仍要回，供只认路径的消费者使用')
  assert.ok(fs.existsSync(out.attachments[0].path), '文件确实落盘了')
  assert.equal(fc.puts[0].buffer.toString(), '%PDF')
  assert.equal(fc.puts[0].input.producer, 'mail-workbench')
  assert.deepEqual(fc.puts[0].input.meta, { messageId: ENVELOPE.id })
})

test('mail_save_attachment：fileCenter 缺席时降级为只落盘，并提示原因', async (t) => {
  const { wb } = await setup(t)
  const out = parse(await call(wb, 'mail_save_attachment', { id: ENVELOPE.id }))

  assert.equal(out.ok, true)
  assert.equal(out.fileCenter, false)
  assert.equal(out.attachments[0].ref, undefined)
  assert.match(out.attachments[0].path, /contract\.pdf$/)
  assert.match(out.hint, /文件中心/)
})

test('mail_compose：@file 引用在发送前物化成路径', async (t) => {
  const fc = fakeFileCenter()
  const { wb, hm } = await setup(t, { fileCenter: fc })
  await call(wb, 'mail_compose', {
    to: 'a@example.com',
    subject: '合同',
    body: '见附件',
    attachments: ['C:\\tmp\\local.pdf', '@file/fid-9'],
  })

  const expected = [
    'C:\\tmp\\local.pdf',
    path.join(os.tmpdir(), 'materialized-fid-9.pdf'),
  ]
  assert.deepEqual(hm.calls.compose.at(-1).attachments, expected)
})

test('/api/config：向 UI 汇报 fileCenter 是否就绪', async (t) => {
  const { url } = await setup(t, { fileCenter: fakeFileCenter() })
  const body = await (await fetch(`${url}/api/config`)).json()
  assert.equal(body.fileCenter, true)

  const off = await setup(t)
  const body2 = await (await fetch(`${off.url}/api/config`)).json()
  assert.equal(body2.fileCenter, false)
})
