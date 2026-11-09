/** @capyclaw/canvas-skill-api（目录 capyclaw-canvas-skill-api）：单 skill provider（foundation ABI）。 */
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'canvas-skill-api',
  requires: ['os.skills@^1'],
  implements: [skillProvider({
    name: "dsh-canvas-api",
    skill: './skills/canvasist-api',
    contract: './contract/canvas-contract.json',
    note: (version, skillName) => (skillName === 'canvas'
      ? ''
      : '契约：Canvas Workbench ' + version + '。动作前先调用 canvas_capabilities；工具缺失或 major 不一致时停止，并提示用户安装/升级 @capyclaw/canvas-suite。'),
  })],
}, import.meta.url)
