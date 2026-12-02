/**
 * @capyclaw/unkernel-skill-linux：单 skill provider（foundation ABI），注册 linux-sandbox 技能。
 */
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'unkernel-skill-linux',
  requires: ['os.skills@^1'],
  implements: [skillProvider({
    name: 'dsh-unkernel-linux-sandbox',
    skill: './skills/linux-sandbox',
    note: (version, skillName) => (skillName === 'linux-sandbox'
      ? ''
      : '契约：Linux 沙箱工作台 ' + version + '。只有 linux_term_exec 一个工具；工具缺失或 major 不一致时停止，并提示用户安装/升级 @capyclaw/unkernel-suite。'),
  })],
}, import.meta.url)