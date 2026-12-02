/* 由 build/bridge-build.mjs 生成，勿手改。
 * 实现只有一份：@capyclaw/suite-kit/src/workbench.mjs（见该文件头注释）。
 * 本壳只做一件事——把自己的包根告诉实现，因为实现不知道该算哪个包。 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorkbench as create } from '@capyclaw/suite-kit/workbench'

export { runIfMain } from '@capyclaw/suite-kit/workbench'

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function createWorkbench(spec) {
  return create({ ...spec, packageDir: (spec && spec.packageDir) || PACKAGE_DIR })
}
