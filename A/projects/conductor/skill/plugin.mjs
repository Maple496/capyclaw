/** @capyclaw/conductor-skill-router：单 skill provider（foundation ABI），注册 capability-router 技能。 */
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'conductor-skill-router',
  requires: ['os.skills@^1'],
  implements: [skillProvider({
    name: 'dsh-conductor-capability-router',
    skill: './skills/capability-router',
    contract: './contract/conductor-router-contract.json',
    note: (version, skillName) => (skillName === 'capability-router'
      ? ''
      : '契约：Conductor ' + version + '。任务开始前先调用 conductor_guide 做能力路由（注册表驱动）；工具不在工具面时用 conductor_plan+conductor_run 桥接，不要硬编码套件。'),
  })],
}, import.meta.url)
