/**
 * 扫描可见性：让「扫文件系统」的闸与「git 索引」保持一致。
 *
 * 为什么需要：check:exports / check:foundation / gen-registry 都是直接
 * readdir 遍历磁盘。本地开发机上，被 .gitignore 忽略的目录（未准入的
 * layers/l3-suites/ink/、archive/official/capyclaw-ink-capture/）依然在磁盘上，
 * 于是：
 *   - 闸的计数与 CI 不一致（本机 26 包 / CI 25 包），让人误判是否全绿；
 *   - 发现集只靠 private:true 偶挡住未准入包——那是运气，不是设计。
 *
 * 判据取「git 是否跟踪该路径」而不是「.gitignore 写了什么」：
 * ignore 规则会变（解除准入时删一行就行），但跟踪状态的语义始终是
 * 「这份东西是否属于本仓」。未跟踪 = 不属于 = 不参与闸与发布集。
 *
 * 实现取舍：不调 `git check-ignore` 逐路径（数千次子进程，慢且易碎）；
 * 改为一次性拿 `git ls-files` 的顶层前缀集合，用**跟踪覆盖**判断：
 * 一个目录若既不在跟踪列表顶层、又不是部分跟踪的子目录，即视为不可见。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** 本模块只用于开发/CI 检查；git 不可用时退化为「全部可见」，不改变原有行为。 */
function gitAvailable(root) {
  const result = spawnSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (result.status !== 0 || String(result.stdout).trim() !== 'true') return false
  /* 还必须确认 root 就是工作树根：仓内子目录（如 node_modules/ 下的临时目录）
   * 虽然也在工作树里，但用它做相对路径会把所有路径判成仓外。 */
  const top = spawnSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (top.status !== 0) return false
  try {
    return fs.realpathSync(String(top.stdout).trim()).toLowerCase() === fs.realpathSync(root).toLowerCase()
  } catch {
    return false
  }
}

/**
 * 返回一个判定函数：`isVisible(absPath) => boolean`。
 *
 * 语义：absPath 是**目录**时，判断该目录子树里是否至少有被 git 跟踪的东西；
 * 是文件时，判断该文件本身是否被跟踪。
 *
 * 注意：仓库根与已知的顶层目录（packages / tools / extensions / projects）
 * 自身恒为可见，否则遍历入口会被直接挡掉。
 */
/** 同一进程内每种降级原因只提示一次，避免每个扫描闸都刷一行。 */
const warned = new Set()

/**
 * 降级处理：本地默认「点名 + 继续」，CI 用 `DSH_VISIBILITY_STRICT=1` 把降级直接变成硬失败。
 * 为什么需要 strict：全量扫描闸依赖 git 索引；索引不可用时退回「全部可见」会让
 * 包计数与 CI 不一致，历史上有过静默误判。CI 里没有「本地环境」可言，降级就是故障。
 */
function failOrWarn(key, message) {
  if (process.env.DSH_VISIBILITY_STRICT === '1') {
    throw new Error(message + '（DSH_VISIBILITY_STRICT=1）')
  }
  if (!warned.has(key)) {
    warned.add(key)
    console.warn(message)
  }
}

function degraded(reason) {
  failOrWarn(
    reason,
    `[visibility] ${reason}；本次按磁盘内容扫描，包计数/发现集可能与 CI 不一致。`,
  )
  return {
    enabled: false,
    reason,
    isVisible: () => true,
    /** git 不可用时不提供过滤，调用方保持原行为。 */
    filter: (entries) => entries,
  }
}

export function createVisibility(root) {
  if (!gitAvailable(root)) {
    /* 以前这里静默返回「全部可见」：本地沙箱禁用子进程时，check:ports 会扫到
     * gitignore 的 ink 并误报，而人看不出原因是 git 不可用。降级可以，但必须点名。 */
    return degraded('git 不可用（或 root 不是工作树根），无法按跟踪状态过滤')
  }

  /* 一次性拿到全部跟踪路径。仓内约 1100 个文件，单次调用足够快。 */
  const result = spawnSync('git', ['-C', root, 'ls-files', '-z'], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.status !== 0) {
    return degraded('git ls-files 失败，无法读取跟踪列表')
  }

  const tracked = new Set(
    String(result.stdout).split('\0').filter(Boolean).map((p) => p.split('\\').join('/')),
  )

  /* 索引与磁盘布局脱节检测：仓做过大重构（目录整体搬迁）但索引还没提交时，
   * 跟踪列表里的顶层目录一个都不在磁盘上，所有扫描器都会"看到 0 个插件"，
   * 然后把豁免表条目全报成"不存在"。这种失败极具误导性，必须点名。 */
  /* 索引与磁盘布局脱节检测：仓做过大重构（目录整体搬迁）但索引还没提交时，
   * 索引里大部分路径在磁盘上已经不存在，扫描器会"看到 0 个插件"，然后把
   * 豁免表条目全报成"不存在"。这种失败极具误导性，必须点名。
   * 判据用"索引里还有多少路径真实存在"，而不是顶层目录名——重构后 docs/、
   * scripts/ 这类目录名会重叠，用名字判断会漏报。 */
  const staleIndex = (() => {
    if (!tracked.size) return false
    const sample = [...tracked].slice(0, 200)
    let missing = 0
    for (const rel of sample) {
      if (!fs.existsSync(path.join(root, rel))) missing++
    }
    return sample.length > 0 && missing / sample.length > 0.3
  })()
  if (staleIndex) {
    /* 索引不可信时**不要**拿它当过滤依据：否则每个扫描闸都会看到 0 个包，再把
     * 豁免表逐条报成"包不存在"，一屏假红掩掉真问题（2026-11-09 实际踩过）。
     * 正确做法是退回"全部可见"——扫描的是磁盘事实，同时点名索引需要更新。
     * CI 里索引脱节是硬故障（checkout 不会给你一个陈旧索引），strict 下直接失败。 */
    failOrWarn(
      'stale-index',
      '[visibility] git 索引已与磁盘脱节（大多数跟踪路径在磁盘上不存在），本次检查改为按磁盘内容扫描；'
      + '提交前请先 `git add -A` 让索引跟上目录重构。',
    )
    /* 但"仓内/仓外"这条 containment 不变量必须保住：降级只放宽"是否入库"，
     * 不能把仓外路径也当成可见——那会让扫描器顺着 `..` 走出仓库。 */
    const rootAbs = path.resolve(root)
    const inside = (absPath) => {
      const relPath = path.relative(rootAbs, path.resolve(absPath))
      return !relPath.startsWith('..')
    }
    return {
      enabled: false,
      stale: true,
      isVisible: inside,
      filter: (entries) => entries,
    }
  }

  /** 把绝对路径转成仓内 posix 相对路径；仓外路径返回 null，仓根本身返回 ''。 */
  function rel(absPath) {
    const relPath = path.relative(root, path.resolve(absPath))
    if (relPath.startsWith('..')) return null
    return relPath.split('\\').join('/')
  }

  /** 该相对路径下是否有任何被跟踪的文件（含其子目录）。 */
  function hasTrackedDescendant(relPath) {
    if (tracked.has(relPath)) return true
    const prefix = relPath + '/'
    for (const file of tracked) {
      if (file.startsWith(prefix)) return true
    }
    return false
  }

  function isVisible(absPath) {
    const relPath = rel(absPath)
    if (relPath === null) return false
    if (relPath === '') return true
    return hasTrackedDescendant(relPath)
  }

  return {
    enabled: true,
    isVisible,
    /** 过滤 readdir 结果：只保留子树中含被跟踪文件的目录。 */
    filter(entries, parentAbsPath) {
      return entries.filter((entry) => isVisible(path.join(parentAbsPath, entry.name)))
    },
  }
}
