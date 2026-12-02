/** @capyclaw/rsp-skill-remote-screen：单 skill provider（foundation ABI），注册 remote-screen 技能。 */
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'rsp-skill-remote-screen',
  requires: ['os.skills@^1'],
  implements: [skillProvider({
    name: 'dsh-rsp-remote-screen',
    skill: './skills/remote-screen',
    contract: './contract/rsp-contract.json',
    note: (version, skillName) => (skillName === 'remote-screen'
      ? ''
      : '契约：RSP Workbench ' + version + '。动作前先调用 rsp_capabilities；工具缺失或 major 不一致时停止，并提示用户安装/升级 @capyclaw/rsp-suite。'),
  })],
}, import.meta.url)