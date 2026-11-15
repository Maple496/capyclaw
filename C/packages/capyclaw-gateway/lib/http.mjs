/**
 * HTTP 小工具：统一响应形状、定长 token 比较、JSON body 读取。
 *
 * 这里的每一条都抄自 `capyclaw-service-broker/lib/control.mjs`——那套已经在
 * 真机上跑过「只接受 loopback + 定长比较 + 不回 CORS 头」，没有必要重新发明。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { gatewayHome } from './store.mjs'

const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/

export function isLoopback(address) {
  return LOOPBACK.test(String(address || '').replace(/^\[|\]$/g, ''))
}

export function send(res, status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  const payload = Buffer.from(text, 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  })
  res.end(payload)
}

export function sendText(res, status, text, contentType, headers = {}) {
  const payload = Buffer.from(String(text), 'utf8')
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': payload.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  })
  res.end(payload)
}

/** 读 JSON body；超限/坏 JSON 都抛出可读错误（调用方映射成 4xx）。 */
export function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error(`body 超过 ${limit} 字节`), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(Object.assign(new Error('body 不是合法 JSON'), { status: 400 }))
      }
    })
    req.on('error', (error) => reject(Object.assign(error, { status: 400 })))
  })
}

export function gatewayTokenPath() {
  return process.env.DSH_GATEWAY_TOKEN_FILE || path.join(gatewayHome(), 'gateway-token')
}

/**
 * token 解析顺序：显式 → env → 文件（不存在就生成 0600 文件）→ 进程内随机。
 * 只返回 token 本身；文件位置单独暴露，方便用户自己去看。
 */
export function resolveToken(explicit) {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
  const fromEnv = process.env.DSH_GATEWAY_TOKEN
  if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim()
  const file = gatewayTokenPath()
  try {
    const existing = fs.readFileSync(file, 'utf8').trim()
    if (existing) return existing
  } catch { /* 下面生成 */ }
  const token = crypto.randomBytes(24).toString('hex')
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${token}\n`, { mode: 0o600 })
  } catch {
    /* 目录不可写（只读盘/权限）时退回进程内 token：本次进程仍可用，重启后失效。 */
  }
  return token
}

export function tokenMatches(expected, actual) {
  const a = Buffer.from(String(expected || ''), 'utf8')
  const b = Buffer.from(String(actual || ''), 'utf8')
  if (!a.length || a.length !== b.length) return false
  try {
    return crypto.timingSafeEqual(a, b)
  } catch {
    return false
  }
}
