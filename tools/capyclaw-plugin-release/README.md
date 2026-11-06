# @capyclaw/plugin-release

DSH 插件发布工具（生产中心侧）。把 `extensions/` 里的插件变成可分发的 zip，
并把一批 zip 组织成一个**源**（`index.json` + `plugins/*.zip`），源可整体打成
单一 zip 传播。

消费方只需要源地址，不需要知道生产中心存在。

## 命令

```bash
node tools/capyclaw-plugin-release/bin/cli.mjs release <插件名|目录>   # 发布单个
node tools/capyclaw-plugin-release/bin/cli.mjs release --all           # 发布全部
node tools/capyclaw-plugin-release/bin/cli.mjs index                   # 重建 index.json
node tools/capyclaw-plugin-release/bin/cli.mjs bundle                  # 源 → 单一 zip
node tools/capyclaw-plugin-release/bin/cli.mjs verify [源目录|URL]      # 按 plugin-source/1 校验
node tools/capyclaw-plugin-release/bin/cli.mjs list                    # 列出源内容
```

选项：`--out <dir>`（默认 `<repo>/dist`）、`--root <dir>`、`--channel <name>`、`--json`。

## 产物

```
dist/index.json                    源索引（消费方唯一入口）
dist/plugins/<name>-<ver>.zip      单插件包（根 = 包根，内置 workspace 依赖；保留历史版本）
dist/source/dsh-plugin-source-*.zip 整源包 = 可传播的单一文件（只含 index.json + plugins/；默认保留最新 3 份）
```

`dist/` 是唯一分发产物根；`dist/suites/`、`dist/runtime/`、`dist/verification/`
由构建/测试侧写入，不属于源内容，整源包不会带上它们。旧产物用
`npm run clean` 回收（`clean:apply` 执行）。

## 打包实现只有一份

`releasePlugin` 的 staging / 自检 / 命名 / 写 ZIP 全部复用
`@capyclaw/plugin-kit/packaging/pack` 的 `packPlugin`；`tools/capyclaw-plugin-generator/bin/pack-plugin.mjs`
也只是本 CLI 的薄封装（同样过发布闸、默认写 `<repo>/dist`）。新增打包能力改 `packPlugin` 一处即可。

## 发布闸

1. 复用 `tools/capyclaw-plugin-validator` 的规范验证；
2. 追加分发必需项：`engines.dsh` 必填、`dsh.bundle.patch` 文件必须存在、
   依赖不许 `link:`/`file:`。

契约与分发位置见 [docs/reference/plugin-source-standard.md](../../docs/reference/plugin-source-standard.md)
与 [docs/PLUGIN_DISTRIBUTION.md](../../docs/PLUGIN_DISTRIBUTION.md)。

## 测试

打包/保留策略/清理选择器的回归在 `scripts/test/pipeline.test.mjs`（`npm run test:scripts`）。
