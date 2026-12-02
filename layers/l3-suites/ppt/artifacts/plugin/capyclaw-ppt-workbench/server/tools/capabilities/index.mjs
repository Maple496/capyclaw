/**
 * 能力清单：唯一扩展点。
 *
 * 新增能力：新建 capabilities/<id>.mjs，导出 defineCapability(...)，
 * 然后在这里加一行 import 和数组项即可。contract / instructions / 测试
 * 全部由 registry 自动派生。
 */
import { manuscriptCapability } from './manuscript.mjs'
import { contractCapability } from './contract.mjs'
import { deckCapability } from './deck.mjs'
import { auditCapability } from './audit.mjs'
import { inspectCapability } from './inspect.mjs'
import { taskCapability } from './task.mjs'
import { textCapability } from './text.mjs'
import { styleCapability } from './style.mjs'
import { elementCapability } from './element.mjs'
import { slideCapability } from './slide.mjs'
import { applyCapability } from './apply.mjs'
import { composeCapability } from './compose.mjs'
import { recolorCapability } from './recolor.mjs'
import { imageCapability } from './image.mjs'
import { imagesearchCapability } from './imagesearch.mjs'
import { screenshotCapability } from './screenshot.mjs'
import { presentCapability } from './present.mjs'
import { historyCapability } from './history.mjs'
import { chartCapability } from './chart.mjs'
import { tableCapability } from './table.mjs'
import { notesCapability } from './notes.mjs'
import { shapeCapability } from './shape.mjs'
import { lineCapability } from './line.mjs'
import { formulaCapability } from './formula.mjs'
import { importCapability } from './import.mjs'
import { exportCapability } from './export.mjs'

export const CAPABILITIES = [
  /* 稿件排在最前：它是默认路径，后面的元素级工具是逃生口。 */
  manuscriptCapability,
  contractCapability,
  deckCapability,
  auditCapability,
  /* 体检紧跟在审计后面：审计看整份（配色/密度/重复），体检看单页的几何与字号。 */
  inspectCapability,
  taskCapability,
  textCapability,
  styleCapability,
  elementCapability,
  slideCapability,
  applyCapability,
  composeCapability,
  recolorCapability,
  imageCapability,
  imagesearchCapability,
  screenshotCapability,
  presentCapability,
  historyCapability,
  chartCapability,
  tableCapability,
  notesCapability,
  shapeCapability,
  lineCapability,
  formulaCapability,
  importCapability,
  exportCapability,
]
