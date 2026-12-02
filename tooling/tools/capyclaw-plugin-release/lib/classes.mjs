/**
 * 分发分类：每个类别的**代码与产物放在同一个大目录**里。
 *
 *   A 套件类：源码 layers/l3-suites + tooling → 产物 artifacts/dist/*.zip（拼装中间产物在 artifacts/suites/）
 *   B 独立类：源码 layers/l4-shell → 产物 artifacts/publish/*.zip
 *   C 组件类：源码 layers/{l0-foundation,l1-drivers,l2-libraries} → 产物 artifacts/publish-c/*.zip
 *
 * 源（index.json + 整源包）以**仓库根**为根：index.json 的 file 写 `artifacts/dist/x.zip`；
 * 跨三类的整源包 / 验证证据 / 测试运行时留在仓库根的 `dist/`。
 *
 * 这里只放类别定义与路径约定，不 import 任何东西：
 * 打包、索引、整源包、各道闸都按 CLASS_IDS 迭代——**新增一类只需要改这里**。
 *
 * 注意：仓里另有「A 段/B 段/C 段/D 段」的构建阶段术语，与本文件的**目录分组**不是一回事。
 */
import path from 'node:path'

/** 分类定义。未来新增流水线类型：在这里加一条 + surface.mjs 的 classify 加判据。
 *  dir 是分类产物目录（相对源根）：按层布局后三类产物都在 artifacts/ 下，
 *  不再有 A/B/C 字母目录。 */
export const CLASS_DEFS = {
  A: {
    id: 'A',
    dir: 'artifacts/dist',
    title: '套件类',
    hint: '需要 A 类流水线（build → assemble → 打包）；成员与依赖已内嵌在包内',
  },
  B: {
    id: 'B',
    dir: 'artifacts/publish',
    title: '独立类',
    hint: '解压即装、独立运行，不依赖任何套件',
  },
  C: {
    id: 'C',
    dir: 'artifacts/publish-c',
    title: '组件类',
    hint: '被套件清单列为成员，供 A 类流水线拼装；不直接给用户安装',
  },
}

/** 合法的类别 id（顺序即索引/打包顺序）。 */
export const CLASS_IDS = Object.keys(CLASS_DEFS)

/** 旧布局（只用于迁移）：v1 = dist/plugins/*.zip；v2 = dist/<A|B|C>/*.zip。 */
export const LEGACY_V1_DIR = 'plugins'
export const LEGACY_ROOT = 'dist'

/** 仓库根 `dist/` 只保留跨类的东西。 */
export const SHARED_DIR = 'dist'

/** 某类的分发产物目录：<源根>/<类产物目录>（如 artifacts/dist）。 */
export function classDir(sourceRoot, cls) {
  if (!CLASS_IDS.includes(cls)) throw new Error(`未知分发类别: ${cls}（可选 ${CLASS_IDS.join(' / ')}）`)
  return path.join(sourceRoot, CLASS_DEFS[cls].dir)
}

/** A 类拼装产物目录：<源根>/artifacts/suites/<bridge>/package。 */
export function assembledSuiteDir(sourceRoot, bridgeId) {
  return path.join(sourceRoot, 'artifacts', 'suites', bridgeId, 'package')
}

/** A 类拼装产物根：<源根>/artifacts/suites。 */
export function suitesRoot(sourceRoot) {
  return path.join(sourceRoot, 'artifacts', 'suites')
}
