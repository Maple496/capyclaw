# Browser Workbench 工具契约

- contractVersion: `1.3.0`
- packageVersion: `0.1.28`
- toolCount: 18
- features: `browser.contract`, `browser.navigation`, `browser.snapshot`, `browser.interaction`, `browser.tabs`, `browser.screenshot`, `browser.session`, `browser.evaluate`

## 能力

- `contract`（契约探测）：`[object Object]`
- `navigation`（导航）：`[object Object]`
- `snapshot`（页面快照）：`[object Object]`
- `interaction`（页面交互）：`[object Object]`, `[object Object]`, `[object Object]`, `[object Object]`, `[object Object]`, `[object Object]`, `[object Object]`, `[object Object]`
- `tabs`（标签页管理）：`[object Object]`
- `screenshot`（页面截图）：`[object Object]`
- `session`（会话管理）：`[object Object]`, `[object Object]`, `[object Object]`, `[object Object]`
- `evaluate`（页面脚本）：`[object Object]`

> 本文件由 npm run build 生成，禁止手改。

## `browser_capabilities`

- kind: `read`
- since: `1.0.0`
- capability: `contract`

返回工作台契约版本、工具清单、能力清单与引擎状态。skill 加载后先调用一次；工具缺失或 major 版本不一致时停止并提示升级。默认紧凑模式（只给名字/状态，省 token）；需要能力描述与 tags 时传 detail="full"。

```json
{
  "type": "object",
  "properties": {
    "detail": {
      "type": "string",
      "enum": [
        "compact",
        "full"
      ],
      "description": "报告详细度，默认 compact"
    }
  },
  "additionalProperties": false
}
```

## `browser_navigate`

- kind: `write`
- since: `1.0.0`
- capability: `navigation`

打开网址（仅 http/https；URL 内嵌用户名密码会被拒绝）。首次调用会自动拉起浏览器（默认有头可见，登录态持久化）。返回新页面的元素快照，后续动作直接引用其中的 ref。导航超时会返回当前已渲染的快照并标注 [NAV_TIMEOUT]，不是空错误。

```json
{
  "type": "object",
  "properties": {
    "url": {
      "type": "string",
      "maxLength": 2048,
      "description": "目标网址，如 https://example.com/"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "在指定标签页打开（缺省=当前活动标签页；浏览器未启动时自动新建）"
    }
  },
  "required": [
    "url"
  ],
  "additionalProperties": false
}
```

## `browser_snapshot`

- kind: `read`
- since: `1.0.0`
- capability: `snapshot`

观察当前页面：返回可交互元素（链接/按钮/输入框/下拉…）与结构节点（标题/图片）的缩进文本树，每个元素带 ref=eN。click/fill/select 等动作只用 ref 定位；页面变化后 ref 会过期（报 STALE_SNAPSHOT），重新快照即可。

```json
{
  "type": "object",
  "properties": {
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "additionalProperties": false
}
```

## `browser_click`

- kind: `write`
- since: `1.0.0`
- capability: `interaction`

点击元素。ref 来自最近一次快照（首选）；快照里没有的元素（无 role 的 div 按钮等）用 selector 或 text 兜底。元素已变化时报 STALE_SNAPSHOT，重新快照后用新 ref。动作成功后返回新快照。

```json
{
  "type": "object",
  "properties": {
    "ref": {
      "type": "string",
      "maxLength": 16,
      "description": "快照里的元素引用，如 e5（首选）"
    },
    "selector": {
      "type": "string",
      "maxLength": 300,
      "description": "CSS 选择器兜底，如 .next-btn"
    },
    "text": {
      "type": "string",
      "maxLength": 120,
      "description": "可见文案兜底，如「下一步」"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "additionalProperties": false
}
```

## `browser_drag`

- kind: `write`
- since: `1.2.0`
- capability: `interaction`

拖拽：滑块验证、拖放排序。起点可以给 ref / selector / text；终点给 toRef / toSelector / toText，或直接用 dx/dy 相对位移（滑块常用 dx）。内部按多步轨迹移动再松手，比一步到位更像人。成功后返回新快照。

```json
{
  "type": "object",
  "properties": {
    "ref": {
      "type": "string",
      "maxLength": 16,
      "description": "起点 ref（首选）"
    },
    "selector": {
      "type": "string",
      "maxLength": 300,
      "description": "起点 CSS 选择器兜底"
    },
    "text": {
      "type": "string",
      "maxLength": 120,
      "description": "起点可见文案兜底"
    },
    "toRef": {
      "type": "string",
      "maxLength": 16,
      "description": "终点 ref"
    },
    "toSelector": {
      "type": "string",
      "maxLength": 300,
      "description": "终点 CSS 选择器"
    },
    "toText": {
      "type": "string",
      "maxLength": 120,
      "description": "终点可见文案"
    },
    "dx": {
      "type": "number",
      "description": "相对起点的横向位移（滑块向右为正）"
    },
    "dy": {
      "type": "number",
      "description": "相对起点的纵向位移"
    },
    "steps": {
      "type": "number",
      "description": "轨迹分几步（默认 24，越大越平滑）"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "additionalProperties": false
}
```

## `browser_fill`

- kind: `write`
- since: `1.0.0`
- capability: `interaction`

在输入框/文本域填写文字（整体替换，兼容 React/Vue 受控输入）。submit=true 时填写后按回车提交。密码框会被快照掩码显示，但填写不受影响。

```json
{
  "type": "object",
  "properties": {
    "ref": {
      "type": "string",
      "maxLength": 16,
      "description": "目标输入框的 ref"
    },
    "text": {
      "type": "string",
      "maxLength": 10000,
      "description": "要填入的文字（空字符串=清空）"
    },
    "submit": {
      "type": "boolean",
      "description": "填写后按 Enter 提交（默认 false）"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "required": [
    "ref",
    "text"
  ],
  "additionalProperties": false
}
```

## `browser_press`

- kind: `write`
- since: `1.0.0`
- capability: `interaction`

按键。给 ref 时在指定元素上按（如输入框内 Enter），不给 ref 时对当前页面按（如 Tab / Escape / Control+a）。

```json
{
  "type": "object",
  "properties": {
    "key": {
      "type": "string",
      "maxLength": 40,
      "description": "键名：Enter / Tab / Escape / ArrowDown / Control+a 等（Playwright 键名）"
    },
    "ref": {
      "type": "string",
      "maxLength": 16,
      "description": "目标元素 ref（缺省=页面级按键）"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "required": [
    "key"
  ],
  "additionalProperties": false
}
```

## `browser_select`

- kind: `write`
- since: `1.0.0`
- capability: `interaction`

选择下拉框（select）的选项。value 先按 <option value> 匹配，失败自动按选项文本匹配。

```json
{
  "type": "object",
  "properties": {
    "ref": {
      "type": "string",
      "maxLength": 16,
      "description": "目标下拉框的 ref"
    },
    "value": {
      "type": "string",
      "maxLength": 300,
      "description": "选项的 value 或可见文本"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "required": [
    "ref",
    "value"
  ],
  "additionalProperties": false
}
```

## `browser_upload`

- kind: `write`
- since: `1.3.0`
- capability: `interaction`

给文件上传控件设置文件：files=宿主机本机绝对路径；documents=内存字节（base64，不落盘）；attachments=聊天附件 id（sha256:...）。ref/selector 定位控件；mode=chooser 时先点触发按钮再等 filechooser（上传按钮没有真实 <input> 时用）。显式空数组清空已选。成功后返回新快照。

```json
{
  "type": "object",
  "properties": {
    "ref": {
      "type": "string",
      "maxLength": 16,
      "description": "上传控件的 ref（首选）"
    },
    "selector": {
      "type": "string",
      "maxLength": 300,
      "description": "CSS 选择器兜底，如 input[type=file]"
    },
    "files": {
      "type": "array",
      "items": {
        "type": "string",
        "maxLength": 1000
      },
      "maxItems": 20,
      "description": "本机绝对路径数组；空数组=清空已选"
    },
    "documents": {
      "type": "array",
      "maxItems": 20,
      "description": "内存字节，适合套件刚生成的内容：data 为 base64（可带 data: 前缀），不写盘",
      "items": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "maxLength": 200,
            "description": "上传后的文件名（含后缀，决定 MIME 猜测）"
          },
          "mimeType": {
            "type": "string",
            "maxLength": 120,
            "description": "可选，缺省按文件名后缀推断"
          },
          "data": {
            "type": "string",
            "maxLength": 20000000,
            "description": "base64 内容"
          }
        },
        "required": [
          "name",
          "data"
        ],
        "additionalProperties": false
      }
    },
    "attachments": {
      "type": "array",
      "maxItems": 20,
      "description": "聊天附件（DSH 附件对象仓）：字符串 id 或 {id,name?,mimeType?}",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string",
            "maxLength": 80,
            "description": "sha256:<64位hex>"
          },
          "name": {
            "type": "string",
            "maxLength": 200,
            "description": "可选，上传后显示的文件名"
          },
          "mimeType": {
            "type": "string",
            "maxLength": 120,
            "description": "可选，缺省按文件名推断"
          }
        },
        "required": [
          "id"
        ],
        "additionalProperties": false
      }
    },
    "mode": {
      "type": "string",
      "enum": [
        "input",
        "chooser"
      ],
      "description": "input=直接设置 <input type=file>（默认）；chooser=点按钮后接管文件选择框"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "additionalProperties": false
}
```

## `browser_scroll`

- kind: `write`
- since: `1.0.0`
- capability: `interaction`

滚动当前页面（默认向下 600px）。懒加载页面翻内容用它。

```json
{
  "type": "object",
  "properties": {
    "direction": {
      "type": "string",
      "enum": [
        "up",
        "down"
      ],
      "description": "方向（默认 down）"
    },
    "amount": {
      "type": "number",
      "description": "像素数（默认 600）"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "additionalProperties": false
}
```

## `browser_act`

- kind: `write`
- since: `1.1.0`
- capability: `interaction`

把同一页面上多个不跳转的动作打包成一次调用（最多 10 步），只返回一份最终快照——替代「一步一次往返」，每条消息省下多次模型往返。典型：填账号 + 填密码 + 勾选协议 + 选城市 + 拖滑块。注意：会跳转或整页重排的动作（提交、下单、翻页）放最后一步或单独调用；中途不重拍快照，ref 沿用打包前的快照。失败会停在该步并给出原因，仍返回最新快照。

```json
{
  "type": "object",
  "properties": {
    "steps": {
      "type": "array",
      "maxItems": 10,
      "description": "按顺序执行的动作列表",
      "items": {
        "type": "object",
        "properties": {
          "op": {
            "type": "string",
            "enum": [
              "click",
              "fill",
              "press",
              "select",
              "drag",
              "scroll",
              "wait"
            ],
            "description": "动作类型"
          },
          "ref": {
            "type": "string",
            "maxLength": 16,
            "description": "目标 ref（click/fill/press/select/drag 的起点）"
          },
          "selector": {
            "type": "string",
            "maxLength": 300,
            "description": "click/fill/press 的 CSS 兜底；wait 时是等待的选择器"
          },
          "text": {
            "type": "string",
            "maxLength": 10000,
            "description": "fill 的文字；click 时是目标文案"
          },
          "submit": {
            "type": "boolean",
            "description": "fill 之后回车提交"
          },
          "key": {
            "type": "string",
            "maxLength": 40,
            "description": "press 的键名，如 Enter / Tab"
          },
          "value": {
            "type": "string",
            "maxLength": 300,
            "description": "select 的选项 value 或文本"
          },
          "toRef": {
            "type": "string",
            "maxLength": 16,
            "description": "drag 的终点 ref"
          },
          "toSelector": {
            "type": "string",
            "maxLength": 300,
            "description": "drag 的终点选择器"
          },
          "dx": {
            "type": "number",
            "description": "drag 的相对横向位移（滑块向右为正）"
          },
          "dy": {
            "type": "number",
            "description": "drag 的相对纵向位移"
          },
          "direction": {
            "type": "string",
            "enum": [
              "up",
              "down"
            ],
            "description": "scroll 方向"
          },
          "amount": {
            "type": "number",
            "description": "scroll 像素数（默认 600）"
          },
          "ms": {
            "type": "number",
            "description": "wait 毫秒数"
          }
        },
        "required": [
          "op"
        ],
        "additionalProperties": false
      }
    },
    "stopOnError": {
      "type": "boolean",
      "description": "某步失败后是否停止（默认 true）"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "required": [
    "steps"
  ],
  "additionalProperties": false
}
```

## `browser_tabs`

- kind: `control`
- since: `1.0.0`
- capability: `tabs`

标签页四合一：action=list 列出（含稳定 id 与当前地址）；new 打开新标签页（可带 url）；select 切换活动标签页；close 关闭。后续动作默认作用于活动标签页，也可用 tab 参数显式指定。

```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": [
        "list",
        "new",
        "select",
        "close"
      ],
      "description": "动作（默认 list）"
    },
    "url": {
      "type": "string",
      "maxLength": 2048,
      "description": "new 动作要打开的网址"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "select/close 的目标标签页 id"
    }
  },
  "additionalProperties": false
}
```

## `browser_screenshot`

- kind: `read`
- since: `1.0.0`
- capability: `screenshot`

当前页面截图，图片直接返回给你看（PNG，同时落盘并给出路径）；不要再调 read_image 去读它。默认视口截图；fullPage=true 截整页。工作台地址可实时观察页面。

```json
{
  "type": "object",
  "properties": {
    "fullPage": {
      "type": "boolean",
      "description": "是否截取整页（默认 false）"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "additionalProperties": false
}
```

## `browser_status`

- kind: `read`
- since: `1.0.0`
- capability: `session`

引擎状态：是否运行、有头/无头、标签页清单（id+地址）、累计动作数、最近动作日志。不确定浏览器是否还活着时先看它。

```json
{
  "type": "object",
  "properties": {},
  "additionalProperties": false
}
```

## `browser_wait`

- kind: `control`
- since: `1.0.0`
- capability: `session`

等待指定条件后返回**等待后的新快照**（不用再单独 browser_snapshot）。selector=等元素出现（首选，如 .result），ms=固定毫秒（上限 30000），都不给=等页面 load 完成。

```json
{
  "type": "object",
  "properties": {
    "ms": {
      "type": "number",
      "description": "等待毫秒数（上限 30000）"
    },
    "selector": {
      "type": "string",
      "maxLength": 300,
      "description": "等待出现的 CSS 选择器"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "additionalProperties": false
}
```

## `browser_history`

- kind: `control`
- since: `1.0.0`
- capability: `session`

浏览历史：back 后退 / forward 前进 / reload 重载。返回操作后的新快照。

```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": [
        "back",
        "forward",
        "reload"
      ],
      "description": "动作（默认 back）"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "additionalProperties": false
}
```

## `browser_close`

- kind: `control`
- since: `1.0.0`
- capability: `session`

关闭浏览器（所有标签页）并清空标签页记录——这是一次显式重置：登录态保留在 profile，但下次 navigate 是干净浏览器（不恢复旧标签）。空闲回收/服务重启则会自动恢复上次标签页。任务结束或页面卡死时用它重置。

```json
{
  "type": "object",
  "properties": {},
  "additionalProperties": false
}
```

## `browser_evaluate`

- kind: `write`
- since: `1.0.0`
- capability: `evaluate`

在页面里执行 JS 表达式并返回结果。默认关闭（安全默认）；关闭时返回 NOT_IMPLEMENTED 与开启方法。优先用快照+ref 完成任务，本工具留给快照覆盖不了的场景。

```json
{
  "type": "object",
  "properties": {
    "script": {
      "type": "string",
      "maxLength": 20000,
      "description": "JS 表达式（如 document.title）"
    },
    "tab": {
      "type": "string",
      "maxLength": 16,
      "description": "目标标签页 id（缺省=当前活动标签页）"
    }
  },
  "required": [
    "script"
  ],
  "additionalProperties": false
}
```
