# 文档模型与元素寻址（DOC-MODEL）

> 目标：把 PPT 工作台「一次读就能按元素 ID 精确修改」的能力，做成所有文档类插件都能直接复用的一层。

## 1. 为什么 PPT 快

旧会话里，改一页统计卡片的路径只有 3 步：

```
ppt_get_deck {detailed:true}   → 拿到 lt_stat_val_0_1 / lt_stat_card_0_0 + 几何
ppt_element {update, element_id, props}  → 按 ID 改，O(1)
ppt_audit                        → 校验
```

快的根本不是模型，而是**文档在生成时就写入了语义 ID**：`lt_cover_title_0`、
`lt_stat_val_0_1`、`lt_stat_lab_0_1`。定位变成哈希查找，不需要截图、不需要猜坐标。

Canvas 慢，是因为元素流里的元素大多没有 ID，只能「读全文 → 文本匹配 → 整篇回写」，
或者靠截图找位置——一旦内容有歧义，就要来回试。

## 2. 抽出来的模型

```
文档 (doc)
  └─ 页 (page)              pages(doc)
       └─ 节点 (node)       nodes(page)
            └─ 子节点        children(node)          # 分组 / 表格单元格
```

每个节点被投影成一条清单记录：

```json
{
  "id": "lt_stat_val_0_1",
  "path": "p1/n2",
  "page": 1,
  "index": 2,
  "depth": 0,
  "role": "value",              // 语义槽位：title/body/card/value/label/foot…
  "type": "text",
  "box": { "x": 361, "y": 170, "w": 277, "h": 140 },
  "text": "3.5x",
  "charCount": 4
}
```

清单一次读全，之后所有修改只认 `id`（或 `path`）。

## 3. API（`@capyclaw/document-workbench/model`）

| 能力 | 函数 | 说明 |
|---|---|---|
| 稳定 ID | `slotId('value', 1, 0)` → `value_1_0` | 生成时写进文档；`ensureIds` 给缺失节点补 ID |
| 清单 | `buildManifest(doc, schema)` | 一次遍历产出 `pages/nodes/byId/byPath` |
| 定位 | `locate(manifest, {page, role})` | 多条件取交集；不唯一抛 `LOCATOR_AMBIGUOUS` 并给候选 |
| 批量定位 | `locateAll(manifest, locator)` | 稳定排序，用于「这一页所有卡片」 |
| 编辑计划 | `planEdit(manifest, [{locate, patch}])` | 解析成 `{op, target:{id,path}, patch}` |
| 纯改写 | `applyPlan(doc, plan, schema)` | 返回新树 + `applied/skipped`，不就地修改 |
| 校验 | `validateManifest(manifest, opts)` | 重复/缺失 ID、空页、越界、超长文本 |

定位器字段：`id / path / page / role / type / text / index`；`text` 支持数组（全部命中）。

## 4. 接入一份新文档形态：只写 6 个函数

```js
export const schema = {
  pages:   (doc) => doc.pages,
  pageId:  (page, i) => page.id ?? `p${i}`,
  nodes:   (page) => page.elements,
  nodeId:  (node) => node.id,
  nodeType:(node) => node.type,
  role:    (node) => node.role,          // 可选
  box:     (node) => ({ x: node.left, y: node.top, w: node.width, h: node.height }),
  text:    (node) => node.content ?? node.value,
  pageSize:() => ({ w: 1000, h: 562.5 }), // 可选：启用越界校验
}
```

有了它，`buildManifest / locate / planEdit / applyPlan / validateManifest` 全部可用。

## 5. 脚手架：三件套直接生成

```bash
node tooling/tools/capyclaw-plugin-generator/bin/create-doc-model.mjs \
  --ns sheet --title "表格工作台" --out ./my-plugins/sheet
```

生成：

```
model/schema.mjs        唯一要按领域改的文件（含示例文档 sampleDoc）
model/tools.mjs         <ns>_read / <ns>_edit / <ns>_validate 三个工具工厂
model/model.test.mjs    定位 → 打补丁 → 校验 + 工具端到端（可直接跑）
model/README.md         接入步骤
```

宿主只注入两个 I/O：

```js
createModelTools({
  schema,
  readDoc: () => bridge.getDoc(),
  writeDoc: (doc, title) => bridge.push([{ cmd: 'setValue', args: [doc] }], title),
  defineTool, defineCapability,
  ns: 'sheet',
})
```

## 6. 三条硬约定

1. **ID 在生成时写入**，移动/改样式都不变。没有 ID 的元素只能按路径寻址，重排即失效。
2. **一次读、一次改**：不要边读边改，也不要靠截图猜坐标；改完再读一次确认。
3. **歧义必须报错**：`LOCATOR_AMBIGUOUS` 带候选，让调用方补条件，而不是悄悄改第一个。

## 7. 位置与后续

- 实现：`layers/l2-libraries/capyclaw-document-workbench/src/model/`（导出 `./model`）
- 测试：`layers/l2-libraries/capyclaw-document-workbench/test/model.test.mjs`（16 项）
- 脚手架：`tooling/tools/capyclaw-plugin-generator/{bin/create-doc-model.mjs,templates/doc-model/}`

## 7. 适配落地

| 工作台 | 适配文件 | 能力 | 说明 |
|---|---|---|---|
| PPT | [deck-schema.mjs](../layers/l3-suites/ppt/src/mcp/tools/model/deck-schema.mjs) | 完整（ID + 角色 + 几何 + 审计） | 把 `lt_*` 语义 ID 还原成 `title/value/label/card…`，`ppt_audit` 已合并模型检查 |
| Canvas | [doc-schema.mjs](../layers/l3-suites/canvas/src/mcp/tools/model/doc-schema.mjs) | 路径寻址（无 ID）+ 重复文案审计 | 三区投影为三页；`canvas_audit` 已合并模型检查 |

**Canvas 的关键发现（实测）**：Canvas 内核只保留已知字段——用 `appendElementList`
把带 `id` 的元素写进去，读回来时 `id` 已被丢弃。所以 Canvas **不可能**靠文档字段维持稳定 ID，
只能按路径（`p1/n2`）寻址；这一结论已写进适配文件，避免以后有人再试一遍。

## 8. 后续（按收益排序）

1. 把 `server/shared` 快照换成真正的包依赖（桥的运行时目前仍是构建期拷贝）；
2. Canvas 若要「按 ID 改」，需要内核先支持持久化元素 ID（当前被 schema 过滤掉）；
3. 把 `validateManifest` 的越界/密度规则与各 suite 已有的版式检查去重合并。
