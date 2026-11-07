/**
 * skill-provider@1 的适配器：目录 → provider → ctx.skills。
 *
 * 应用包只写 `skillProvider({ skill: './skills/canvas' })`，
 * frontmatter 解析、契约注记、注册与释放都在这里完成。
 */
import { readFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'
import { createSkillProvider } from '../skill/scan.mjs'

export const kind = 'skill-provider@1'

export function createSkillAdapter({ host, log }) {
  return {
    kind,
    compile(impl, { spec, context }) {
      const skills = host.skills()
      if (!skills || typeof skills.registerProvider !== 'function') {
        throw new AbiError(ERROR_CODES.E_CAP_MISSING,
          'ctx.skills.registerProvider 不可用：skills 服务未加载', { plugin: spec.name })
      }
      if (!context?.baseUrl) {
        throw new AbiError(ERROR_CODES.E_BASE_URL_MISSING,
          `插件 ${spec.name} 缺少 baseUrl，无法解析 ${impl.skill}`, { plugin: spec.name })
      }

      const skillPath = fileURLToPath(new URL(impl.skill, context.baseUrl))
      let contract = null
      if (impl.contract) {
        const contractPath = fileURLToPath(new URL(impl.contract, context.baseUrl))
        try {
          contract = JSON.parse(readFileSync(contractPath, 'utf8'))
        } catch (error) {
          throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
            `契约快照不可读：${contractPath}`, { plugin: spec.name, cause: error })
        }
      }

      const provider = createSkillProvider({
        assetRoot: dirname(skillPath),
        skillDirs: [basename(skillPath)],
        providerName: impl.name || `dsh-${spec.name}`,
        rank: impl.rank,
        contract,
        contractNote: impl.note,
      })

      const dispose = skills.registerProvider(() => provider)
      log?.debug?.(`[foundation] ${spec.name} 注册 skill ${impl.skill}`)
      return { provider, dispose: typeof dispose === 'function' ? dispose : () => {} }
    },
  }
}
