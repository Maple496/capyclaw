/**
 * 扫描可见性：让「扫文件系统」的闸与「git 索引」保持一致。
 *
 * 为什么需要：check:exports / check:foundation / gen-registry 都是直接
 * readdir 遍历磁盘。本地开发机上，被 .gitignore 忽略的目录（未准入的
 * projects/ink/、extensions/official/capyclaw-ink-capture/）依然在磁盘上，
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
export function createVisibility(root) {
  if (!gitAvailable(root)) {
    return {
      enabled: false,
      isVisible: () => true,
      /** git 不可用时不提供过滤，调用方保持原行为。 */
      filter: (entries) => entries,
    }
  }

  /* 一次性拿到全部跟踪路径。仓内约 1100 个文件，单次调用足够快。 */
  const result = spawnSync('git', ['-C', root, 'ls-files', '-z'], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.status !== 0) {
    return { enabled: false, isVisible: () => true, filter: (entries) => entries }
  }

  const tracked = new Set(
    String(result.stdout).split('\0').filter(Boolean).map((p) => p.split('\\').join('/')),
  )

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
