# 稿件语法（.ms.md）· 一页说明

真源是这份文字稿；deck 是编译产物，可随时丢弃重建。几何、字号、层级、主题一律由编译器决定，
稿子里**没有坐标**——所以"改错位置"这类问题在语法层面就不可能发生。

## 文件骨架

```
---
title: 整份 deck 的标题
preset: clean            # clean | business | warm | tech
---

## 页面标题 {#p1 layout=cover}
```

- `## ` 开始一页；`{#id}` 是**稳定块 id**（可选，缺省 `p1/p2/…`），寻址靠它，不靠页号。
- `layout` 七选一：`cover` `section` `bullets` `two` `stat` `quote` `end`（缺省 `bullets`）。
- 省略 `layout` 时编译器会推断，并**上报**「我推断了」，不静默。

## 十种版式各自吃什么

| layout | 内容写法 |
|---|---|
| `cover` | 标题 + 字段 `kicker:` `subtitle:` `foot:`；可选 `![说明](地址)` 配图 |
| `section` | 标题 + 字段 `index:`（章节序号）`subtitle:` |
| `bullets` | `- 要点`；缩进 `  - 注释` 作为该条目的第二行说明；可选配图 |
| `two` | 两个 `### 栏标题`，各自跟 `- 要点`（最多各 4 条） |
| `stat` | 表格 `\| 数值 \| 说明 \|`，最多 3 行；可选字段 `note:` |
| `table` | 表格 `\| 列一 \| 列二 \|`，首行当表头；列宽自适应，最多 8 行 |
| `chart` | ```` ```chart ```` 围栏，里面写 `type:` `labels:` `series:` |
| `formula` | `$$ TeX $$`（可多行）；可选字段 `caption:` |
| `quote` | `> 引文`；`— 出处` 作作者行 |
| `end` | 标题 + 字段 `subtitle:` |

通用字段：`kicker` `subtitle` `foot` `note` `index` `author` `title`。不认识的字段、不匹配版式的
内容会被**上报**（`field-ignored` / `stray-text`），不会凭空消失。

### 图表与公式

````
## 增长来自复购 {#p6 layout=chart}
title: 复购率是唯一还健康的指标
```chart
type: line
labels: 2021, 2022, 2023, 2024
series: 12, 19, 27, 34 ; 8, 9, 10, 11
legends: 复购率, 行业均值
smooth: true
```
````

- `type`：`bar` `column` `line` `area` `pie` `ring` `radar` `scatter`（缺省 `bar`）。
- `series` 用 `;` 分多组（也可用 `|`），`legends` 与之一一对应。
- 可选 `smooth: true`、`stack: true`、`horizontal: true`。
- 围栏里写错某个键只会丢那一项并报 `chart-key`，不会整页报废。

````
## 几何平均 {#p7 layout=formula}
$$ g = \sqrt[n]{a_1 a_2 \cdots a_n} $$
caption: 几何平均：乘积开 n 次方
````

- 公式用 TeX，编译期渲染成矢量路径（不依赖浏览器）。
- 表格 / 图表 / 公式都不需要写坐标和尺寸，位置由版式决定。

## 视觉也写在稿子里

```
---
title: 深圳城市观察
preset: clean
background: #14306b      # 整份底色（可选，深底会自动配白字）
accent: #f5b301          # 整份强调色（可选）
---

## 封面 {#p1 layout=cover}
![芯片](attachment:sha256-abc)      # 配图：只有 cover / bullets 有图位
notes: 这里讲慢一点                   # 演讲者备注
```

- 页级 `background:` / `accent:` 只改那一页；字色按底色亮度自动翻转，不用手写颜色。
- 图片写 `![说明](地址)`，地址可以是 `attachment:sha256…`、本地文件路径或 https 链接。**写稿时自动读取字节、按 sha256 存进媒体仓**，稿子里只留 `@media/<sha256>`（几十字节），deck 里是 `<base>/media/<sha256>`，导出 PPTX 时才内联成 base64。读不到或不是图片时，这一块会去掉图片并报 `image-failed`。
- **不要把 base64 写进稿子**：一张 60KB 的图 ≈ 2 万 token，改一次还要整串重抄。引用是硬约束，`@media/<sha>` 与 `/media/<sha>` 之外的图片地址会被审计报 `image-src`，内联 base64 会被报 `image-inlined`。
- 画布上手拖、`ppt_recolor`、元素级工具改的东西**不在稿子里**，下次改稿会按稿重排
  （返回里报 `deck-rebased` 警告）。想长期保留就写进这份稿。

## 容量（超了会报，不会悄悄截断）

| 位置 | 上限（字符/条数） |
|---|---|
| 页标题 | bullets 28 · two 30 · stat 26 · section/cover 30 · end 20 |
| bullets 条目 / 注释 | 36 / 60，最多 6 条 |
| two 栏内条目 | 30，每栏最多 4 条 |
| stat 数值 / 说明 | 10 / 20，最多 3 组 |
| quote 引文 / 作者 | 120 / 30 |
| 总页数 | 30 |

超出时编译照常出 deck，但返回 `truncated` 报告，写明原文字数与截断后的样子。
**"我猜的"和"我截断了"都必须说出来**——这是这套东西与"元素级 API + 事后审计"最本质的差别。

## 命令

```
node src/manuscript/cli.mjs check demo/deck.ms.md --audit   # 编译 + 问题清单 + 走同一套审计
node src/manuscript/cli.mjs html  demo/deck.ms.md out.html  # 自包含 HTML（可打印/传阅）
node src/manuscript/cli.mjs serve demo/deck.ms.md --port 39400
node src/manuscript/cli.mjs bench demo/deck.ms.md --n 300   # 延迟与单块成本
```

## 有意做不到的事

- 任意坐标摆放、渐变、动画、逐元素样式覆盖：**语法层面不存在**。需要它们时走 deck JSON 的自由层，
  而不是把视觉微调塞进稿件——一旦允许，稿件三个月后就变成生成物，真源地位自灭。
- 导入的外部 pptx：源文件是自由几何，没有版式身份，只能作为自由页存在，不能反推成稿件块。
