/**
 * 冻结的旧实现夹具：迁移前 `lib/index.mjs` 的等价参数化版本。
 *
 * 迁移后仓库里已经没有旧的 lib 入口，但基准对比需要可重放的基线，
 * 因此把「每个包各一份 index.mjs + provider.mjs」的形状固化在这里；
 * worker 会为每个包复制一份，保持 15 个独立模块实例的原始成本。
 */
import { createSkillProvider } from './provider.mjs'

export const name = 'legacy-skill'
export const inject = ['skills']

export function apply(ctx, config = {}) {
  ctx.skills.registerProvider(() => createSkillProvider({
    assetRoot: config.assetRoot,
    skillDirs: config.skillDirs,
    providerName: config.providerName,
    contractRoot: config.contractRoot,
    contractFile: config.contractFile,
    contractNote: config.contractNote,
  }))
}

export function createProvider(config = {}) {
  return createSkillProvider(config)
}
