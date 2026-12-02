# 我的作品（@capyclaw/my-works）

DSH 侧边栏里的作品库。做完的网页、PPT、图文卡片、图片都可以登记进来：
搜索、按专栏归集、点开预览，一键「做同款」开一个新对话，按同样的主题和版式做下一份。

这是一个 **B 类独立插件**：单个 zip，解压即装，不依赖独立端口或外部服务。
Host 半边只用 DSH 宿主的 `webServer`（`/my-works` 前缀）和 `tools` 注册表；
浏览器半边用 `slots` 往侧栏和主区域各挂一个入口。

## 界面

- 侧栏「我的作品」入口，主区域是作品库页面
- 页头：方括号小标签 + 标题 + 一句说明
- 工具栏：搜索框（标题 / 专栏 / 主题 / skill / 备注）+「全部 (n)」筛选
- 空态：虚线框 + 登记引导
- 作品卡片：网页用实时缩放的 iframe 预览，图片叠成一摞；卡片上可直接「做同款」或移出作品库
- 有专栏的作品自动归到「专栏」分组里，其他作品归到「其他作品」

## 装

```bash
dsh plugin --profile <profile> add /绝对路径/B/official/capyclaw-my-works
```

或者把 `B/dist/capyclaw-my-works-<version>.zip` 拖进 DSH 的插件页安装。

## 登记作品

在对话里说「把 `<文件路径>` 登记进我的作品」，模型会调用 `my_works_add`。
也可以直接调工具：

| 工具 | 作用 |
|---|---|
| `my_works_add` | 登记一份作品（文件或任务目录）。同一路径重复登记只更新 |
| `my_works_list` | 列出作品库里的作品 |
| `my_works_remove` | 移出作品库（只删登记，不删文件） |

支持三种路径：

- 单个 HTML（网页 / PPT）：入口就是它自己，卡片里实时预览
- 任务目录（图文卡片）：优先收 `output/*.png`，小红书首图当封面
- 单个图片 / PDF：直接收下

作品库只记「根目录 + 入口 + 文件清单 + 元信息」，**不复制作品文件**。文件被删或挪走时，
卡片会标出「文件已不在原位置」，但登记记录不会丢。

## 数据位置

```
$DSH_HOME/my-works/library.json      # 没有 DSH_HOME 时是 ~/.dsh/my-works/library.json
```

## 路由

| 路由 | 说明 |
|---|---|
| `/my-works/` | 作品库页面 |
| `/my-works/api/catalog` | 作品清单 + 专栏 |
| `/my-works/api/remove` | POST `{ id }`，移出作品库 |
| `/my-works/works/<id>/<file>` | 作品文件（只放行登记过的目录，拒绝 `..` 与目录外符号链接） |

## 结构

```text
capyclaw-my-works/
├── package.json          # main / dsh.bundle.patch / dsh.client / meta
├── cordis.patch.yml      # 注册 my-works 这一行
├── lib/
│   ├── index.js          # Host：/my-works 静态服务 + API + 工具注册
│   ├── library.js        # 作品库存储与去重
│   ├── tools.js          # my_works_add / list / remove
│   └── client.js         # 浏览器：侧栏入口 + 主区域 iframe
├── gallery/              # 页面（index.html / style.css / app.js）
├── icon.svg
└── README.md
```

## 开发

```bash
# 结构校验
npm run validate-plugin -- B/official/capyclaw-my-works

# 打包（产物落 B/dist/）
node C/tools/capyclaw-plugin-generator/bin/pack-plugin.mjs B/official/capyclaw-my-works
```

## 设计取舍

- **不做截图缩略图**：网页作品直接用实时 iframe 预览（4 倍视口缩到 1/4），
  省掉 puppeteer / playwright 依赖，页面也不需要构建步骤。
- **明暗与语言跟随 DSH**：`theme` / `locale` 服务在时由客户端半边 `postMessage` 推给页面，
  页面同时也支持 `?lang=en&scheme=light` 单独打开。
- **「做同款」不直接发送**：只把草稿填进新对话的输入框，用户补完内容再发。
