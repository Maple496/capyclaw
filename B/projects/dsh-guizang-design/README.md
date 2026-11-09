# B/projects/dsh-guizang-design — 歸藏设计源码工程

第三方独立插件 **`dsh-guizang-design@0.1.4`** 的源码工程。
源码来自 desktop profile 里已安装的 npm 发布物（与 `B/official` 里此前的成品逐字节一致），
按 B 区「源码进 projects、成品进 official」的约定重新落位。

```text
B/projects/dsh-guizang-design/
├── src/                      插件源码（npm 发布物的原样拷贝）
│   ├── lib/                  Host 半（index/client/library/recipes/skills/tools/voice/thumbs/history）
│   ├── skills/               四个 skill 的正式产物（91 个文件）
│   ├── own-skills/           用户自建 skill 落位目录
│   ├── gallery/              展示库页面
│   ├── examples/             官方示例（70 个文件）
│   ├── locale/               插件管理/详情页文案
│   ├── scripts/              安装期脚本
│   ├── cordis.patch.yml
│   ├── icon.png
│   ├── README.md / README.en.md
│   └── LICENSE               AGPL-3.0-only
├── build/build.mjs           还原成品 + 打薄包 / --check 防漂移
├── package.json              工程脚本（private）
└── README.md
```

## 命令

```bash
cd B/projects/dsh-guizang-design

npm run build     # src → B/official/dsh-guizang-design + B/dist/dsh-guizang-design-0.1.4.zip
npm run check     # 成品是否与源码一致 + 校验 zip 内版本
```

构建不做的事：

- 不跑 `capyclaw-plugin-validator` / 发布闸：这是第三方插件，不依赖
  `@capyclaw/foundation`，清单也没有 `publishConfig` / `meta` / `dsh.category`；
- 不做依赖自包含：运行时闭包 92 个包 / 68 MiB，自包含 zip 约 83 MiB；
  `B/dist` 里放的是**薄包**，依赖按 `package.json` 在安装端解析。

## 与 B/official 的关系

`B/official/dsh-guizang-design/` 是 `npm run build` 的产物（纯生成，勿手改），
`B/dist/dsh-guizang-design-0.1.4.zip` 是同一个目录打出的薄包。
`npm run check` 会逐文件比对，防止两边漂移。

## 来源与边界

- 上游：<https://github.com/op7418/dsh-guizang-design>，作者 op7418；
- 这里的是 **npm 发布物**，不是上游开发树：`package.json` 的 `scripts` 引用了
  `tools/` 与 `test/`，这两个目录不在 npm 包内；
- 许可证 `AGPL-3.0-only`，再分发/修改须遵守 `src/LICENSE`；
- 不提交进 CapyClaw 的发布集与 `index.json` 之外的自研清单，细节见
  [B/THIRD-PARTY.md](../../THIRD-PARTY.md)。
