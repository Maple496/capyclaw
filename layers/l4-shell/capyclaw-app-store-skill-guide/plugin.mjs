/**
 * @capyclaw/app-store-skill-store-guide：只注册一个 skill provider（内核标准接口 os.skills@1）。
 */
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'app-store-skill-store-guide',
  requires: ['os.skills@^1'],
  implements: [
    skillProvider({
      name: 'dsh-app-store-app-store-guide',
      skill: './skills/app-store-guide',
      note: () => '',
    }),
  ],
}, import.meta.url)