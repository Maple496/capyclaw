#!/usr/bin/env node
/**
 * 生成 src/icon.svg（插件列表里那个方形头像）——从 src/logo.svg 直接长出来。
 *
 *   node build/make-icon.mjs
 *
 * logo.svg 是 96 单位画布、四周留 3 单位透明边；icon.svg 要把同一份路径塞进
 * 512 的圆角底板里，所以这里只做一件事：剥掉 logo 的 <svg> 外壳，套一层
 * transform 缩放平移，再垫一块圆角底。
 *
 * 底板颜色沿用改造前的 #FCF7EE（奶油色），头像取画布 80%，四周各留 10%。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', 'src')

const SIZE = 512
const RADIUS = 112
const TILE = '#FCF7EE'
const FILL = 0.8 // 头像占画布的 80%
const ART_MIN = 3 // logo.svg 里的透明边
const ART_MAX = 93

const logo = readFileSync(join(SRC, 'logo.svg'), 'utf8')
const inner = logo
  .replace(/^[\s\S]*?<svg[^>]*>/, '')
  .replace(/<\/svg>\s*$/, '')
  .replace(/\s+id="[^"]*"/g, '')
  .trim()

const scale = (SIZE * FILL) / (ART_MAX - ART_MIN)
const center = (ART_MIN + ART_MAX) / 2
const shift = SIZE / 2 - center * scale
const n = (v) => Number(v.toFixed(4))

const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SIZE} ${SIZE}" width="${SIZE}" height="${SIZE}">
  <!-- 由 build/make-icon.mjs 从 logo.svg 生成，别手改 -->
  <rect x="0" y="0" width="${SIZE}" height="${SIZE}" rx="${RADIUS}" fill="${TILE}"/>
  <g transform="translate(${n(shift)} ${n(shift)}) scale(${n(scale)})">
${inner
  .split('\n')
  .map((line) => '    ' + line.trim())
  .join('\n')}
  </g>
</svg>
`

writeFileSync(join(SRC, 'icon.svg'), icon)
console.log(`icon.svg 已生成：${Buffer.byteLength(icon)} B，scale ${n(scale)}，translate ${n(shift)}`)
