/**
 * @capyclaw/mail-skill-mail：单 skill provider（foundation ABI），注册 mail 技能。
 */
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'mail-skill-mail',
  requires: ['os.skills@^1'],
  implements: [skillProvider({
    name: 'dsh-mail-mail',
    skill: './skills/mail',
    note: (version, skillName) => (skillName === 'mail'
      ? ''
      : '契约：邮件工作台 ' + version + '。使用前先 mail_status；工具缺失或 major 不一致时停止，并提示用户安装/升级 @capyclaw/mail-suite。'),
  })],
}, import.meta.url)
