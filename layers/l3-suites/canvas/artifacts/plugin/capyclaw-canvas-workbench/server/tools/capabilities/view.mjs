/** 视图能力：截图（编辑器 canvas 出图）与页面级视图命令。 */
import { defineCapability, defineTool } from '../kernel/define.mjs'
import { editorLive, okText, sleep } from '../../bridge-client.mjs'
import { getTuning } from '../../../server/tuning.mjs'

const VIEW_CMDS = new Set(['pageMode', 'pageScale', 'pageScaleAdd', 'pageScaleMinus', 'pageScaleRecovery', 'mode', 'toggleRuler', 'toggleTrace', 'print', 'locationCatalog'])

/** 兼容兜底：请求号不可知（旧 relay）时退回直接轮询 /shot。 */
async function pollShotLegacy(ctx) {
  const pollMs = getTuning().statusPollMs || 50
  const deadline = Date.now() + 30000
  let shot = null
  while (Date.now() < deadline) {
    shot = await ctx.editor.getShot()
    if (shot && shot.data) break
    await sleep(pollMs)
  }
  return shot
}

/** 截图专用的 live owner 等待（表面生命周期标准 §7 无头观察兜底）。
 *  写路径的 requireEditor 保持毫秒级快速失败（标准 P2）；只有观察路径才值得
 *  等影子补位——人类面板刚关、影子还没 reconcile（shadowReconcileMs）的窗口期
 *  不该让截图立即失败。真实窗口或影子（owner.shadow）任一 live 即放行。
 *  节奏与预算全部来自 tuning：deadline = shadowReconcileMs*2 + shadowWaitMarginMs。 */
async function requireShotOwner(ctx) {
  const tuning = getTuning()
  const reconcileMs = Number(tuning.shadowReconcileMs) || 5000
  const marginMs = Number(tuning.shadowWaitMarginMs) || 2000
  const pollMs = Number(tuning.shadowWaitPollMs) || 500
  const deadline = Date.now() + reconcileMs * 2 + marginMs
  let st = await ctx.status.get()
  for (;;) {
    if (editorLive(st)) return st
    if (Date.now() >= deadline) throw shotOwnerTimeoutError(st, ctx.status.editorUrl())
    await sleep(pollMs)
    st = await ctx.status.get()
  }
}

/** deadline 内仍无 live owner：诚实失败，文案只说下一步（UX 原则 2），
 *  按 /status 的 shadow_display 区分「影子还没起」与「无头截图不可用」。 */
function shotOwnerTimeoutError(st, editorUrl) {
  const shadow = st && st.shadow_display
  let message
  if (shadow && shadow.disabled) {
    message = '无头截图不可用：影子显示器已禁用（playwright-core 或 Chromium 缺席）。'
      + `恢复办法：安装 playwright-core 与 Chromium，或设 SHADOW_CHROMIUM_PATH 指向已有浏览器后重启工作台；`
      + `也可以打开 ${editorUrl} ，用真实页面截图`
  } else if (shadow && shadow.available === false) {
    message = '无头截图不可用：影子显示器未启用（shadowDisplay 关闭或编辑器资产缺失）。'
      + `恢复办法：启用 shadowDisplay 并构建编辑器资产后重启工作台；也可以打开 ${editorUrl} ，用真实页面截图`
  } else {
    message = '截图等待超时：暂无编辑器页面或影子显示器持有租约。'
      + `影子显示器会在数秒内自动补位，请稍后重试；或打开 ${editorUrl} ，页面加载完成后会自动连接`
  }
  const error = new Error(message)
  error.code = 'EDITOR_OFFLINE'
  return error
}

export const viewCapability = defineCapability({
  id: 'view',
  title: '视图与截图',
  description: 'canvas_screenshot 由编辑器 canvas 元素直接出图（非 DOM 截图）；视图命令只改编辑器显示，不改文档。',
  tags: ['view'],
  requires: ['editor'],
  features: ['view.screenshot', 'view.control'],
  tools: [
    defineTool({
      name: 'canvas_screenshot',
      description: '编辑器渲染截图（所有页拼图，JPEG）：排版自检用。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      kind: 'read',
      since: '1.0.0',
      handler: async (_args, ctx) => {
        /* 观察路径：写路径快速失败后等影子补位（标准 §7），不共用 requireEditor。 */
        await requireShotOwner(ctx)
        const requested = await ctx.editor.requestShot()
        const reqWanted = (requested && requested.shot_req) || 0
        const shot = reqWanted > 0
          ? await ctx.editor.waitForShot(reqWanted, 30000)
          : await pollShotLegacy(ctx)
        if (!shot || !shot.data) throw new Error('截图超时：编辑器页面未回传画面')
        const base64 = String(shot.data).split(',')[1] || ''
        return {
          content: [
            { type: 'text', text: `截图 ${Math.floor(base64.length * 0.75 / 1024)} KB` },
            { type: 'image', data: base64, mimeType: 'image/jpeg' },
          ],
        }
      },
    }),
    defineTool({
      name: 'canvas_view',
      description: '页面级视图命令：pageMode(paging/continuous)/pageScale(0.5-3)/缩放/编辑模式/标尺/修订/打印/定位目录。不改文档内容。',
      inputSchema: {
        type: 'object',
        properties: {
          cmd: {
            type: 'string',
            enum: ['pageMode', 'pageScale', 'pageScaleAdd', 'pageScaleMinus', 'pageScaleRecovery', 'mode', 'toggleRuler', 'toggleTrace', 'print', 'locationCatalog'],
            description: '视图命令',
          },
          value: { type: 'string', description: '命令参数（pageMode: paging|continuous；pageScale: 数字；mode: edit|clean）' },
          title: { type: 'string' },
        },
        required: ['cmd'],
        additionalProperties: false,
      },
      kind: 'control',
      since: '1.0.0',
      handler: async (args, ctx) => {
        if (!VIEW_CMDS.has(args.cmd)) throw new Error(`未知视图命令：${args.cmd}`)
        const cmds = args.value !== undefined
          ? [{ cmd: args.cmd, args: [isNaN(Number(args.value)) ? args.value : Number(args.value)] }]
          : [{ cmd: args.cmd, args: [] }]
        await ctx.editor.require()
        const r = await ctx.doc.write(cmds, args.title || `视图 ${args.cmd}`)
        return okText(r, `已执行 ${args.cmd}`)
      },
    }),
  ],
})
