/** @capyclaw/ppt-skill-proposal（目录 capyclaw-ppt-skill-proposal）：单 skill provider（foundation ABI）。 */
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'ppt-skill-proposal',
  requires: ['os.skills@^1'],
  implements: [skillProvider({
    name: "dsh-ppt-proposal",
    skill: './skills/pptmaster-proposal',
    contract: './contract/ppt-contract.json',
    note: (version, skillName) => (String(skillName || '').startsWith('pptmaster-')
      ? ''
      : '契约：PPTist Workbench ' + version + '。动作前先调用 ppt_capabilities；工具缺失或 major 不一致时停止，并提示用户安装/升级 @capyclaw/ppt-suite。'),
  })],
}, import.meta.url)
