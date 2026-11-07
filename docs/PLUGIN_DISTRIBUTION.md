# 插件分发机制

本仓库产出的分发物有三种：**npm 包**（主渠道，由 dsh 内 `@capyclaw/publisher` 插件发布）、
**zip 产物**（`dist/plugins/`）、**registry 清单**（`capyclaw-registry.json`）。
安装发生在用户的 dsh 环境（`~/.dsh/profiles/<name>/package.json`），本仓库不负责安装动作本身。

> 历史上的 `tools/install-plugins.mjs`（本地 link/批量安装）与 `dshd` 启动器
> 已随运行编排代码移出仓库（见 `../dsh-archive/`）。

## 分发物

| 产物 | 生成命令 | 用途 |
|---|---|---|
| npm 包 | dsh 内 `publisher_execute`（见 [PUBLISHING.md](PUBLISHING.md)） | 用户 `dsh plugin add @capyclaw/xxx` 安装 |
| zip 产物 | `npm run release-all` → `dist/plugins/<name>-<version>.zip` | 离线分发 / 私有镜像 |
| 索引 | `npm run release-index` → `dist/index.json` | zip 目录索引（schema 1） |
| 整源包 | `npm run release-source` → `dist/source/dsh-plugin-source-*.zip` | 按 plugin-source/1 标准的整源交付 |

`npm run release` 会一次跑完 zip → 索引 → 整源包 → 源标准校验，三条产物始终同一代。

## 输出位置约定（唯一根：`dist/`）

所有对外分发/生成产物只落仓根 `dist/`；仓内其它位置不应出现 zip/tgz 或本地 `dist/`。
`npm run check:outputs`（已并入 `npm run check` / `npm run release`）会拦截散落产物，
并额外校验**新鲜度**：`index.json` 与最新整源包不得早于最新插件 zip。

```
dist/
├── plugins/<name>-<version>.zip   # 单插件包（保留历史版本，可用 clean 收敛）
├── index.json                     # 源索引
├── source/dsh-plugin-source-*.zip # 整源包（只含 index.json + plugins/；默认保留最新 3 份）
├── suites/<bridge>/package/       # C 段拼装包：成员 + 依赖已入包，可直接安装/打包（自包含）
├── suites/<bridge>/               # 同目录下的 cordis.patch.yml + suite-compose.json（组合预览）
├── runtime/<bridge>/              # 测试/bench 运行时状态（可随时删除）
└── verification/<run-id>/         # 交付验证证据与日志（默认保留最新 10 次）
```

> `dist/suites/<bridge>/package/` 是 **C 段产物**：suite 的成员包与依赖都在包内
> `node_modules/`，`dsh-suite.json` 的 path 已改写为 `./node_modules/<包名>`。
> `npm run release-all` 对 suite 一律从这里打包，因此 `dist/plugins/<suite>.zip`
> 解压后 `dsh-suite validate` / `install` 直接可用（zip 内自带全部成员）。

本地回收（默认 dry-run，`--yes` 才删）：`npm run clean` 打印计划，
`npm run clean:apply` 执行；细节见 [plugin-packaging.md](guides/plugin-packaging.md#5-本地产物回收)。

> 各项目的 `artifacts/plugin/` 不在 `dist/` 下：它是构建产物 / npm 包源（提交进仓），
> suite 清单用相对路径直接引用；分发时才由 `release-all` 打包进 `dist/plugins/`。

## Registry（capyclaw-registry.json）

- 由 `npm run gen-registry` 从实际可发布集合生成（数据源是 plugin-release 的
  `discoverPlugins()`，即过得了发布闸的包），**不要手改**。
- `npm run check-registry` 校验 registry 与当前仓库状态一致。
- 字段：`name` / `version` / `path` 与 `directory`（仓内相对路径）/
  `category` / `platform` / `dsh` 引擎范围 / `bundle` / `client` / `suite` 标记。

```json
{
  "version": 1,
  "plugins": [
    {
      "name": "@capyclaw/launchpad",
      "version": "1.1.0",
      "path": "./extensions/official/capyclaw-launchpad",
      "directory": "extensions/official/capyclaw-launchpad",
      "category": "tool",
      "platform": "both"
    }
  ]
}
```

## 用户侧安装（dsh 原生方式）

```bash
# 安装单个插件到 profile
dsh plugin --profile web add @capyclaw/launchpad

# 或直接编辑 ~/.dsh/profiles/web/package.json 的 dependencies，
# 然后在 profile 目录执行包管理器安装
```

suite 组合包（如 `@capyclaw/ppt-suite`）会把成员插件一起声明进依赖，
安装 suite 即安装全套。
