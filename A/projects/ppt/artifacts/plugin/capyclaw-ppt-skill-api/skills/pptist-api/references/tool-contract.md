# PPTist Workbench 工具契约

- contractVersion: `2.5.0`
- packageVersion: `2.5.71`
- toolCount: 32
- features: `deck.manuscript`, `deck.contract`, `deck.read`, `deck.audit`, `deck.inspect`, `deck.task`, `deck.write`, `deck.compose`, `deck.recolor`, `deck.image`, `media.search`, `deck.screenshot`, `deck.present`, `deck.undo`, `deck.chart`, `deck.table`, `deck.notes`, `deck.shape`, `deck.line`, `deck.formula`, `deck.import`, `deck.export`

## 能力

- `manuscript`（稿件（唯一真源））：`ppt_outline`, `ppt_write`, `ppt_edit`, `ppt_check`
- `contract`（契约探测）：`ppt_capabilities`
- `deck`（读取演示文稿）：`ppt_get_deck`
- `audit`（确定性审计）：`ppt_audit`
- `inspect`（版面体检）：`ppt_inspect`
- `task`（任务恢复）：`ppt_task`
- `text`（文字与槽位）：`ppt_text`, `ppt_fill`
- `style`（主题与背景）：`ppt_style`
- `element`（元素编辑）：`ppt_element`
- `slide`（页面管理）：`ppt_slide`
- `apply`（底层指令）：`ppt_apply`
- `compose`（成稿编排）：`ppt_deck`, `ppt_page`
- `recolor`（整体换色）：`ppt_recolor`
- `image`（图片）：`ppt_image`
- `imagesearch`（图片检索）：`ppt_images`
- `screenshot`（实时画面）：`ppt_screenshot`
- `present`（放映）：`ppt_present`
- `history`（撤销重做）：`ppt_history`
- `chart`（图表）：`ppt_chart`
- `table`（表格）：`ppt_table`, `ppt_table_cells`
- `notes`（演讲备注）：`ppt_notes`
- `shape`（形状库）：`ppt_shape`
- `line`（线条）：`ppt_line`
- `formula`（数学公式）：`ppt_formula`
- `import`（导入 PPTX）：`ppt_import_pptx`
- `export`（导出 PPTX）：`ppt_export_pptx`

> 本文件由 npm run build 生成，禁止手改。

## `ppt_outline`

- kind: `read`
- since: `2.5.0`
- capability: `manuscript`

读稿件（PPT 的唯一真源）：返回块 id 列表、每块版式与标题、编译产生的问题清单，以及稿件原文。改 PPT 前先读这里；用 ppt_edit 按块 id 改，不要用元素级工具挪坐标。

```json
{
  "type": "object",
  "properties": {
    "withSource": {
      "type": "boolean",
      "description": "是否返回稿件原文（默认 true）；只要块表时可传 false"
    }
  },
  "additionalProperties": false
}
```

## `ppt_write`

- kind: `write`
- since: `2.5.0`
- capability: `manuscript`

用一份完整稿件成稿（替换当前 deck）。稿件是 markdown 骨架：frontmatter（title/preset）+ 每页 `## 标题 {#id layout=x}` + 条目/表格/引用。首次成稿、大改结构、或用户直接给了文字稿时用它；只改一处请用 ppt_edit。

```json
{
  "type": "object",
  "properties": {
    "src": {
      "type": "string",
      "description": "完整稿件文本（含 frontmatter 与所有 ## 页）"
    },
    "force": {
      "type": "boolean",
      "description": "稿件与当前 deck 不一致时是否强制覆盖（会丢掉元素级/人工改动）"
    },
    "withBlocks": {
      "type": "boolean",
      "description": "写完是否回传完整块表（默认 false，只看结果）"
    }
  },
  "required": [
    "src"
  ],
  "additionalProperties": false
}
```

## `ppt_edit`

- kind: `write`
- since: `2.5.0`
- capability: `manuscript`

按块 id 改稿（surgical patch）：一次提交多条块级操作，服务端合并后重新编译整份 deck。改一条要点 = replace 那一块的 text，不需要重发整稿。id 也可以写序号（「3」）或标题，所以用户点名某一页时可以不先读块表。客户看见的改动只有真正变了的那几页。findings 里 level=error 的条目会让写入被拒绝（wrote:false），warn/info 是提示但已写盘。

```json
{
  "type": "object",
  "properties": {
    "ops": {
      "type": "array",
      "minItems": 1,
      "maxItems": 40,
      "description": "块级操作，按顺序执行；单条失败不中断，全部问题一次返回",
      "items": {
        "type": "object",
        "properties": {
          "op": {
            "type": "string",
            "enum": [
              "replace",
              "remove",
              "insert",
              "move"
            ]
          },
          "id": {
            "type": "string",
            "description": "块 id（如 p3）；也接受序号「3」或标题「结论」（唯一定位），这样不必先读一遍块表"
          },
          "title": {
            "type": "string",
            "description": "replace/insert：新的页标题"
          },
          "text": {
            "type": "string",
            "description": "块正文（不含 `## ` 标题行）：条目用 `- `，两栏用 `### `，表格用 `| a | b |`"
          },
          "after": {
            "type": "string",
            "description": "insert/move 的锚点：放到该块之后"
          },
          "before": {
            "type": "string",
            "description": "insert/move 的锚点：放到该块之前"
          },
          "layout": {
            "type": "string",
            "enum": [
              "cover",
              "section",
              "bullets",
              "two",
              "stat",
              "table",
              "chart",
              "formula",
              "quote",
              "end"
            ],
            "description": "replace/insert：版式；insert 省略时按内容推断，replace 省略时保持原版式"
          }
        },
        "required": [
          "op"
        ],
        "additionalProperties": false
      }
    },
    "force": {
      "type": "boolean",
      "description": "是否以稿件为准重建（画布上的临时改动会丢）。默认 false 就够用——不一致时本来就会按稿件重建并报 deck-rebased"
    },
    "withBlocks": {
      "type": "boolean",
      "description": "改完是否回传完整块表（默认 false，只看结果）"
    }
  },
  "required": [
    "ops"
  ],
  "additionalProperties": false
}
```

## `ppt_check`

- kind: `read`
- since: `2.5.0`
- capability: `manuscript`

只编译校验、不写盘：给出会截断/丢弃/推断/结构不匹配的全部问题，以及编译产物的 audit 结论。改稿前想先确认后果时用。

```json
{
  "type": "object",
  "properties": {
    "src": {
      "type": "string",
      "description": "要校验的稿件；省略则校验当前稿件"
    },
    "ops": {
      "type": "array",
      "minItems": 1,
      "maxItems": 40,
      "description": "可选：先在这些块级操作上试算，再校验结果（不会落盘）",
      "items": {
        "type": "object",
        "properties": {
          "op": {
            "type": "string",
            "enum": [
              "replace",
              "remove",
              "insert",
              "move"
            ]
          },
          "id": {
            "type": "string",
            "description": "块 id（如 p3）；也接受序号「3」或标题「结论」（唯一定位），这样不必先读一遍块表"
          },
          "title": {
            "type": "string",
            "description": "replace/insert：新的页标题"
          },
          "text": {
            "type": "string",
            "description": "块正文（不含 `## ` 标题行）：条目用 `- `，两栏用 `### `，表格用 `| a | b |`"
          },
          "after": {
            "type": "string",
            "description": "insert/move 的锚点：放到该块之后"
          },
          "before": {
            "type": "string",
            "description": "insert/move 的锚点：放到该块之前"
          },
          "layout": {
            "type": "string",
            "enum": [
              "cover",
              "section",
              "bullets",
              "two",
              "stat",
              "table",
              "chart",
              "formula",
              "quote",
              "end"
            ],
            "description": "replace/insert：版式；insert 省略时按内容推断，replace 省略时保持原版式"
          }
        },
        "required": [
          "op"
        ],
        "additionalProperties": false
      }
    }
  },
  "additionalProperties": false
}
```

## `ppt_capabilities`

- kind: `read`
- since: `2.0.0`
- capability: `contract`

返回工作台契约版本、工具清单、能力清单、能力标签与编辑器地址。skill 加载后先调用一次；工具缺失或 major 版本不一致时停止并提示升级。

```json
{
  "type": "object",
  "properties": {},
  "additionalProperties": false
}
```

## `ppt_get_deck`

- kind: `read`
- since: `1.0.0`
- capability: `deck`

读当前演示文稿：标题、每页背景/元素。需要精确定位（页号/元素 id）时调用；改背景/加页/改首个文本不要先读。

```json
{
  "type": "object",
  "properties": {
    "detailed": {
      "type": "boolean",
      "description": "元素几何/颜色等细节（缺省只给摘要）"
    }
  },
  "additionalProperties": false
}
```

## `ppt_audit`

- kind: `read`
- since: `2.1.0`
- capability: `audit`

确定性审计当前 deck：文字越界/溢出/重叠、同文案重复、文字隐形/被遮挡、有效背景对比度、重复版式、配色漂移、重复图片、页面密度。返回 pass/blocking；交付前或截图前调用，pass=false 不得说审计通过。

```json
{
  "type": "object",
  "properties": {},
  "additionalProperties": false
}
```

## `ppt_inspect`

- kind: `read`
- since: `2.5.53`
- capability: `inspect`

版面体检（不需要编辑器在线）：逐元素给出位置/尺寸/字号/排了几行/需要多高/盒子多高，标出文字溢出、越界、元素重叠、字号过小，并指出溢出的文字会压住下面哪个元素。用户问「这页布局为什么难看」时先看这里（比截图可靠：不依赖窗口、不缩小、每次结果一样）。

```json
{
  "type": "object",
  "properties": {
    "slide": {
      "anyOf": [
        {
          "type": "integer"
        },
        {
          "type": "string"
        }
      ],
      "description": "只看某一页：页号 1 起（第 3 页写 3），也可写 #p3 / slide id / 标题片段；省略则体检整份"
    },
    "verbose": {
      "type": "boolean",
      "description": "连没问题的元素也逐条列出（默认只列有问题的元素；指定 slide 时该页自动全列）"
    }
  },
  "additionalProperties": false
}
```

## `ppt_task`

- kind: `read`
- since: `2.2.0`
- capability: `task`

任务恢复：status 查当前进度/待处理批次/最近 checkpoint；list 列 checkpoint；checkpoint 保存命名快照；restore 恢复快照。长任务每阶段保存一次。

```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": [
        "status",
        "list",
        "checkpoint",
        "restore"
      ]
    },
    "name": {
      "type": "string",
      "maxLength": 64,
      "description": "checkpoint 名称（字母/数字/._-）"
    },
    "meta": {
      "type": "object",
      "description": "checkpoint 附带的 goal/plan/next 等元数据"
    }
  },
  "required": [
    "action"
  ],
  "additionalProperties": false
}
```

## `ppt_text`

- kind: `write`
- since: `1.0.0`
- capability: `text`

改文字：某页或某几页（缺省全部页）的首个文本，或指定 element_id 的文本；可同时改字号/颜色/加粗/对齐。首个文本优先取 text 元素，纯图形文字页回退到带文字的 shape。

```json
{
  "type": "object",
  "properties": {
    "text": {
      "type": "string",
      "maxLength": 2000
    },
    "slide": {
      "type": "integer",
      "description": "0 起页号"
    },
    "slides": {
      "type": "array",
      "maxItems": 100,
      "items": {
        "type": "integer"
      },
      "description": "0 起页号数组（缺省=全部）"
    },
    "element_id": {
      "type": "string",
      "description": "元素 id（缺省=首个文本）"
    },
    "font_size": {
      "type": "integer"
    },
    "color": {
      "type": "string",
      "description": "CSS 颜色或中文色名"
    },
    "bold": {
      "type": "boolean"
    },
    "align": {
      "type": "string",
      "enum": [
        "left",
        "center",
        "right",
        "justify"
      ]
    }
  },
  "required": [
    "text"
  ],
  "additionalProperties": false
}
```

## `ppt_fill`

- kind: `write`
- since: `1.0.0`
- capability: `text`

填充文字槽位：把某页的第 slot 个文字载体（0 起，含带文字的 shape）改成 text，可带字号/颜色/加粗/对齐。保留原版式。

```json
{
  "type": "object",
  "properties": {
    "slide": {
      "type": "integer",
      "description": "0 起页号"
    },
    "slot": {
      "type": "integer",
      "description": "该页第几个文字载体（0 起，含图形内文字）"
    },
    "text": {
      "type": "string"
    },
    "font_size": {
      "type": "integer"
    },
    "color": {
      "type": "string"
    },
    "bold": {
      "type": "boolean"
    },
    "align": {
      "type": "string"
    }
  },
  "required": [
    "slide",
    "slot",
    "text"
  ],
  "additionalProperties": false
}
```

## `ppt_style`

- kind: `write`
- since: `1.0.0`
- capability: `style`

整体样式：背景色（可指定页），文字颜色，字体名，主题色数组。浅底会自动配深字、深底配白字。

```json
{
  "type": "object",
  "properties": {
    "background": {
      "type": "string",
      "description": "背景色（CSS 或中文色名）"
    },
    "slides": {
      "type": "array",
      "items": {
        "type": "integer"
      },
      "description": "只改这些页的背景；缺省全部"
    },
    "contrast": {
      "type": "boolean",
      "description": "自动对比度，缺省 true"
    },
    "text_color": {
      "type": "string",
      "description": "全局正文颜色"
    },
    "font_name": {
      "type": "string"
    },
    "theme_colors": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "description": "主题色数组"
    }
  },
  "additionalProperties": false
}
```

## `ppt_element`

- kind: `write`
- since: `1.0.0`
- capability: `element`

元素级编辑：add 加文本/形状/图片，update 改位置/尺寸/旋转/填充/文字样式，remove 删除。插入图片走 ppt_image 的同一实现。

```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": [
        "add",
        "update",
        "remove"
      ]
    },
    "slide": {
      "type": "integer",
      "description": "0 起页号"
    },
    "element_id": {
      "type": "string"
    },
    "element": {
      "type": "object",
      "description": "add 用：{type:'text'|'shape'|'image', text?/content?, src?(image), fill?, left?, top?, width?, height?, fontSize?, color?}"
    },
    "props": {
      "type": "object",
      "description": "update 用：{left?,top?,width?,height?,rotate?,opacity?,fill?,src?,text?,fontSize?,color?,bold?,align?}"
    }
  },
  "required": [
    "action",
    "slide"
  ],
  "additionalProperties": false
}
```

## `ppt_slide`

- kind: `write`
- since: `1.0.0`
- capability: `slide`

页管理：add（标题+要点）/remove/move/duplicate/select。

```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": [
        "add",
        "remove",
        "move",
        "duplicate",
        "select"
      ]
    },
    "index": {
      "type": "integer",
      "description": "目标页号（0 起）；add 时为插入位置，缺省末尾"
    },
    "to": {
      "type": "integer",
      "description": "move 的目标位置"
    },
    "title": {
      "type": "string",
      "maxLength": 40,
      "description": "add 的标题"
    },
    "bullets": {
      "type": "array",
      "maxItems": 8,
      "items": {
        "type": "string",
        "maxLength": 80
      }
    },
    "background": {
      "type": "string"
    }
  },
  "required": [
    "action"
  ],
  "additionalProperties": false
}
```

## `ppt_apply`

- kind: `write`
- since: `1.0.0`
- capability: `apply`

通用逃生口：一次提交任意底层指令数组（load / update-slide / add-element / set-background / theme / …），复杂组合动作用。

```json
{
  "type": "object",
  "properties": {
    "ops": {
      "type": "array",
      "maxItems": 100,
      "items": {
        "type": "object"
      },
      "description": "底层 op 数组（≤100）"
    },
    "title": {
      "type": "string",
      "maxLength": 120,
      "description": "deck 标题（可选）"
    }
  },
  "additionalProperties": false
}
```

## `ppt_deck`

- kind: `write`
- since: `1.0.0`
- capability: `compose`

从大纲一次成稿：按版式（cover/section/bullets/two/stat/table/chart/formula/quote/end）+ 设计预设（clean/business/warm/tech）生成整套专业排版 deck，替换当前内容。默认简洁成稿首选（preset: clean）。

```json
{
  "type": "object",
  "properties": {
    "title": {
      "type": "string",
      "maxLength": 40
    },
    "preset": {
      "type": "string",
      "enum": [
        "clean",
        "business",
        "warm",
        "tech"
      ]
    },
    "slides": {
      "type": "array",
      "maxItems": 30,
      "items": {
        "type": "object",
        "properties": {
          "layout": {
            "type": "string",
            "enum": [
              "cover",
              "section",
              "bullets",
              "two",
              "stat",
              "table",
              "chart",
              "formula",
              "quote",
              "end"
            ]
          },
          "title": {
            "type": "string",
            "maxLength": 40
          },
          "subtitle": {
            "type": "string",
            "maxLength": 80
          },
          "kicker": {
            "type": "string",
            "maxLength": 40
          },
          "index": {
            "type": "integer"
          },
          "bullets": {
            "type": "array",
            "maxItems": 8
          },
          "left": {
            "type": "object"
          },
          "right": {
            "type": "object"
          },
          "stats": {
            "type": "array",
            "maxItems": 4
          },
          "quote": {
            "type": "string",
            "maxLength": 300
          },
          "author": {
            "type": "string",
            "maxLength": 60
          },
          "note": {
            "type": "string",
            "maxLength": 300
          },
          "foot": {
            "type": "string",
            "maxLength": 100
          }
        },
        "required": [
          "layout"
        ]
      }
    }
  },
  "required": [
    "slides"
  ],
  "additionalProperties": false
}
```

## `ppt_page`

- kind: `write`
- since: `2.3.0`
- capability: `compose`

逐页成稿：一次只追加/替换当前一页（同一套 clean 版式），适合长 deck 分批落盘；首屏用 replace:true，后续逐页追加。

```json
{
  "type": "object",
  "properties": {
    "layout": {
      "type": "string",
      "enum": [
        "cover",
        "section",
        "bullets",
        "two",
        "stat",
        "table",
        "chart",
        "formula",
        "quote",
        "end"
      ]
    },
    "preset": {
      "type": "string",
      "enum": [
        "clean",
        "business",
        "warm",
        "tech"
      ]
    },
    "deck_title": {
      "type": "string",
      "maxLength": 40
    },
    "position": {
      "type": "integer",
      "description": "插入位置（0 起，缺省末尾）"
    },
    "replace": {
      "type": "boolean",
      "description": "true 时用这一页替换整个 deck（首屏用）"
    },
    "title": {
      "type": "string",
      "maxLength": 40
    },
    "subtitle": {
      "type": "string",
      "maxLength": 80
    },
    "kicker": {
      "type": "string",
      "maxLength": 40
    },
    "section_index": {
      "type": "integer",
      "description": "section 版式的章节序号"
    },
    "bullets": {
      "type": "array",
      "maxItems": 8
    },
    "left": {
      "type": "object"
    },
    "right": {
      "type": "object"
    },
    "stats": {
      "type": "array",
      "maxItems": 4
    },
    "quote": {
      "type": "string",
      "maxLength": 300
    },
    "author": {
      "type": "string",
      "maxLength": 60
    },
    "note": {
      "type": "string",
      "maxLength": 300
    },
    "foot": {
      "type": "string",
      "maxLength": 100
    }
  },
  "required": [
    "layout"
  ],
  "additionalProperties": false
}
```

## `ppt_recolor`

- kind: `write`
- since: `1.0.0`
- capability: `recolor`

一键整体换色（一次调用完成）：背景 + 全部文字对比色 + 装饰形状（线条/圆点/色条）统一色；承载文字的卡片/色块按新底色改成配套的表面色（浅底浅灰、深底深蓝灰），不会刷成文字色（否则文字会同色叠同色看不清）。改整体背景/配色时优先用它，禁止逐页 ppt_element 改色。

```json
{
  "type": "object",
  "properties": {
    "background": {
      "type": "string",
      "description": "新背景色（CSS 颜色或中文色名）"
    },
    "text": {
      "type": "string",
      "description": "文字颜色；缺省按背景自动对比（浅底深字/深底白字）"
    },
    "shapes": {
      "type": "string",
      "description": "装饰形状填充色；缺省跟随文字色（传 null 表示不改装饰）"
    },
    "slides": {
      "type": "array",
      "items": {
        "type": "integer"
      },
      "description": "只改这些页；缺省全部"
    }
  },
  "required": [
    "background"
  ],
  "additionalProperties": false
}
```

## `ppt_image`

- kind: `write`
- since: `1.0.0`
- capability: `image`

插入图片（一次完成，图片先写入媒体仓，deck 只存 <base>/media/<sha256> 引用）：attachment_id 取聊天图片附件的 sha256 id；也支持 path/src。src 走远程下载时带浏览器头、25s 超时、自动重试一次，上限 6MB。失败会返回 [错误码]：HOST_BLOCKED / HTTP_403 / TIMEOUT / TOO_LARGE 等——永久性失败不要重试同一链接或域名，改换来源或先用本地 path 下载。不要用 shell 找图，不要截图验证。

```json
{
  "type": "object",
  "properties": {
    "slide": {
      "type": "integer",
      "description": "0 起页号，缺省 0（封面）"
    },
    "attachment_id": {
      "type": "string",
      "description": "聊天图片附件的 attachmentId（sha256:…）"
    },
    "attachmentId": {
      "type": "string",
      "description": "attachment_id 的兼容别名"
    },
    "path": {
      "type": "string",
      "description": "本机图片路径（兼容旧用法）"
    },
    "src": {
      "type": "string",
      "description": "http(s) 或 data URL"
    },
    "left": {
      "type": "number"
    },
    "top": {
      "type": "number"
    },
    "width": {
      "type": "number"
    },
    "height": {
      "type": "number"
    }
  },
  "additionalProperties": false
}
```

## `ppt_images`

- kind: `read`
- since: `2.3.0`
- capability: `imagesearch`

图片搜索：返回已探测的候选直链（verified=能下载+真实宽度达标+不是带水印的图库预览/视频截帧，整轮 12s 内）。选中后直接用 ppt_image { src: url, slide } 插入，不要换 URL 试探。候选比搜索命中少是正常的：水印图库、缩略图、视频截帧、尺寸不够的都被剔掉了。

```json
{
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "maxLength": 120,
      "description": "中文或英文图片搜索词"
    },
    "count": {
      "type": "integer",
      "minimum": 1,
      "maximum": 12,
      "description": "需要的候选数量，缺省 6"
    },
    "min_width": {
      "type": "integer",
      "description": "最小宽度像素，缺省 480；显式传了就只返回量得出且达标的图"
    }
  },
  "required": [
    "query"
  ],
  "additionalProperties": false
}
```

## `ppt_screenshot`

- kind: `read`
- since: `1.0.0`
- capability: `screenshot`

看画面：带 slide 时渲染该页大图（编辑器在线走真实像素，不在线自动改用 LibreOffice 离线渲染）；不带 slide 得到整份缩略拼图。离线渲染是排版近似（字体/字距可能不同），够看溢出、重叠、留白与配色。单纯判断「布局哪里不对」请先用 ppt_inspect（确定性数字、几十毫秒）。

```json
{
  "type": "object",
  "properties": {
    "slide": {
      "anyOf": [
        {
          "type": "integer"
        },
        {
          "type": "string"
        }
      ],
      "description": "只看某一页：页号 1 起（第 3 页写 3），也可写 #p3 / slide id / 标题片段；省略则整份拼图（离线时只渲染第 1 页）"
    },
    "width": {
      "type": "integer",
      "minimum": 400,
      "maximum": 2400,
      "description": "渲染宽度（像素）：编辑器默认 1200，离线默认 1600；越大越清晰、返回的图越大"
    },
    "engine": {
      "type": "string",
      "enum": [
        "auto",
        "editor",
        "offline"
      ],
      "description": "auto（默认）编辑器在线用编辑器、否则离线；editor 强制实时画面；offline 强制离线渲染"
    }
  },
  "additionalProperties": false
}
```

## `ppt_present`

- kind: `control`
- since: `1.0.0`
- capability: `present`

放映控制：start（可指定起始页）/ exit。

```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": [
        "start",
        "exit"
      ]
    },
    "slide": {
      "type": "integer",
      "description": "start 的起始页（0 起）"
    }
  },
  "required": [
    "action"
  ],
  "additionalProperties": false
}
```

## `ppt_history`

- kind: `control`
- since: `1.0.0`
- capability: `history`

撤销/重做。

```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": [
        "undo",
        "redo"
      ]
    }
  },
  "required": [
    "action"
  ],
  "additionalProperties": false
}
```

## `ppt_chart`

- kind: `write`
- since: `2.2.0`
- capability: `chart`

插入或更新图表（PPTist 原生 echarts 图表）。给定数据即可生成柱/条/折线/面积/饼/环/雷达/散点图，支持多种数据格式（labels+series、表格 rows、键值对 items）。带 element_id 时为更新已有图表。

```json
{
  "type": "object",
  "properties": {
    "slide": {
      "type": "integer",
      "description": "0 起页号，默认 0"
    },
    "chart_type": {
      "type": "string",
      "enum": [
        "bar",
        "column",
        "line",
        "area",
        "pie",
        "ring",
        "radar",
        "scatter"
      ],
      "description": "图表类型，新增必填"
    },
    "data": {
      "type": "object",
      "description": "数据，支持多种格式：{labels:[...], series:[[...]]} / {labels:[...], values:[...]} 单系列 / {headers:[...], rows:[[...]]} 表格式（首列类目，其余列系列） / {items:[[name,value]...]} 饼图式"
    },
    "element_id": {
      "type": "string",
      "description": "更新模式：要更新的图表元素 id"
    },
    "options": {
      "type": "object",
      "description": "渲染选项 {lineSmooth?:折线平滑, stack?:堆叠}",
      "properties": {
        "lineSmooth": {
          "type": "boolean"
        },
        "stack": {
          "type": "boolean"
        }
      },
      "additionalProperties": false
    },
    "colors": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "description": "系列配色（缺省用幻灯片主题色）"
    },
    "text_color": {
      "type": "string",
      "description": "图表文字颜色"
    },
    "left": {
      "type": "number"
    },
    "top": {
      "type": "number"
    },
    "width": {
      "type": "number"
    },
    "height": {
      "type": "number"
    }
  },
  "required": [
    "slide"
  ],
  "additionalProperties": false
}
```

## `ppt_table`

- kind: `write`
- since: `2.2.0`
- capability: `table`

插入或整体更新表格（PPTist 原生表格）。rows 为二维数组，字符串/数字直接作单元格；header: true 时首行渲染为加粗底色表头。带 element_id 时整体替换该表格数据。

```json
{
  "type": "object",
  "properties": {
    "slide": {
      "type": "integer",
      "description": "0 起页号，默认 0"
    },
    "rows": {
      "type": "array",
      "description": "二维数组，如 [[\"区域\",\"目标\"],[\"华东\",70],[\"华南\",66]]；单元格也可用对象 {text, bold, color, backcolor, align, fontsize}",
      "items": {
        "type": "array"
      }
    },
    "header": {
      "type": "boolean",
      "description": "首行作为表头（加粗 + 主题色浅底）"
    },
    "theme_color": {
      "type": "string",
      "description": "表格主题色（表头底色由此淡化生成），默认 #5b9bd5"
    },
    "element_id": {
      "type": "string",
      "description": "更新模式：整体替换该表格的数据/列宽"
    },
    "col_widths": {
      "type": "array",
      "items": {
        "type": "number"
      },
      "description": "列宽比例或像素（自动归一）"
    },
    "cell_min_height": {
      "type": "number",
      "description": "单元格最小高度，默认 36"
    },
    "left": {
      "type": "number"
    },
    "top": {
      "type": "number"
    },
    "width": {
      "type": "number"
    },
    "height": {
      "type": "number"
    }
  },
  "required": [
    "slide",
    "rows"
  ],
  "additionalProperties": false
}
```

## `ppt_table_cells`

- kind: `write`
- since: `2.2.0`
- capability: `table`

精修已有表格的单元格：改文字 / 加粗 / 颜色 / 底色 / 对齐 / 字号，也可换表格主题色。行号列号从 0 起，元素 id 可用 ppt_get_deck 查询。

```json
{
  "type": "object",
  "properties": {
    "slide": {
      "type": "integer",
      "description": "0 起页号，默认 0"
    },
    "element_id": {
      "type": "string",
      "description": "表格元素 id"
    },
    "cells": {
      "type": "array",
      "description": "单元格补丁列表",
      "items": {
        "type": "object",
        "properties": {
          "row": {
            "type": "integer",
            "description": "0 起行号"
          },
          "col": {
            "type": "integer",
            "description": "0 起列号"
          },
          "text": {
            "type": "string"
          },
          "bold": {
            "type": "boolean"
          },
          "color": {
            "type": "string",
            "description": "文字颜色"
          },
          "backcolor": {
            "type": "string",
            "description": "单元格底色"
          },
          "align": {
            "type": "string",
            "enum": [
              "left",
              "center",
              "right"
            ]
          },
          "fontsize": {
            "type": "number"
          }
        },
        "required": [
          "row",
          "col"
        ],
        "additionalProperties": false
      }
    },
    "theme_color": {
      "type": "string",
      "description": "顺带更换表格主题色"
    }
  },
  "required": [
    "slide",
    "element_id",
    "cells"
  ],
  "additionalProperties": false
}
```

## `ppt_notes`

- kind: `write`
- since: `2.2.0`
- capability: `notes`

设置指定页的演讲者备注（显示在编辑器备注面板，导出 PPTX 一并保留）。传空字符串清空。

```json
{
  "type": "object",
  "properties": {
    "slide": {
      "type": "integer",
      "description": "0 起页号"
    },
    "notes": {
      "type": "string",
      "maxLength": 2000,
      "description": "备注内容；空字符串清空"
    }
  },
  "required": [
    "slide",
    "notes"
  ],
  "additionalProperties": false
}
```

## `ppt_shape`

- kind: `write`
- since: `2.2.0`
- capability: `shape`

插入形状。shape 从内置库选（rect / round-rect / circle / triangle / triangle-down / diamond / pentagon / hexagon / star-5 / arrow-right / arrow-left / arrow-up / arrow-down / double-arrow / bubble / heart / cloud / bolt / cross / pie-quarter / cylinder / round-frame），也可传自定义 SVG path + viewBox。装饰、流程节点、强调块都走这里。

```json
{
  "type": "object",
  "properties": {
    "slide": {
      "type": "integer",
      "description": "0 起页号，默认 0"
    },
    "shape": {
      "type": "string",
      "description": "内置形状 key，如 circle / arrow-right / star-5 / round-rect"
    },
    "path": {
      "type": "string",
      "description": "自定义 SVG path（与 shape 二选一，优先生效）"
    },
    "viewBox": {
      "type": "array",
      "items": {
        "type": "number"
      },
      "description": "自定义 path 的 viewBox [w, h]，默认 [200, 200]"
    },
    "fill": {
      "type": "string",
      "description": "填充色，默认 #5b9bd5"
    },
    "left": {
      "type": "number"
    },
    "top": {
      "type": "number"
    },
    "width": {
      "type": "number",
      "description": "默认 200"
    },
    "height": {
      "type": "number",
      "description": "默认 200"
    },
    "rotate": {
      "type": "number"
    }
  },
  "required": [
    "slide"
  ],
  "additionalProperties": false
}
```

## `ppt_line`

- kind: `write`
- since: `2.2.0`
- capability: `line`

画一条线（直线 / 虚线 / 折线）。给起点终点画布坐标即可，包围盒自动计算；端点箭头可选 arrow / triangle / dot / square；broken 给拐点画布坐标可画折线。

```json
{
  "type": "object",
  "properties": {
    "slide": {
      "type": "integer",
      "description": "0 起页号，默认 0"
    },
    "x1": {
      "type": "number",
      "description": "起点 x（画布坐标）"
    },
    "y1": {
      "type": "number",
      "description": "起点 y"
    },
    "x2": {
      "type": "number",
      "description": "终点 x"
    },
    "y2": {
      "type": "number",
      "description": "终点 y"
    },
    "color": {
      "type": "string",
      "description": "线色，默认 #5b9bd5"
    },
    "style": {
      "type": "string",
      "enum": [
        "solid",
        "dashed"
      ],
      "description": "默认 solid"
    },
    "width": {
      "type": "number",
      "description": "线宽，默认 2"
    },
    "start_point": {
      "type": "string",
      "enum": [
        "none",
        "arrow",
        "triangle",
        "dot",
        "square"
      ],
      "description": "起点箭头，默认 none"
    },
    "end_point": {
      "type": "string",
      "enum": [
        "none",
        "arrow",
        "triangle",
        "dot",
        "square"
      ],
      "description": "终点箭头，默认 none"
    },
    "broken": {
      "type": "array",
      "items": {
        "type": "number"
      },
      "description": "折线拐点 [x, y]（画布坐标，产生 ┳ 型连接）"
    }
  },
  "required": [
    "slide",
    "x1",
    "y1",
    "x2",
    "y2"
  ],
  "additionalProperties": false
}
```

## `ppt_formula`

- kind: `write`
- since: `2.2.0`
- capability: `formula`

插入或更新数学公式（TeX 语法，PPTist 原生 latex 元素，手写风描边渲染）。支持分式 \frac{}{}、上下标 ^ _、根号 \sqrt、求和积分 \sum \int、希腊字母、矩阵等；渲染由内置 hfmath 引擎完成。带 element_id 时为更新（重新渲染并替换）。

```json
{
  "type": "object",
  "properties": {
    "slide": {
      "type": "integer",
      "description": "0 起页号，默认 0"
    },
    "latex": {
      "type": "string",
      "description": "TeX 公式，如 E=mc^2 / \\frac{a}{b} / \\int_0^1 x^2 dx"
    },
    "element_id": {
      "type": "string",
      "description": "更新模式：要更新的公式元素 id"
    },
    "color": {
      "type": "string",
      "description": "笔画颜色，默认 #333333"
    },
    "stroke_width": {
      "type": "number",
      "description": "笔画宽度，默认 2"
    },
    "left": {
      "type": "number"
    },
    "top": {
      "type": "number"
    },
    "width": {
      "type": "number",
      "description": "默认按渲染原始尺寸"
    },
    "height": {
      "type": "number",
      "description": "默认按渲染原始尺寸（fixedRatio 锁比例）"
    }
  },
  "required": [
    "slide",
    "latex"
  ],
  "additionalProperties": false
}
```

## `ppt_import_pptx`

- kind: `write`
- since: `2.4.0`
- capability: `import`

打开本机 .pptx：交给当前编辑器的原生导入器转换成可编辑 deck。导入后返回标题/页数/每页元素摘要；动画、母版、SmartArt、复杂图表等可能丢失。

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "本机 .pptx 文件路径（绝对路径，或相对 MCP 进程 cwd）"
    },
    "data": {
      "type": "string",
      "description": "可选：PPTX 的 base64 内容（无法访问 path 时使用）"
    },
    "name": {
      "type": "string",
      "maxLength": 200,
      "description": "显示文件名；缺省取 path 的 basename"
    },
    "mode": {
      "type": "string",
      "enum": [
        "replace",
        "append"
      ],
      "description": "replace（默认）用导入内容替换当前 deck；append 追加到现有页之后"
    },
    "wait_ms": {
      "type": "integer",
      "minimum": 1000,
      "maximum": 300000,
      "description": "等待编辑器完成导入的毫秒数（默认 180000）"
    }
  },
  "additionalProperties": false
}
```

## `ppt_export_pptx`

- kind: `write`
- since: `2.4.0`
- capability: `export`

把当前 deck 导出为本机 .pptx 文件（pptxgenjs）。支持文字/形状/图片/线条/表格/图表/背景/备注；自定义 SVG 路径用矩形近似，LaTeX/音视频跳过。返回文件绝对路径与降级项。

```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "输出 .pptx 路径，或已存在的目录；缺省写到系统临时目录 ppt-exports/"
    },
    "file_name": {
      "type": "string",
      "maxLength": 160,
      "description": "文件名（可省略 .pptx）；path 为目录/缺省时使用"
    },
    "slide_indices": {
      "type": "array",
      "items": {
        "type": "integer",
        "minimum": 0
      },
      "maxItems": 200,
      "description": "只导出指定页（0 基）；缺省导出全部"
    },
    "include_notes": {
      "type": "boolean",
      "description": "是否写入演讲者备注（默认 true）"
    },
    "overwrite": {
      "type": "boolean",
      "description": "目标已存在时是否覆盖；保存回原文件必须显式 true"
    },
    "backup": {
      "type": "boolean",
      "description": "覆盖前是否备份为 <name>.bak-<时间>.pptx（默认 true）"
    }
  },
  "additionalProperties": false
}
```
