# 来源

桌面便携链从插件仓按提交复制。本文件只记录这次拆仓的来源，不是打包入口。

| 项 | 值 |
|---|---|
| 来源仓库 | `D:\dev\cli\dsh-webops-plugin` |
| 来源提交 | `2a50a6e74b9b01f1df3ca826a627053bdd422568` |
| 复制日期 | 2026-12-15 |
| 本机 DSH 源码 | `D:\dev\cli\deepseek-harness` |
| 复制文件 | 208 |
| 与来源提交 SHA256 不一致 | 0（下表三份工作区例外不计入） |
| `scripts/` 字节数 | 642754 |
| `vendor/plugins/` 字节数 | 80521227 |

相对路径 `../deepseek-harness` 从本仓解析到同一份 DSH 源码。本仓源码在 https://github.com/sdegongzuo/dsh-portable ，不推 tag。

## 工作区例外

这三份没有用提交里的字节。插件仓工作区里它们已是 DSH `0.3.0-rc.2`，提交 `2a50a6e` 仍是 `0.3.0-rc.1`。便携链要带走当前补丁、workflow pin 和运行时锁，所以单独列入，哈希对的是复制当时的工作区文件。

| 路径 | 提交 SHA256 | 工作区 SHA256 | 字节 |
|---|---|---|---|
| `.github/workflows/release-desktop.yml` | `61e995628930cf13cc1be2607ac97f9727612d8138e717eb01a051b0d5ad70fc` | `21dda9d74fa93e7384dad9472a3b032e1b256d8ba0c21d6d54b830acc71f6ec4` | 47105 |
| `docs/harness-desktop-build.patch` | `a8c2f84ecbaaa17ac9dae48f38f27c5069683a77d8b95bad656de83039cd90cf` | `39efa1fd6e5134c22ebfc28d11834b54d074a967a3ffa3b60dcfcad2ab472bd2` | 134406 |
| `runtime-lock/pnpm-lock.yaml` | `42bd738b86b2d25d53b6c8317c76744d038389f2889460f123a03cb594b8eeb0` | `b8f40e0895c36ecb86f30238eb87da94bde78d987b7d3a693b026e4149dda5ef` | 1236052 |

`runtime-lock/pnpm-lock.yaml` 不在原清单里。`scripts/harness-build.mjs` 只读本仓这份锁；提交里的锁对不上这份 rc.2 补丁，所以随补丁一起带走。

## 闭包里多出来的文件

原清单没有点名，但被已搬走的脚本或 `release-desktop.yml` 直接调用。不抄走的话桌面仓跑不起来。

- `scripts/sidebar-host-compatibility.mjs`、`coding-oauth-patch-compat.mjs`、`sidebar-surface-migration.mjs`、`workbuddy-context-300k.mjs`、`vendored-runtime-lock.mjs`（`materialize-vendored-plugins.mjs`）
- `scripts/instance-workspace-acl.mjs`（多实例与 `verify-ptc.mjs`）
- `scripts/loopback.mjs`（CDP / 截图 / 自检）
- `scripts/check-office-payload-path.mjs`、`diag-libreoffice.mjs`、`probe-host-launch.mjs`（`release-desktop.yml`）
- `scripts/clean-build-residue.mjs`、`scripts/who-locks.ps1`（本体缓存清残留）
- `src/browser-electron/video-download-config.cjs`（`local-env.mjs` 的 `parseLocalEnv`；桌面脚本不读插件仓 `src/`）

对应测试一并复制：`factory-proxy`、`factory-default-model`、`verify-settings`、`instance-workspace-acl`、`sidebar-surface-migration`、`sidebar-host-compatibility`、`coding-oauth-patch-compat`、`workbuddy-context-300k`，以及仍会读补丁和 workflow 的 `bundle-patch.test.ts`。
