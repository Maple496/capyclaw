# [Bug] 一张畸形图片块永久毒化整个会话：LLM 适配器把序列化 TypeError 误报为 TRANSPORT

- 建议提交到：`deepseek-ai/deepseek-harness`（GitHub Issue）
- 组件：`@deepseek-ai/dsh-llm-deepseek`（以及通用的历史图片序列化路径 `imageRefs` / `prepareImages`）
- 严重级：高（单个坏工具结果 → 会话永久不可用，重试无效，错误码误导排查）
- 发现日期：2026-11-22（本机 Windows，DSH 0.2.x，deepseek-official / deepseek-flash 与 qwen4 两条线路均复现）

## 摘要

会话历史里只要存在一个**畸形图片内容块** `{ type:"image", data:<base64>, mimeType }`（缺少 `attachment` 字段），之后**每一次** LLM 请求都会在序列化阶段抛 `TypeError: Cannot read properties of undefined (reading 'attachmentId')`。deepseek 适配器的 catch-all 把这个非网络异常包装成 `LlmError("DeepSeek Messages transport failed", "TRANSPORT")`，于是看起来像"传输/网络故障"，重试 5 次全败；qwen4 适配器则直接冒泡 `UNKNOWN` TypeError。因为坏块在历史里，`prepareImages` 每次都遍历到它，**会话被永久毒化**，无法通过重试恢复。

## 根因（精确到行，安装版 asar 内 `dsh-llm-deepseek/lib/index.js`）

1. `imageRefs`（约 :1470-1472）：
   ```js
   function* imageRefs(blocks) {
     for (const block of blocks) if (block.type === "image") yield block.attachment;
   }
   ```
   对畸形块 `block.attachment === undefined`，于是 yield 出 `undefined`。
2. `prepareImages`（约 :1492）对每个 ref 读 `ref.attachmentId` → `undefined.attachmentId` 抛 TypeError。
3. `generate()`（约 :2229-2233）的 catch：
   ```js
   if (error instanceof LlmError) throw error;
   throw new LlmError("DeepSeek Messages transport failed", "TRANSPORT", { cause: error });
   ```
   把序列化期的 TypeError 误归类为 TRANSPORT（传输层），掩盖真因。

畸形块的来源：工具结果以 MCP wire 形态 `{type:"image",data,mimeType}` 返回，但**未被准入成附件**（缺 `attachment`）就落进了会话历史。正常路径应在工具结果入历史前把图片 `saveImage` 成 `{type:"image",attachment:ref}`。

## 复现步骤

1. 让某个工具返回一个未准入的裸图片块（`{type:"image",data:<base64>,mimeType:"image/jpeg"}`，无 `attachment`），使其写入会话历史。
2. 之后任意一轮需要调用 LLM 的对话。
3. 观察：deepseek 线路报 `TRANSPORT`（重试无效）；qwen4 线路报 `UNKNOWN` + `Cannot read properties of undefined (reading 'attachmentId')`。会话此后每轮必败。

## 影响

- 一张坏图 → 整个会话永久不可用；用户看到的是"开头就报错、怎么重试都没用"。
- `TRANSPORT` 错误码极具误导性：排查方向被引向网络/代理/端点，而真因是上下文里的畸形块（本次最初即被误判为瞬时网络故障）。
- 本机共 7 个会话因此中毒（含 rsp_screen 截图工具结果）。

## 建议修复（防御纵深，两处都加）

1. **序列化容错（核心）**：`imageRefs` / `prepareImages` / 序列化遇到 `type==="image"` 但无 `attachment`（或 ref 缺 `attachmentId`）的块时，**跳过或降级为文本占位**（如 `[image omitted: malformed image block]`），绝不抛 TypeError 毒化整段历史。宁可丢一张图，不可废一个会话。
2. **错误分类**：`generate()` 不应把序列化/上下文构造期的非网络异常统一包成 `TRANSPORT`。区分"传输层失败"（fetch 抛错）与"请求构造失败"（序列化/图片处理），后者用独立错误码（如 `INVALID_CONTEXT` / `SERIALIZATION`），避免误导排查。
3. **入口准入（上游工具层）**：工具结果图片在写入历史前统一准入成附件；无法准入时降级为文本。capyclaw 侧已实现 `admitToolResultImages`（裸图→附件引用；失败→文本占位）作为第一道防线，但 DSH 核心仍应在序列化处兜底，二者互补。

## 本机已做的缓解（capyclaw 侧，供参考）

- `@capyclaw/tool-host` 0.3.0 `admitToolResultImages`：工具结果裸图块准入成附件引用，失败降级文本，绝不留下裸块。
- 发布闸 `tooling/build/check-image-admission.mjs`：静态+功能校验所有 tool-host 副本已接线，接入 `npm run check` 与 release 流水线。
- 会话修复工具：`repair-session-images.cjs`（保图：把裸块字节注册进内容寻址附件仓并替换为标准引用）/ `sanitize-sessions.cjs`（丢图降级）；`scan-sessions.cjs` 检测 `rawImages`。已修复全部 7 个中毒会话。

## 备注

- 上述行号为安装版 asar 内编译产物，源码行号可能略有偏移；定位以函数名 `imageRefs` / `prepareImages` / `generate` 为准。
- 本仓库（capyclaw 插件工程）不含 DSH 核心源码，故以 issue 形式反馈上游；如需本机临时兜底，可在安装版 `dsh-llm-deepseek` 的 `imageRefs` 处对无 `attachment` 的图块跳过/降级（属修改安装核心，升级会被覆盖，仅作应急）。