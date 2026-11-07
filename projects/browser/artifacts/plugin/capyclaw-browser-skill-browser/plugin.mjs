/** @capyclaw/browser-skill-browser（目录 capyclaw-browser-skill-browser）：单 skill provider（foundation ABI）。 */
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'browser-skill-browser',
  requires: ['os.skills@^1'],
  implements: [skillProvider({
    name: "dsh-browser-browser",
    skill: './skills/browser',
    contract: './contract/browser-contract.json',
    note: (version, skillName) => (skillName === 'browser'
      ? ''
      : '契约：Browser Workbench ' + version + '。动作前先调用 browser_capabilities；工具缺失或 major 不一致时停止，并提示用户安装/升级 @capyclaw/browser-suite。'),
  })],
}, import.meta.url)
