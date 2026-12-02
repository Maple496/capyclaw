/**
 * 技能扫描：SKILL.md 目录 → dsh skills provider。
 *
 * 这份实现是整个基石层里 skill-provider@1 的唯一实现。
 * 此前 15 个包各自复制了一份 provider.mjs（sha256 相同），
 * 迁移完成后由内核统一提供，应用包只声明目录。
 */
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const DEFAULT_RANK = 600

export function parseSkill(raw, path) {
  /* BOM 会让 /^---/ 匹配不到 frontmatter，误报「缺少 YAML frontmatter」。先剥掉。 */
  raw = raw.replace(/^\uFEFF/, '')
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  if (!frontmatter?.[1]) throw new Error(`skill ${path} 缺少 YAML frontmatter`)
  const meta = {}
  const lines = frontmatter[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i])
    if (!match) continue
    const key = match[1]
    let value = match[2].trim()
    /* 块标量 description: | / > ：旧实现把 '|' 本身当成描述直达 LLM，多行正文全丢。
     * 这里聚合后续缩进行，| 保留换行、> 折叠为空格，按 chomping 处理尾部空白。 */
    const block = /^([|>])([+-]?)$/.exec(value)
    if (block) {
      const body = []
      let j = i + 1
      for (; j < lines.length; j++) {
        const ln = lines[j]
        if (ln.trim() === '') { body.push(''); continue }
        if (/^\s/.test(ln)) body.push(ln)
        else break
      }
      i = j - 1
      const nonEmpty = body.filter((l) => l.trim() !== '')
      const minIndent = nonEmpty.length ? Math.min(...nonEmpty.map((l) => /^\s*/.exec(l)[0].length)) : 0
      const stripped = body.map((l) => l.slice(minIndent))
      let text = stripped.join(block[1] === '>' ? ' ' : '\n')
      if (block[2] !== '+') text = text.replace(/\s+$/, '')
      value = text
    } else {
      value = value.replace(/^['"]|['"]$/g, '').trim()
    }
    meta[key] = value
  }
  if (!meta.name || !meta.description) throw new Error(`skill ${path} 缺少 name/description`)
  if (!NAME_RE.test(meta.name)) throw new Error(`skill ${path} name 必须是 kebab-case`)
  return {
    name: meta.name,
    description: meta.description,
    whenToUse: meta.whenToUse || undefined,
    content: raw.slice(frontmatter[0].length).trim(),
  }
}

/**
 * @param {{
 *   assetRoot: string,
 *   skillDirs: string[],
 *   providerName?: string,
 *   rank?: number,
 *   contract?: { version: string } | null,
 *   contractNote?: (version: string, skillName: string) => string
 * }} config
 */
export function createSkillProvider(config) {
  const assetRoot = config.assetRoot
  if (!assetRoot || !isAbsolute(assetRoot)) throw new Error('createSkillProvider: assetRoot 必须是绝对路径')
  const rank = config.rank ?? DEFAULT_RANK
  const dirs = config.skillDirs || []
  if (!dirs.length) throw new Error('createSkillProvider: skillDirs 不能为空')

  const candidates = dirs.map((dir) => {
    if (!NAME_RE.test(dir)) throw new Error(`skill 目录名必须是 kebab-case：${dir}`)
    const directory = join(assetRoot, dir)
    const locator = join(directory, 'SKILL.md')
    const parsed = parseSkill(readFileSync(locator, 'utf8'), locator)
    if (parsed.name !== dir) throw new Error(`skill ${locator} name 必须是 ${dir}`)
    return {
      name: parsed.name,
      description: parsed.description,
      whenToUse: parsed.whenToUse,
      invocation: { modelInvocable: true, userInvocable: true },
      provider: config.providerName || 'dsh-plugin',
      source: 'bundled',
      rank,
      resourceBase: { kind: 'directory', path: directory.split(sep).join('/') },
      locator,
    }
  })

  const byName = new Map(candidates.map((candidate) => [candidate.name, candidate]))
  const noteFor = (name) => (config.contract && config.contractNote
    ? config.contractNote(config.contract.contractVersion ?? config.contract.version, name)
    : '')

  return {
    name: config.providerName || 'dsh-plugin',
    list: () => Promise.resolve(candidates),
    async get(candidate, options = {}) {
      const hit = byName.get(candidate.name)
      if (!hit) throw new Error(`未知 skill ${candidate.name}`)
      const raw = await readFile(hit.locator, { encoding: 'utf8', signal: options.signal })
      const parsed = parseSkill(raw, hit.locator)
      const { rank: _rank, locator: _locator, ...summary } = hit
      const note = noteFor(candidate.name)
      return { ...summary, content: parsed.content + (note ? `\n\n---\n\n${note}` : '') }
    },
  }
}
