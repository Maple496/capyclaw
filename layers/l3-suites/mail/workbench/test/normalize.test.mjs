import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import {
  parseJsonOutput, normalizeEnvelope, normalizeMessage, formatDateTime,
  configCandidates, resolveConfigPath, toList, pickNewDraft, MailError,
} from '../lib/himalaya.mjs'

test('parseJsonOutput：兼容纯 JSON 与日志前缀，坏输入返回 null', () => {
  assert.deepEqual(parseJsonOutput('{"a":1}'), { a: 1 })
  assert.deepEqual(parseJsonOutput('INFO something\n{"a":2}\n'), { a: 2 })
  assert.equal(parseJsonOutput('not json'), null)
  assert.equal(parseJsonOutput(''), null)
})

test('normalizeEnvelope：flags 归一化、seen/附件/地址文本', () => {
  const env = normalizeEnvelope({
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
  assert.equal(env.id, '1700000000.M1P1.fixture')
  assert.deepEqual(env.flags, ['seen'])
  assert.equal(env.seen, true)
  assert.equal(env.hasAttachment, true)
  assert.equal(env.fromText, 'Alice <alice@example.org>')
  assert.equal(env.toText, 'me@example.org')
  assert.equal(env.subject, '月报')
})

test('normalizeMessage：多部分正文 + 附件元数据', () => {
  const raw = {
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
          { name: 'content_type', value: { ContentType: { c_type: 'multipart', c_subtype: 'mixed', attributes: [] } } },
        ],
        is_encoding_problem: false,
        body: { Multipart: [1, 2] },
        offset_header: 0, offset_body: 0, offset_end: 0,
      },
      {
        headers: [{ name: 'content_type', value: { ContentType: { c_type: 'text', c_subtype: 'plain', attributes: [] } } }],
        body: { Text: '你好，附件是合同。' },
        offset_header: 0, offset_body: 100, offset_end: 150,
      },
      {
        headers: [
          { name: 'content_type', value: { ContentType: { c_type: 'application', c_subtype: 'pdf', attributes: [{ name: 'name', value: 'contract.pdf' }] } } },
          { name: 'content_disposition', value: { ContentType: { c_type: 'attachment', c_subtype: null, attributes: [{ name: 'filename', value: 'contract.pdf' }] } } },
        ],
        body: { Binary: [37, 80, 68, 70] },
        offset_header: 0, offset_body: 150, offset_end: 171,
      },
    ],
  }
  const msg = normalizeMessage(raw)
  assert.equal(msg.subject, '合同')
  assert.equal(msg.fromText, 'Alice <alice@example.org>')
  assert.equal(msg.date, '2026-11-26T09:05:00+08:00')
  assert.equal(msg.text, '你好，附件是合同。')
  assert.equal(msg.html, '')
  assert.deepEqual(msg.attachments, [{
    id: '3', filename: 'contract.pdf', mime: 'application/pdf', size: 21, inline: false,
  }])
})

test('formatDateTime：时区符号', () => {
  assert.equal(formatDateTime({ year: 2026, month: 1, day: 2, hour: 3, minute: 4, second: 5, tz_before_gmt: true, tz_hour: 5, tz_minute: 30 }), '2026-01-02T03:04:05-05:30')
})

test('配置候选：显式 HIMALAYA_CONFIG 优先，目录补 config.toml', () => {
  const env = { HIMALAYA_CONFIG: 'D:/mail/conf.toml', APPDATA: 'C:/Users/x/AppData/Roaming' }
  const list = configCandidates(env, 'C:/Users/x')
  assert.equal(list[0], 'D:/mail/conf.toml')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mail-cfg-'))
  const resolved = resolveConfigPath({ configPath: dir }, {}, 'C:/Users/x')
  assert.equal(resolved, path.join(dir, 'config.toml'))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('toList：逗号分隔/数组/去空', () => {
  assert.deepEqual(toList('a@x.com, b@x.com'), ['a@x.com', 'b@x.com'])
  assert.deepEqual(toList([' a ', '', 'b']), ['a', 'b'])
  assert.deepEqual(toList(null), [])
})

test('MailError：code/hint 保留', () => {
  const e = new MailError('no_config', 'missing', 'make one')
  assert.equal(e.code, 'no_config')
  assert.equal(e.hint, 'make one')
})

test('pickNewDraft：唯一新增 = 这次存的草稿，直接给出 draftId', () => {
  const before = new Set(['1', '2'])
  const after = [
    { id: '3', subject: '月报', date: '2026-11-27T10:00:00+08:00' },
    { id: '2', subject: '旧', date: '' },
    { id: '1', subject: '旧', date: '' },
  ]
  const r = pickNewDraft(before, after)
  assert.equal(r.draftResolved, 'unique')
  assert.equal(r.draftId, '3')
  assert.deepEqual(r.draftCandidates, [])
})

test('pickNewDraft：零新增时不编一个 id，如实说没认出来', () => {
  const r = pickNewDraft(new Set(['1', '2']), [{ id: '1' }, { id: '2' }])
  assert.equal(r.draftResolved, 'not-found')
  assert.equal(r.draftId, null)
  assert.deepEqual(r.draftCandidates, [])
})

test('pickNewDraft：多封新增（别的客户端同时存信）→ 列候选而不是猜一封', () => {
  const r = pickNewDraft(['1'], [
    { id: '7', subject: '并发 A', date: 'd1' },
    { id: '8', subject: '并发 B', date: 'd2' },
    { id: '1', subject: '旧', date: '' },
  ])
  assert.equal(r.draftResolved, 'ambiguous')
  assert.equal(r.draftId, null)
  assert.deepEqual(r.draftCandidates.map((c) => c.id), ['7', '8'])
  assert.equal(r.draftCandidates[0].subject, '并发 A')
})

test('pickNewDraft：id 类型不一致（数字 vs 字符串）不应误判为新增', () => {
  const r = pickNewDraft([1, 2], [{ id: '1' }, { id: '2' }])
  assert.equal(r.draftResolved, 'not-found')
  assert.equal(r.draftId, null)
})

test('pickNewDraft：空输入不抛错', () => {
  assert.equal(pickNewDraft(null, null).draftResolved, 'not-found')
  assert.equal(pickNewDraft(undefined, undefined).draftId, null)
})
