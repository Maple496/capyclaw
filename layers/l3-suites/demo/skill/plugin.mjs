/**
 * @capyclaw/demo-skill-demo-guide：只注册一个 skill provider（内核标准接口 os.skills@1）。
 */
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'demo-skill-demo-guide',
  requires: ['os.skills@^1'],
  implements: [
    skillProvider({
      name: 'dsh-demo-guide-demo-guide',
      skill: './skills/demo-guide',
      note: () => '',
    }),
  ],
}, import.meta.url)
