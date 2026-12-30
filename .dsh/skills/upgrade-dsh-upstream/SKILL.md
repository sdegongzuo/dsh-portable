---
name: upgrade-dsh-upstream
description: 当用户说「同步上游更新」「升级 DSH」「把本体升到新版」「跟进上游 tag」时使用。固定最短流程：确认目标 tag → 重定桌面补丁 → 更新两仓版本引用 → 同步检查并升级预置第三方插件 → 刷新运行时锁并完整重编 → 打包与打包态验收 → 只提交本轮改动；不要先通读文档、查会话历史或重新试探构建环境。
---

# 升级 DSH 上游版本（最短流程）

目标：把 dsh-portable 与同级插件仓同步到新的上游 tag（`dsh-vX.Y.Z-rc.N`），完成本机重编与验收。除非用户明确要求，不推送远端、不替换运行实例（`D:\app\dsh`、`D:\dsh-build\portable-test`）。

## 固定路径

| 项 | 值 |
|---|---|
| 本仓 | `D:\dev\cli\dsh-portable` |
| 上游源码 | `D:\dev\cli\deepseek-harness`（`.env.local` 的 `DSH_HARNESS`） |
| 插件仓 | `D:\dev\cli\dsh-webops-plugin` |
| 构建/证据根 | `D:\dsh-build` |
| pwsh 7 | `D:\APP\PowerShell-7.7.0-win-x64\pwsh.exe` |

## 0. 确认目标与当前版本

```powershell
$up = 'D:\dev\cli\deepseek-harness'
git -C $up fetch --tags --prune
git -C $up tag --list 'dsh-v*' --sort=-v:refname | Select-Object -First 5
$to = 'dsh-v0.3.0-rc.5'   # 改成目标 tag
$toCommit = (git -C $up rev-parse "$to^{commit}").Trim()
$toVersion = $to -replace '^dsh-v', ''
$line = Select-String -Path .github/workflows/release-desktop.yml -Pattern "HARNESS_REF:.*\|\|\s*'([0-9a-f]{40})'" | Select-Object -First 1
$fromCommit = $line.Matches[0].Groups[1].Value
$from = (git -C $up tag --points-at $fromCommit | Where-Object { $_ -like 'dsh-v*' } | Select-Object -First 1)
$fromVersion = $from -replace '^dsh-v', ''
"$from ($fromCommit) -> $to ($toCommit)"
```

看范围，只看会影响补丁/构建的改动：

```powershell
git -C $up log --oneline "$from..$to"
git -C $up diff --name-status "$from..$to" -- . ':(exclude)**/package.json' ':(exclude)**/CHANGELOG*' ':(exclude)snapshots/**'
# 补丁涉及文件与上游改动的交集
```

把目标 tag/版本/commit、旧版本/旧 commit、两仓 `git status -sb` 汇报给用户后再继续。

## 1. 重定桌面补丁（临时 worktree，不碰主上游工作区）

```powershell
$wt = "D:\dsh-build\patch-check-$toVersion"
git -C $up worktree add --detach $wt $to
Set-Location $wt
git apply --check --ignore-whitespace D:\dev\cli\dsh-portable\docs\harness-desktop-build.patch
```

- 整补丁能过：直接进入生成步骤，但仍要逐段核对补丁语义。
- 冲突：`git apply --ignore-whitespace --exclude=<冲突文件> <旧补丁>` 应用其余部分，再逐个冲突文件对照上游 diff，只保留本仓仍需要的定制。rc.4→rc.5 的实例：上游已采纳 `tool-pwsh` 省略 description 的行为修复与 README 更新，补丁只保留精简工具描述文案 + 4 处测试断言。
- 生成新补丁（包含新文件）：

```powershell
git add -A
git diff --cached --binary --output=D:\dsh-build\harness-desktop-build-$toVersion.patch
```

- 在另一个干净 worktree 验证 `git apply --check --ignore-whitespace <新补丁>`，核对文件清单没有意外增减；通过后覆盖 `docs/harness-desktop-build.patch`。
- 合并后先核对上游调用方与测试签名：rc.5→0.4.0-alpha.1 实际因 `smoke-runtime.ts` 删掉 `resourcesRuntime` 参数、`cli.ts` 删掉 `runtimeDir` 使用，补丁还需同步改 `apps/desktop/tests/smoke-runtime.spec.ts` 并清理未使用导入；在切换主上游后跑 `pnpm run build:lib:host`（或直接启动构建）会立刻暴露这类 TS 错误。
- 清理临时 worktree（先核对绝对路径）。

## 2. 更新版本引用

本仓（除补丁与锁外）：

- `.github/workflows/release-desktop.yml`：`HARNESS_REF` 默认值；注释改为 `<旧短SHA> → <新短SHA> = tag dsh-v<新版本>（<YYYY-MM-DD> 核对）`。
- `.github/workflows/release.yml`：`HARNESS_REF` 默认值；注释改为 `<新短SHA> = tag dsh-v<新版本>：与 release-desktop.yml`。
- `src/package-portable.test.ts`：两处夹具版本改新版本（与插件 peer 同源；漏改会在 `pnpm test` 失败 287/288）。
- `vendor/plugins/manifest.json`：`portableNote` 里所有宿主旧版本改新版本（rc.4→rc.5 是 4 处）。

插件仓（只改这 3 个文件，保留其他未提交改动）：

- `package.json`：三个 `@deepseek-ai/dsh-{attachment,system-prompt,tools}` peer 从 `^<旧版本>` 改 `^<新版本>`。
- `docs/架构与实现.md`：peer 版本判据句中的两处版本。
- `.github/workflows/release.yml`：`HARNESS_REF` 默认值与注释。

核对：

```powershell
git grep -n "<旧版本>" -- . ':!docs/harness-desktop-build.patch' ':!runtime-lock/pnpm-lock.yaml' ':!dist'
git -C D:\dev\cli\dsh-webops-plugin status -sb
```

插件仓 `docs/records`、测试夹具里可能有历史版本号，不要全局替换。

## 2.5 同步检查并升级预置第三方插件

升级 DSH 本体时预置插件**不会自动跟升**：版本固定在 `vendor/plugins/manifest.json`，旧流程只改 `portableNote` 的宿主版本说明。每次升本体都要顺带把有 `source`（npm 官方包）的预置插件检查一遍，能升的随本轮一起升：

1. 对 `manifest.plugins` 中带 `source` 的条目查 `https://registry.npmjs.org/<name>/latest`，与 `version` 比对；带 `sourceCommit` 的本地源码包（如 `@sdegongzuo/dsh-rtk`、`dsh-elevate-plugin`）无 npm 来源，保持不动。
2. 下载新 tarball 到 `vendor/plugins/`（按 `tarball` 命名，旧 tgz 保留），用 `dist.integrity` 核对 sha512，再核对新包的 `engines.dsh`、`dependencies` 与 `@deepseek-ai/dsh-*` peer 是否仍由本仓 `runtimeDependencies` / 宿主共享包满足（见 `scripts/materialize-vendored-plugins.mjs`）。准入判定必须用宿主自己的 `evaluatePluginCompatibility`（`D:\app\dsh\app\resources\dsh\node_modules\@deepseek-ai\dsh-app-boot\lib\index.js`）；不满足且需豁免的由 `writeProfileExemptions` 写 `compatibility.json`，不要手写。
3. 逐项复核随包兼容补丁在新版上是否仍命中：`workbuddy-context-300k-v1`（`scripts/workbuddy-context-300k.mjs`）、`sidebar-surface-migration-alpha4-v1`、`workbuddy-runtime.lock.json` 隔离运行时；并核对 `src/package-portable.test.ts` 里对新版产物字面量的断言（如 `dsh-better-sidebar` 的注入键）。
4. 更新 `manifest.json` 的 `version`/`tarball`/`source`/`integrity`/`portableNote` 和 `dependencies` 里 `satisfies` 引用的插件版本，然后 `node scripts/materialize-vendored-plugins.mjs --check`、`pnpm typecheck`、`pnpm test`。

这一步与步骤 5 的重编打包、步骤 6 的提交一起完成：新 tgz 和 manifest 同属本轮文件，别只提交 manifest 漏带 tarball。

## 3. 切换主上游工作区

```powershell
# 用旧补丁（git show HEAD:docs/harness-desktop-build.patch）反向应用，再切换并应用新补丁
git -C $up apply --check -R --ignore-whitespace <旧补丁>
git -C $up apply -R --ignore-whitespace <旧补丁>
git -C $up checkout --quiet $to
git -C $up apply --ignore-whitespace D:\dev\cli\dsh-portable\docs\harness-desktop-build.patch
git -C $up apply --check -R --ignore-whitespace D:\dev\cli\dsh-portable\docs\harness-desktop-build.patch
```

上游工作区的未跟踪目录（如 `%SystemDrive%`、`packages/experimental/app-cast/` 等）不是本轮的，不要删除。

如果 `package.json` / `pnpm-lock.yaml` 有变化（换上游版本通常都有），在上游目录执行一次依赖安装再构建：

```powershell
Set-Location D:\dev\cli\deepseek-harness
pnpm install --frozen-lockfile --config.registry=https://registry.npmmirror.com/
```

rc.5→0.4.0-alpha.1 时上游新增 workspace 包并调整了 devDependencies，跳过这步会在编译/打包中途缺依赖。

## 4. 刷新运行时锁并完整重编

用 `scripts/local-harness-build.ps1`（已封装环境、旧锁备份、24h 窗口临时放宽与还原）：

```powershell
Set-Location D:\dev\cli\dsh-portable
& 'D:\APP\PowerShell-7.7.0-win-x64\pwsh.exe' -NoProfile -File scripts\local-harness-build.ps1 -RefreshLock
# 核对锁差异（DSH 包旧版本→新版本 + 预期第三方漂移）后跑普通构建：
& 'D:\APP\PowerShell-7.7.0-win-x64\pwsh.exe' -NoProfile -File scripts\local-harness-build.ps1
```

- 目标 tag 发布不足 24 小时时两次都加 `-WindowOverride`；脚本只临时给上游 `prepare-dsh.ts` 的 `runPnpm(['install','--lockfile-only'])` 追加 `--config.minimumReleaseAge=0`，结束后按字节还原并核对 sha256，绝不写入补丁。
- 系统 `python` 必须能 `import openpyxl, docx, pptx, PIL, lxml, xlsxwriter, pypdf, numpy, pandas`（`prepare:dsh` 的 Office 冒烟会直接用它）。本机系统 Python 缺 `python-docx`/`pandas` 时，脚本会优先使用 `D:\dsh-build\office-python\Scripts`（带系统包可见性的 venv）；没有该 venv 时先按用户同意安装或建 venv，不要把缺包当成构建失败重试。
- 日志在 `D:\dsh-build\harness-build-<mode>-<stamp>.log`；旧锁备份 `D:\dsh-build\runtime-lock-backup-<stamp>.yaml`。
- 普通构建若因 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` 失败，加 `-WindowOverride` 重跑即可，不要反复手工改文件。

## 5. 检查与打包验收

```powershell
pnpm typecheck
pnpm test
$app = 'D:\dev\cli\deepseek-harness\apps\desktop\.desktop-build\targets\win-x64\unsigned-artifacts\win-unpacked'
$ev = "D:\dsh-build\evidence-$toVersion"
New-Item -ItemType Directory -Path $ev -ErrorAction Stop
node scripts\desktop-build-identity.mjs --app $app --harness-commit $toCommit --patch docs\harness-desktop-build.patch --out "$ev\desktop-build-identity.json"
pnpm package:desktop -- --app $app --version $toVersion --stage "D:\dsh-build\stage-$toVersion"
python scripts\unzip-portable.py --zip "dist\dsh-webops-desktop-v$toVersion-win-x64-portable.zip" --dir "D:\dsh-build\candidate-$toVersion"
node scripts\verify-portable.mjs --dir "D:\dsh-build\candidate-$toVersion" --require-launcher --keep-temp
node scripts\verify-ptc.mjs --dir "D:\dsh-build\candidate-$toVersion" --keep-temp
node scripts\verify-settings.mjs --dir "D:\dsh-build\candidate-$toVersion" --keep-temp
node scripts\verify-browser-host.mjs --dir "D:\dsh-build\candidate-$toVersion" --out "$ev\verify-browser-host.png"
```

- 补丁涉及的上游包跑对应单测：rc.4→rc.5 跑了 `tool-pwsh` 的 `tools.spec.ts`、`integration.spec.ts`，以及桌面 `instance-name.spec.ts`、`tray.spec.ts`、`portable-data.spec.ts`；`integration.spec.ts` 偶发 5s 超时，单独重跑一次确认，不要立刻改补丁。
- 另需核对（见升级表）：真实 GUI 首次启动、权限默认项/自动审查文案、两个便携实例窗口标题、模型回复与工具调用。模型回复可能被 `ACCOUNT_QUOTA`/`AUTH` 环境阻塞，如实记为未验证，不要用 fake/replay 代替。
- 把版本、提交、补丁/锁/app/ZIP 哈希、命令结果、未验项写入 `D:\dsh-build\evidence-$toVersion\acceptance-<日期>.md`。
- 不要用候选便携目录的 `app/` 作为来源；来源是 `win-unpacked`。不要对运行中的 `D:\app\dsh` / `portable-test` 跑 verify。

## 6. 提交与汇报

用户要求提交时，只提交本轮文件：

- 本仓：`.github/workflows/release-desktop.yml`、`.github/workflows/release.yml`、`docs/harness-desktop-build.patch`、`runtime-lock/pnpm-lock.yaml`、`src/package-portable.test.ts`、`vendor/plugins/manifest.json` 及本轮新增的 `vendor/plugins/*.tgz`
- 插件仓：`package.json`、`docs/架构与实现.md`、`.github/workflows/release.yml`

用 `git commit --only -- <files>` 避免带入其他任务改动；不要推送远端，不要替换运行实例。

## 无效探索黑名单（本次实测）

- 不要重新查 Node/pnpm/git/.NET SDK/Windows SDK/MSVC 路径：脚本已固定本机环境；缺工具才报错。
- 不要用 `$env:'ProgramFiles(x86)' = ...`（PowerShell 解析错误），脚本用 `[Environment]::SetEnvironmentVariable(...,'Process')`。
- 不要先跑普通构建再发现 24h 策略：目标版本发布不足 24h 直接加 `-WindowOverride`。
- 不要在仓库里直接删旧锁：脚本会先备份移走；刷新构建的锁保护会拒绝覆盖已存在且不同的锁。
- 不要逐个读 `harness-build.mjs` / `package-desktop-portable.mjs` / `verify-*.mjs` 找参数：用上面的命令。
- 不要全局替换旧版本号：插件仓 `docs/records` 和测试夹具里有历史引用。
- 不要把 `prepare-dsh.ts` 的临时改动留进补丁或上游 diff；结束必须核对 sha 还原。
- 不要为等构建反复轮询：后台跑，期间可写验收记录、核对锁差异。