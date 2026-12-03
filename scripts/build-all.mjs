#!/usr/bin/env node
/**
 * 并行构建四桥（ppt/canvas/browser/wall，清单 tooling/build/bridges.mjs）；各桥产物目录（layers/l3-suites/<id>/artifacts）互不相交。
 * 用法：node scripts/build-all.mjs [--check]
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BRIDGES, bridgeDir } from '../tooling/build/bridges.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const checkOnly = process.argv.includes('--check')

function runBridge(bridge) {
  const cwd = join(ROOT, 'layers/l3-suites', bridge.dir)
  const script = join(ROOT, bridgeDir(bridge.id), 'build', 'build-plugin.mjs')
  const args = [script, ...(checkOnly ? ['--check'] : [])]

  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => resolve({ name: bridge.id, code: 1, stdout, stderr: stderr + error.message + '\n' }))
    child.on('close', (code, signal) => resolve({ name: bridge.id, code: code ?? 1, signal, stdout, stderr }))
  })
}

function printOutput(name, stream, text) {
  for (const line of text.split(/\r?\n/)) {
    if (line) stream.write(`[${name}] ${line}\n`)
  }
}

const results = await Promise.all(BRIDGES.map(runBridge))
for (const result of results) {
  printOutput(result.name, process.stdout, result.stdout)
  printOutput(result.name, process.stderr, result.stderr)
  if (result.code !== 0) {
    process.stderr.write(`[${result.name}] 构建失败（exitCode=${result.code}${result.signal ? `, signal=${result.signal}` : ''}）\n`)
  }
}

if (results.some((result) => result.code !== 0)) process.exitCode = 1
