# scripts/ — 仓库运维入口

只放**编排与闸**，不放业务代码。三个顶层入口：

| 文件 | 作用 | npm 入口 |
|---|---|---|
| `bootstrap.mjs` | 干净环境重建（安装 → 构建 → 冒烟） | `npm run bootstrap` |
| `build-all.mjs` | 并行构建三个 bridge（调 `A/build`） | `npm run build` |
| `e2e-all.mjs` | 六层 e2e 入口（L1–L6） | `npm run test:e2e` / `npm run verify:delivery` |

## 子目录

```
checks/        静态与交付闸：check-*（导出/patch/基石层/输出位置/自包含/与 publisher 等价）、
               validate-all-plugins（全部插件结构校验）
release/       发布编排：release（全链）、clean（dist 回收）、bump（版本）、
               gen-registry / gen-npm-table（清单生成）
verify/        verify-delivery（交付证据全链）、verify-standalone（每个 zip 解压可运行）
maintenance/   一次性维护脚本（fix-repo-fields 等）
e2e/           L1–L6 各层实现 + harness
sandbox/       隔离环境验证（真实 dsh 激活、安装契约）
test/          scripts 自身的单元测试
lib/           共享库（publish-set、visibility 等）
bench/         性能基准
```

## 约定

- 新增闸放 `checks/`，新增发布步骤放 `release/`，别放顶层；
- 顶层只允许「用户会直接敲」的入口脚本；
- 所有脚本从自身位置推算仓库根时要按目录深度写 `'..'`（`checks/`、`release/`、`verify/`、
  `maintenance/` 都是两层，用 `'..', '..'`）；
- 脚本里引用其他脚本用相对导入，不写死仓库绝对路径。
