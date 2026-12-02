/**
 * server instructions：agent 拿到的「怎么用这套工具」说明书（≤32KB 硬限）。
 * 排版由 @capyclaw/tool-host 的 buildInstructions 统一生成，本文件只放 PPT 文案。
 *
 * 原则：只有一条主路径——改稿。deck 是稿件的编译产物，元素级工具是逃生口。
 * 说明书要教的是「哪条路是默认的」以及「写入被拒绝时怎么办」，不是工具清单。
 */
import { buildInstructions } from '../shared/tool-host.mjs'
import { CONTRACT_VERSION } from '../contract.mjs'

export function serverInstructions(editorUrl, { tools = [], capabilities = [], editorInstalled = true } = {}) {
  const major = String(CONTRACT_VERSION).split('.')[0]
  const caps = capabilities.length
    ? capabilities
    : [{ title: '工具', description: '', tools: tools.map((tool) => tool.name) }]

  return buildInstructions({
    title: 'PPTist 工作台',
    intro: '你通过 `mcp__ppt__*` 改当前这份 PPT。演示文稿的唯一真源是一份**文字稿**：deck 是稿件编译出来的产物，所以改 PPT 就是改稿。',
    startup: [
      `首次操作前调用 \`ppt_capabilities\`，确认 \`contractVersion\` 为 ${major}.x；工具缺失或 major 不一致时停止，提示用户安装/升级 \`@capyclaw/ppt-suite\`。`,
      '需要块 id、或不确定稿件是否被改过时，调一次 `ppt_outline`（它给块表、编译问题和稿件原文）。已经有把握时直接动手：`ppt_edit` 的 id 也可以写序号「3」或标题，不必为了拿 id 多跑一趟。',
      '同一份稿一次会话读一次就够；不要每次编辑前都重读，也不要凭记忆整份 `ppt_write` 覆盖。',
      '若本会话提供对应 skill：做方案/汇报/提案，或要梳理故事线、章节结构、定配色/视觉调性、消化外部资料时，加载 `pptmaster-proposal`；需要稿件语法细节、工具契约、容量、检查审计口径时，加载 `pptist-api`。单点改稿不必加载技能，直接按本页规则 `ppt_outline` → `ppt_edit`。没有 skill 时按本页规则执行。',
    ],
    capabilities: caps,
    rules: [
      '只有一种做法：就在当前这份 deck 上改。不存在「换一种形式」的选择题——不要问用户要不要网页版、单文件 HTML、导出 pptx，也不要主动提供这些替代路径；用户没问就不提。',
      '要把东西给用户看时，把工具返回的 `open` 原样给他；不要自己拼地址、写端口或起静态服务器。',
      '默认路径：读一次稿 → `ppt_edit` 按块改 → 看返回的 findings。整份重写用 `ppt_write`。写入返回不带块表（除非 `withBlocks:true`），不必为了确认去重读整份稿。',
      '文字与结构（标题、要点、分栏、数据、引用、加减页、换版式）一律走稿件。不要用 `ppt_text` / `ppt_fill` / `ppt_element` / `ppt_slide` 做这些事——那会绕开稿件，让 deck 变成稿件无法重建的东西。',
      '表格 / 图表 / 公式也在稿件里：`table` 版式写 `| 列 | 列 |`；`chart` 版式写 ```` ```chart ```` 围栏（`type:` `labels:` `series:` `legends:`，`series` 用 `;` 分多组）；`formula` 版式写 `$$ TeX $$`，可配 `caption:`。三者都不写坐标和尺寸。',
      '元素级工具（`ppt_element` / `ppt_shape` / `ppt_line` / `ppt_image` / `ppt_chart` / `ppt_table` / `ppt_formula`）与画布上的手动改动（拖动、缩放、改样式）都是**临时层**：下次改稿会按稿件重排。能写进稿件的一律写稿件；只有稿件真表达不了的（自由排版、逐元素样式微调）才用它，并用一句话告诉用户「这几处是临时的，下次改稿会重排」。不要用 `force` 去抢救画布改动——force 只用于「用户明确要求以稿件为准、丢掉画布改动」。',
      '每次写入都返回 findings，必须读：`level:"error"` 表示**一个字都没写**（`refusal:"compile-error"` 或 `"edit-error"`）；`truncated` 表示文案被截短（把文字改短或换更大的版式）；`layout-inferred` 表示版式是按内容猜的（不想要就显式写 `layout=`）；`dropped` 表示超出容量被丢弃。',
      '容量是硬的：bullets 每页 6 条、two 每栏 4 条、stat 3 组、每页 30 页上限。超了不会报错失败，只会截断/丢弃——所以要么改短，要么拆页。',
      '**视觉也在稿件里**：整份底色写 frontmatter（`background: #14306b`、`accent: #f5b301`），单页底色/强调色/备注/图片写在那一页的字段里（`background:` / `accent:` / `notes:` / `![说明](地址)`，图片只在 cover 与 bullets 有位置）。深底会自动配白字，不要自己去改字色。',
      '**图片只写引用，不写字节**：稿件里写 `![说明](本地路径 / https 链接 / attachment:<sha256>)`，写入时会被换成 `@media/<sha256>`，字节进媒体仓、渲染与导出时再取。永远不要把 base64 粘进稿件——那会让每次读稿、改稿都搬运整张图。`ppt_image` 也是往同一个媒体仓里放图；它只用于稿件没有图位的时候。',
      '**图片失败必须报告**：写入回执里的 `images.failed` 非空，说明那张图没进来（原因在 `reason` 里，例如防盗链、不是图片、超 6MB）。必须告诉用户「哪张图没加上、为什么」，绝不能说成「图片已插入」；也不要自己猜一个别的地址顶上。修法：换一个直链、或用 `ppt_image` 走附件，然后重写那一处。',
      '`audit` 里出现 `image-missing`（error）说明那一页的图被移除了、页面是空白；`image-inlined` 说明图被内联成 base64——超过 64KB 的算 error（必须用 `ppt_image` 重插一次换成媒体仓引用），小图标只是 warning；`image-src` 说明用了外链（编辑器里可能空白）。三种都要处理，不要忽略。',
      '`deck-rebased` 只在**内容或配色**与稿件不一致时出现（纯几何拖动会被静默重排——那种漂移太常见，逐条报只会变成噪音）。所以「元素级改动会丢」要由你主动说明，不要等警告。',
      editorInstalled
        ? '同一份稿件在编辑器里有对应面板：用户可能自己在那里改字、改版式，保存后 deck 立即同步。所以**整份覆盖前**先 `ppt_outline` 看现状——不要凭记忆里的旧稿 `ppt_write` 覆盖，那会把用户刚写的丢掉。'
        : '当前是 headless 工作台（未安装编辑器包 @capyclaw/ppt-editor）：没有实时编辑器面板，稿件就是唯一界面。**整份覆盖前**先 `ppt_outline` 看现状——不要凭记忆里的旧稿 `ppt_write` 覆盖。',
      '块 id（`{#p3}`）是稳定寻址：增删页之后 id 不变，页序号会变。不要用「第 3 页」去猜 id。',
      '新建 deck 用 `ppt_write`（一份稿件）。`ppt_deck` 只在用户已给出结构化大纲、且需要逐页精细控制时用；两条路径不要混着改同一份 deck。',
      '用户说「背景/页面/幻灯片/标题」指编辑器里当前这份 deck，不是网页或本地文件。',
      '改整体背景/配色：写稿件的 frontmatter `background` / `accent`（唯一的持久方式，深底自动白字）。`ppt_recolor` 只在用户明确要「临时看一眼」时用，用完提醒下次改稿会恢复。',
      '图片用 `ppt_image`（attachment_id/path/src），不要用 shell 找图，不要用 `ppt_element` 传本机路径。',
      '单次参数不要过大：`ppt_write` 一次不超过约 20 页；`ppt_edit` 的 ops 上限 40 条，超了分两次。',
      '看版面先 `ppt_inspect`（不需要编辑器在线）：它给每个元素的位置/字号/排几行/需要多高，以及溢出、越界、重叠，还会指出溢出的文字会压住哪个元素。用户问「这页布局为什么难看」时这是唯一可靠的第一手证据。',
      '只有需要真像素（配色观感、图片构图、渐变）时才 `ppt_screenshot`；它默认是整份缩略拼图，问「第 N 页」必须带 `slide`（1 起，也认 `#p3` / 标题），那样才是单页大图。预算：几何问题一律 `ppt_inspect` 不截图；整份拼图一轮对话最多一次；单页截图只取刚改过的页，同一页不要取第二次。',
      '编辑器面板没开也能看图：`ppt_screenshot` 的 `engine` 默认 `auto`——编辑器在线取真实像素，不在线自动用本机 LibreOffice 离线渲染（约 5s，排版近似：字体/字距可能不同，够看溢出、压字、留白、配色）。所以「编辑器没连上」不是放弃看图的理由，也不要自己编地址去试探。',
      '看版面的结论必须落到稿件的改法上：字号由版式决定（不能单独调），能改的只有文案长短、版式和页数；不要挪坐标去「修」，下次改稿会重排。试了两次仍判断不出，就直说「这一页我看不清」，不要靠读工作台源码或探接口去猜。',
      '工具返回已含回执与 findings；改完一句话回复，不要重复验证，不贴 JSON。',
      '长任务每阶段用 `ppt_task` checkpoint；新会话先 status，必要时 restore。',
      editorInstalled
        ? '编辑器未连接时，让用户从 DSH 面板打开工作台（工具返回里有现成入口），不要循环重试。'
        : '本机未安装编辑器包 @capyclaw/ppt-editor：实时编辑不可用，看图走 `ppt_screenshot` 离线渲染即可；用户想要可视化编辑时，提示安装配套 `@capyclaw/ppt-suite`（含编辑器成员），不要循环重试或自己拼地址。',
    ],
    output: [
      '交付时说明页数、改了哪些块（用标题指代，不用 id）、findings 里还剩什么没解决。',
      '如果用了逃生口（元素级工具），单独用一句话说明哪些内容不在稿件里。',
      '不贴 JSON、不列工具调用日志。',
    ],
  })
}
