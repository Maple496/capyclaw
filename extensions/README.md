# DSH Extensions

官方扩展插件的所在目录。产品级项目（PPT / Canvas / Browser）不在本目录，见 [`projects/`](../projects/README.md)。

## 目录结构

### official/

官方插件（均为 npm 发布产品）：

- **capyclaw-launchpad** - 管理界面和控制入口
- **capyclaw-launch-engine** - 按需激活引擎（组合根；配套 suite 见 `suites/`）
- **capyclaw-plugin-sync** - 插件开关转发
- **capyclaw-llm-tempkey** - LLM 临时密钥管理
- **capyclaw-port-sidebar** - 端口侧边栏
- **capyclaw-scrapling** - 网页抓取
- **capyclaw-windows-control** - Windows 桌面控制（托管 windows-mcp，21 个桌面工具）
- **capyclaw-ddr0-client** - DDR0 客户端
- **capyclaw-publisher** - dsh 内 npm 发布器

### suites/

suite 组合包（`dsh-suite.json` + 生成物 `cordis.patch.yml`）。均为 `private`，不发 npm，
只作为 domain 的 component 被按路径引用：

- **capyclaw-launch-engine-suite** - launch-engine + plugin-sync 的组合入口

## 开发规范

- 每个插件目录：`lib/`（入口）、`cordis.patch.yml`（bundle patch）、`README.md`
- suite 组合放 `suites/<name>/`，含 `dsh-suite.json`；声明 `dsh.bundle.patch` + `publishConfig.access` 才进发布集
- 新插件用 `npm run create-plugin -- --name my-plugin` 脚手架生成，再过 `npm run validate-plugin`
- 产品级工作台（带编辑器、源码 + 构建工场）放 `projects/<id>/`，不要放这里
