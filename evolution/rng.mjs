/**
 * 可复现随机数（mulberry32）。
 *
 * 为什么自己写：进化实验必须能「同种子重跑得到同结果」，否则多代之间的差异
 * 无法区分是算法收敛还是随机波动。Math.random 无法播种，所以全流程只用这个。
 */

export function createRng(seed = 1) {
  let a = (Number(seed) >>> 0) || 1
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  /** [0, n) 整数 */
  next.int = (n) => Math.floor(next() * n)
  /** 均匀取一个元素 */
  next.pick = (arr) => arr[Math.floor(next() * arr.length)]
  /** 概率 p 为真 */
  next.bool = (p = 0.5) => next() < p
  /** 标准正态（Box-Muller），用于连续扰动的邻域搜索 */
  next.gauss = () => {
    const u = Math.max(1e-12, next())
    const v = next()
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
  }
  /** 原地洗牌（返回同一数组） */
  next.shuffle = (arr) => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1))
      const t = arr[i]
      arr[i] = arr[j]
      arr[j] = t
    }
    return arr
  }
  next.seed = Number(seed) >>> 0
  return next
}

/** 从任意字符串派生一个稳定的 32 位种子（用于「按基因组派生变异种子」这类场景）。 */
export function seedFromString(str) {
  let h = 2166136261
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}