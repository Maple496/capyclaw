# capyclaw-works-suite

把**离线 ddr0**（`@capyclaw/offline-ddr0`）按 DSH 组合标准件打包，与 `ppt-suite` /
`canvas-suite` 同等地位。**零 agent 工具、零技能**——纯宿主 + 浏览器 UI 套件，
不向 agent 暴露任何接口。

## 结构

| 文件 | 作用 |
| --- | --- |
| `package.json` | 套件 bundle 身份（`dsh.bundle.patch` + `dsh.suite`），`private:true` |
| `dsh-suite.json` | 组合清单：packages（依赖 + 能力）/ rows / checks |
| `cordis.patch.yml` | 由 rows 生成（`dsh-suite compose`），只插入 `offline-ddr0` 一行 |
| `lib/index.mjs` | 套件壳（空 `apply`），功能行是 offline-ddr0 |

## 公共基建复用

服务提供者行（`ctx.provide`）由 `@capyclaw/core` 统一声明，standalone
`@capyclaw/work-store` 提供 `ctx.workStore`。本套件遵循同一约定：

- `packages` 里只**登记** foundation / service-host / asset-service / work-store
  的依赖与 `provides.capabilities`（provider 不带 `path`、不进 rows），不重复声明
  提供者行——避免卸载撞 bundle-in-use 守卫，也避免 row id 重复。
- 功能行只有 `offline-ddr0`（与单装时同 id，迁移零改路由）。
- **媒体仓**优先接共享 `ctx.assets`：有共享 store 直接用，否则用共享
  `createFileStore` 工厂（内容寻址 sha256），都没有才退回插件私有仓——离线优先。
- **呈现面**走 `@capyclaw/suite-kit` 的 `attachSurface`：`GET /embed.js` +
  `GET /api/surface` 嵌入握手，与 capyclaw/conductor 工作台一致。

> 需同一 profile 启用 `@capyclaw/core` 与 `@capyclaw/work-store`。

## 校验 / 安装

```bash
dsh-suite validate .
dsh-suite compose . --out .
dsh-suite doctor --profile desktop
```

安装到 desktop 时**必须与 capyclaw-suite、conductor-suite 一起 install**
（`installSuites` 会先剥离旧的 kit-managed 套件再写入新集合），并移除 standalone
`@capyclaw/offline-ddr0` bundle，避免与套件功能行重复 row id：

```js
installSuites({
  suiteInputs: [worksSuite, capyclawSuite, conductorSuite],
  profile: 'desktop',
  removeDependencies: ['@capyclaw/offline-ddr0'],
})
```
