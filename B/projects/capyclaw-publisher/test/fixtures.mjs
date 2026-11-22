/**
 * 测试夹具：内存里造 tar.gz、起一个真 HTTP server 跑路由。
 *
 * 不依赖系统 tar/zip：测试要能在任何装有 Node 的机器上跑，也不想让「造一个非法压缩包」
 * 这种用例取决于本机工具的行为。
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

/*
 * staging 目录落在 %LOCALAPPDATA%\capyclaw-publisher\drop。测试不该往用户真实的
 * 数据目录里丢东西（有几个用例本来就故意「保留 staging 供重试」），所以这里统一
 * 把它指到一个临时沙箱，进程退出时删掉。设了 PUBLISHER_TEST_KEEP_STORE=1 可保留现场排查。
 */
if (!process.env.PUBLISHER_TEST_KEEP_STORE) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-test-'))
  process.env.LOCALAPPDATA = sandbox
  process.env.XDG_DATA_HOME = sandbox
  process.on('exit', () => {
    try { fs.rmSync(sandbox, { recursive: true, force: true }) } catch {}
  })
}

function octal(value, width) {
  return `${value.toString(8).padStart(width - 1, '0')}\0`
}

function tarHeader(name, size) {
  const header = Buffer.alloc(512, 0)
  header.write(name.slice(0, 100), 0, 100, 'utf8')
  header.write(octal(0o644, 8), 100, 8, 'ascii')
  header.write(octal(0, 8), 108, 8, 'ascii')
  header.write(octal(0, 8), 116, 8, 'ascii')
  header.write(octal(size, 12), 124, 12, 'ascii')
  header.write(octal(Math.floor(Date.now() / 1000), 12), 136, 12, 'ascii')
  header.write('        ', 148, 8, 'ascii')
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')

  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
  header.write('\0 ', 154, 2, 'ascii')
  return header
}

/** files: [{ name, content }] → tar.gz 的 Buffer。 */
export function makeTarGz(files) {
  const chunks = []
  for (const file of files) {
    const body = Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content), 'utf8')
    chunks.push(tarHeader(file.name, body.length), body)
    const padding = (512 - (body.length % 512)) % 512
    if (padding) chunks.push(Buffer.alloc(padding, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

/** 一个能直接拖进来的最小插件包（name/version 可改，extra 覆盖 package.json 字段）。 */
export function pluginArchive({ dir = 'pkg', manifest = {}, extraFiles = [] } = {}) {
  const pkg = {
    name: '@test/demo-plugin',
    version: '0.1.0',
    main: 'index.js',
    publishConfig: { access: 'public' },
    engines: { dsh: '^0.2.0-rc.2' },
    dsh: { bundle: { patch: 'cordis.patch.yml' } },
    ...manifest,
  }
  const files = [
    { name: `${dir}/package.json`, content: `${JSON.stringify(pkg, null, 2)}\n` },
    { name: `${dir}/index.js`, content: 'export const name = "demo"\n' },
    { name: `${dir}/cordis.patch.yml`, content: 'insert:\n  - id: demo\n    name: "@test/demo-plugin"\n' },
    ...extraFiles.map((file) => ({ name: `${dir}/${file.name}`, content: file.content })),
  ]
  return { buffer: makeTarGz(files), manifest: pkg }
}

/* fetch 规范里的 bad port 清单（undici 对这些端口直接拒绝连接，报 "bad port"）。 */
const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 138, 139, 143,
  161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556,
  563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 5060,
  5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
])

/** 起一个真 HTTP server，把 routes 的四个处理器挂到 /publisher-drop/* 上。 */
export async function serveRoutes(routes) {
  const handlers = routes?.handlers || routes
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    const name = pathname.startsWith('/publisher-drop/') ? pathname.slice('/publisher-drop/'.length) : ''
    const handler = handlers[name]
    if (typeof handler !== 'function') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"ok":false,"error":"not-found"}')
      return
    }
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((error) => {
        if (res.headersSent) return
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'handler-crashed', message: String(error?.message || error) }))
      })
  })

  /* listen(0) 由系统派端口；本机动态端口范围（1024 起）可能撞上 fetch 的 bad port
   * （如 6000/6666/10080），undici 会直接拒连。撞上就换一个，最多重试 8 次。 */
  for (let attempt = 0; ; attempt += 1) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    if (!FETCH_BAD_PORTS.has(server.address().port) || attempt >= 8) break
    await new Promise((resolve) => server.close(resolve))
  }
  const origin = `http://127.0.0.1:${server.address().port}`
  return {
    origin,
    async close() {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

/** 假 npm：按 argv 返回结果，顺带记录调用序列。 */
export function fakeNpm({
  versions = [],
  latest = versions[versions.length - 1] ?? null,
  publishStatus = 0,
  publishStderr = '',
  viewStatus = null,
  delayMs = 0,
  user = 'tester',
} = {}) {
  const calls = []
  const npm = async (args) => {
    calls.push(args.join(' '))
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs))

    if (args[0] === 'whoami') return { status: 0, stdout: `${user}\n`, stderr: '' }
    if (args[0] === 'publish') {
      return { status: publishStatus, stdout: publishStatus === 0 ? '{"ok":true}' : '', stderr: publishStderr }
    }
    if (args[0] === 'view') {
      if (viewStatus !== null) return { status: viewStatus, stdout: '', stderr: 'npm error code E500' }
      const target = String(args[1] || '')
      const at = target.lastIndexOf('@')
      if (at > 0) return { status: 0, stdout: `${target.slice(at + 1)}\n`, stderr: '' }
      if (versions.length === 0) return { status: 1, stdout: '', stderr: 'npm error code E404' }
      return {
        status: 0,
        stdout: JSON.stringify({ versions, 'dist-tags': { latest } }),
        stderr: '',
      }
    }
    return { status: 1, stdout: '', stderr: 'unexpected npm call' }
  }
  return { npm, calls }
}

/** POST 一段原始字节。 */
export function postBytes(origin, route, buffer, { filename = 'package.tgz', headers = {} } = {}) {
  return fetch(`${origin}/publisher-drop/${route}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-dsh-filename': encodeURIComponent(filename),
      ...headers,
    },
    body: buffer,
  })
}

/** POST 一段 JSON。 */
export function postJson(origin, route, payload, { headers = {} } = {}) {
  return fetch(`${origin}/publisher-drop/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  })
}
