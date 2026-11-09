/** @capyclaw/ppt-skill-narrative（目录 capyclaw-ppt-skill-narrative）：单 skill provider（foundation ABI）。 */
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'ppt-skill-narrative',
  requires: ['os.skills@^1'],
  implements: [skillProvider({
    name: "dsh-ppt-narrative",
    skill: './skills/pptmaster-narrative',
    contract: './contract/ppt-contract.json',
    note: (version, skillName) => (String(skillName || '').startsWith('pptmaster-')
      ? ''
      : '契约：PPTist Workbench ' + version + '。动作前先调用 ppt_capabilities；工具缺失或 major 不一致时停止，并提示用户安装/升级 @capyclaw/ppt-suite。'),
  })],
}, import.meta.url)
