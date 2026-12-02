#!/usr/bin/env node
/**
 * 基准 worker：在独立进程里跑一种模式，输出一行 JSON。
 *
 * 模式：
 *   old        15 个 skill 包各用自己的 lib/index.mjs + lib/provider.mjs 注册
 *   new        15 个 skill 包走 foundation ABI（skillProvider + 内核 mount）
 *   fault-old  契约文件缺失时旧实现的反应（静默降级）
 *   fault-new  契约文件缺失时新实现的反应（加载期失败 + 零残留）
 *
 * 独立进程是必须的：ESM 模块缓存与 JIT 预热会污染同进程对比。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const LEGACY = path.join(HERE, 'fixtures', 'legacy')
const MODE = process.argv[2]

/** 扫描三个 bridge 的生成 skill 包（每个包一个 skill 目录）。 */
function discoverSkillPackages() {
  const out = []
  for (const bridge of ['browser', 'canvas', 'ppt']) {
    const dir = path.join(ROOT, 'layers/l3-suites', bridge, 'artifacts', 'plugin')
    if (!fs.existsSync(dir)) continue
    for (const name of fs.readdirSync(dir)) {
      if (!name.includes('-skill-')) continue
      const pkgDir = path.join(dir, name)
      const manifest = path.join(pkgDir, 'package.json')
      const skillsDir = path.join(pkgDir, 'skills')
      if (!fs.existsSync(manifest) || !fs.existsSync(skillsDir)) continue
      const skillDirs = fs.readdirSync(skillsDir).filter((item) => {
        return fs.existsSync(path.join(skillsDir, item, 'SKILL.md'))
      })
      if (!skillDirs.length) continue
      const contractDir = path.join(pkgDir, 'contract')
      const contractFile = fs.existsSync(contractDir)
        ? fs.readdirSync(contractDir).find((file) => file.endsWith('.json')) || null
        : null
      out.push({ pkgDir, name, skill: skillDirs[0], contractFile })
    }
  }
  return out
}

function fakeCtx() {
  const providers = []
  return {
    providers,
    ctx: {
      skills: {
        registerProvider(factory) {
          providers.push(factory())
          return () => {}
        },
      },
    },
  }
}

/** 为每个包铺一份冻结点：保持「15 个独立模块实例」的原始成本。 */
function stageLegacy(packages) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-legacy-'))
  const staged = packages.map((item, index) => {
    const dir = path.join(base, String(index))
    fs.mkdirSync(dir, { recursive: true })
    fs.copyFileSync(path.join(LEGACY, 'index.mjs'), path.join(dir, 'index.mjs'))
    fs.copyFileSync(path.join(LEGACY, 'provider.mjs'), path.join(dir, 'provider.mjs'))
    return { item, entry: path.join(dir, 'index.mjs') }
  })
  return { base, staged }
}

function legacyConfig(item) {
  return {
    assetRoot: path.join(item.pkgDir, 'skills'),
    skillDirs: [item.skill],
    providerName: 'dsh-' + item.name.split('/').pop(),
    contractRoot: path.join(item.pkgDir, 'contract'),
    contractFile: item.contractFile,
    contractNote: (version, skillName) => `契约：${skillName} ${version}`,
  }
}

async function modeOld(packages) {
  const fake = fakeCtx()
  const { base, staged } = stageLegacy(packages)
  try {
    const t0 = performance.now()
    const modules = []
    for (const { entry } of staged) {
      modules.push(await import(pathToFileURL(entry).href))
    }
    const t1 = performance.now()
    modules.forEach((mod, index) => mod.apply(fake.ctx, legacyConfig(staged[index].item)))
    const t2 = performance.now()
    let skills = 0
    for (const provider of fake.providers) {
      const list = await provider.list()
      skills += list.length
      for (const candidate of list) await provider.get(candidate)
    }
    const t3 = performance.now()
    return { importMs: t1 - t0, registerMs: t2 - t1, readMs: t3 - t2, totalMs: t3 - t0, providers: fake.providers.length, skills }
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
}

async function modeNew(packages) {
  const fake = fakeCtx()
  const t0 = performance.now()
  const abi = await import(pathToFileURL(path.join(ROOT, 'layers', 'l0-foundation', 'capyclaw-foundation', 'abi', 'index.mjs')).href)
  const { createKernel } = await import(pathToFileURL(path.join(ROOT, 'layers', 'l0-foundation', 'capyclaw-foundation', 'lib', 'kernel.mjs')).href)
  const kernel = createKernel(fake.ctx)
  const t1 = performance.now()

  const specs = []
  for (const item of packages) {
    const impl = abi.skillProvider({
      skill: `./skills/${item.skill}`,
      ...(item.contractFile ? { contract: `./contract/${item.contractFile}` } : {}),
    })
    const spec = abi.definePlugin({ name: item.name.replace(/^@capyclaw\//, ''), implements: [impl] })
    specs.push({ spec, baseUrl: pathToFileURL(path.join(item.pkgDir, 'plugin.mjs')).href })
  }
  for (const { spec, baseUrl } of specs) kernel.os.mount(spec, {}, { baseUrl })
  const t2 = performance.now()

  let skills = 0
  for (const provider of fake.providers) {
    const list = await provider.list()
    skills += list.length
    for (const candidate of list) await provider.get(candidate)
  }
  const t3 = performance.now()
  return { importMs: t1 - t0, registerMs: t2 - t1, readMs: t3 - t2, totalMs: t3 - t0, providers: fake.providers.length, skills }
}

function corruptContractDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-contract-'))
  fs.writeFileSync(path.join(dir, 'browser-contract.json'), '{ this is not valid json')
  return dir
}

async function modeFaultOld(packages) {
  const target = packages.find((item) => item.name.includes('browser-skill-api')) || packages[0]
  const fake = fakeCtx()
  const corrupt = corruptContractDir()
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-empty-'))
  const { base, staged } = stageLegacy([target])
  try {
    const mod = await import(pathToFileURL(staged[0].entry).href)

    /* 故障 A：契约文件损坏（旧实现 catch 掉，静默降级） */
    let corruptSurfaced = false
    let corruptCode = null
    try {
      mod.apply(fake.ctx, { ...legacyConfig(target), contractRoot: corrupt })
    } catch (error) {
      corruptSurfaced = true
      corruptCode = error.code || null
    }
    const corruptMounted = fake.providers.length > 0

    /* 故障 B：技能目录不存在（旧实现抛裸 Error，无错误码） */
    const fakeB = fakeCtx()
    let missingSurfaced = false
    let missingCode = null
    let missingName = null
    try {
      mod.apply(fakeB.ctx, { ...legacyConfig(target), assetRoot: empty })
    } catch (error) {
      missingSurfaced = true
      missingCode = error.code || null
      missingName = error.name
    }

    return {
      corruptContract: { surfaced: corruptSurfaced, mounted: corruptMounted, silent: !corruptSurfaced && corruptMounted, code: corruptCode },
      missingSkill: { surfaced: missingSurfaced, mounted: fakeB.providers.length > 0, code: missingCode, errorName: missingName },
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
    fs.rmSync(corrupt, { recursive: true, force: true })
    fs.rmSync(empty, { recursive: true, force: true })
  }
}

async function modeFaultNew(packages) {
  const target = packages.find((item) => item.name.includes('browser-skill-api')) || packages[0]
  const abi = await import(pathToFileURL(path.join(ROOT, 'layers', 'l0-foundation', 'capyclaw-foundation', 'abi', 'index.mjs')).href)
  const { createKernel } = await import(pathToFileURL(path.join(ROOT, 'layers', 'l0-foundation', 'capyclaw-foundation', 'lib', 'kernel.mjs')).href)

  /* 故障 A：契约文件损坏（新实现加载期失败，零残留） */
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-new-'))
  fs.mkdirSync(path.join(temp, 'skills'), { recursive: true })
  fs.cpSync(path.join(target.pkgDir, 'skills', target.skill), path.join(temp, 'skills', target.skill), { recursive: true })
  fs.mkdirSync(path.join(temp, 'contract'), { recursive: true })
  const contractName = target.contractFile || 'browser-contract.json'
  fs.writeFileSync(path.join(temp, 'contract', contractName), '{ this is not valid json')
  const baseUrl = pathToFileURL(path.join(temp, 'plugin.mjs')).href

  const fakeA = fakeCtx()
  const kernelA = createKernel(fakeA.ctx)
  let corruptSurfaced = false
  let corruptCode = null
  try {
    const spec = abi.definePlugin({
      name: 'fault-contract',
      implements: [abi.skillProvider({ skill: `./skills/${target.skill}`, contract: `./contract/${contractName}` })],
    })
    kernelA.os.mount(spec, {}, { baseUrl })
  } catch (error) {
    corruptSurfaced = true
    corruptCode = error.code || null
  }

  /* 故障 B：技能目录不存在（结构化错误码） */
  const fakeB = fakeCtx()
  const kernelB = createKernel(fakeB.ctx)
  let missingSurfaced = false
  let missingCode = null
  try {
    const spec = abi.definePlugin({
      name: 'fault-missing',
      implements: [abi.skillProvider({ skill: './skills/does-not-exist' })],
    })
    kernelB.os.mount(spec, {}, { baseUrl })
  } catch (error) {
    missingSurfaced = true
    missingCode = error.code || null
  }

  fs.rmSync(temp, { recursive: true, force: true })
  return {
    corruptContract: {
      surfaced: corruptSurfaced,
      mounted: kernelA.os.report().plugins.length > 0,
      silent: !corruptSurfaced && kernelA.os.report().plugins.length > 0,
      code: corruptCode,
    },
    missingSkill: {
      surfaced: missingSurfaced,
      mounted: kernelB.os.report().plugins.length > 0,
      code: missingCode,
      errorName: missingCode ? 'AbiError' : null,
    },
  }
}

const packages = discoverSkillPackages()
let result
if (MODE === 'old') result = await modeOld(packages)
else if (MODE === 'new') result = await modeNew(packages)
else if (MODE === 'fault-old') result = await modeFaultOld(packages)
else if (MODE === 'fault-new') result = await modeFaultNew(packages)
else {
  console.error(`未知模式: ${MODE}`)
  process.exit(2)
}

result.mode = MODE
result.packages = packages.length
result.heapMB = Number((process.memoryUsage().heapUsed / 1048576).toFixed(2))
console.log(JSON.stringify(result))
