---
name: update-production-instance
description: 当用户说「更新正式实例」「更新正式」「把生产实例升到新版」时使用。固定最短流程：直接运行 scripts/update-production-instance.ps1，把 D:\app\dsh 换到已验收的候选 app，并同步 dsh-webops-plugin、dsh-lazy-tools、七个预置第三方插件与 WorkBuddy 300K 补丁后重启核对；不要先查文档、会话历史或逐目录对比。
---

# 更新正式实例（最短流程）

目标固定是生产便携实例 `D:\app\dsh`。当前会话可能运行在固定测试实例 `D:\dsh-build\portable-test`，也可能就在 `D:\app\dsh` 里；只操作 `D:\app\dsh`，不要停启测试实例。若当前会话承载在 `D:\app\dsh` 内（祖先进程为 `D:\app\dsh\app\DeepSeek Harness.exe`），脚本会拒绝停启目标实例：不要绕开，把下面的命令交给用户从独立终端执行。

## 直接执行

在仓库根目录执行一条命令即可，不要先读 docs 或搜索历史：

```powershell
Set-Location D:\dev\cli\dsh-portable
& 'D:\APP\PowerShell-7.7.0-win-x64\pwsh.exe' -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File scripts\update-production-instance.ps1
```

脚本自动完成：校验来源 → 正常停止生产实例（含 PTC 子进程清理）→ 快照备份 → 用 `D:\dev\cli\deepseek-harness\apps\desktop\.desktop-build\targets\win-x64\unsigned-artifacts\win-unpacked` 替换 `app/` → 从对应版本的已验收候选目录同步 `dsh-webops-plugin`（目录与 vendor tgz，必要时同步 profile 依赖键）与有变化的 `dsh-lazy-tools` → 同步预置第三方插件 `dsh-context`、`dsh-better-sidebar`、`dsh-connect-workbuddy`、`ds-harness-remote`、`dsh-auto-memory`、`meow-memory`、`dsh-windows-mcp`（整目录含嵌套运行时依赖、vendor tgz 与 profile 依赖）→ 按宿主判定重新生成 profile `compatibility.json` → 给 `dsh-connect-workbuddy` 幂等应用/校验 `workbuddy-context-300k-v1` 补丁与回执 → 核对凭据/设置/自定义插件未变 → 重启并等待主进程与宿主就绪 → 写日志。

候选目录默认在 `D:\dsh-build\*candidate*` 里按来源 app 版本自动选最新；找不到或来源路径变化时追加参数：

```powershell
-SourceApp '<win-unpacked>' -CandidateDir '<已验收候选便携目录>'
```

## 结果判定与回复

- 命令退出码 0 且日志末尾出现 `UPDATE_OK` 即完成；日志路径在输出开头（`D:\dsh-build\prod-update-<stamp>.log`），备份目录 `D:\dsh-build\backup-prod-<stamp>`。
- 失败时退出码非 0；脚本会尝试回滚并在日志写 `ERROR:`。只读日志尾部定位，不要重复试探性停启。
- 完成后回复用户：旧/新 dsh 版本、`app.asar` 与插件版本/哈希、WorkBuddy 补丁回执、备份目录、新主进程 PID 与日志路径。不要在生产实例上重跑真实模型/GUI 验收（沿用候选包验收）；除非用户明确要求。

## 必须保持的事实

- 生产 profile 的用户自定义依赖（如 mock-interview、rtk、提亮/Doubao/elevate 的 `link:` 插件等）和 `home/`、`data/` 不覆盖；`cordis.patch.yml`、`.credentials.yaml` 必须保持不变。七个预置第三方插件随候选包同步，属于允许的依赖变更。
- `dsh-connect-workbuddy` 的 300K UI 补丁不能漏；生产实例历史上升级 WorkBuddy 曾把补丁冲掉，脚本每次都会幂等检查/补齐并与候选包回执比对。
- 不要用 `portable-dev.mjs refresh/set-app` 操作生产目录（它们面向固定测试目录）；不要在生产实例上跑 `verify-*` 等自检或改动其用户数据。
## 已踩过的坑

- 来源 app 必须是 `win-unpacked`；候选便携目录的 `app/` 删了 53 个 locale 且可能带验收运行日志。
- 已验收候选目录的插件构建才是发布依据；插件仓 HEAD 可能晚于候选构建，不要临时改取 HEAD。
- 预置第三方插件按候选包整目录同步（包含嵌套运行时依赖与 WorkBuddy 隔离运行时），不要只复制其中几个文件；本地 `link:` 插件和候选没有的用户自定义插件保持不动。
- `dsh-auto-memory@1.15.0` 等 peer 上界不满足的预置插件需要 profile `compatibility.json` 的精确版本豁免；脚本用随包宿主自己的判定重新计算，不要手写或抄旧文件。
- 停服前要先清生产 PTC 子进程，否则 `graceful-stop` 会因多个“主进程”跳过关闭；重启 GUI 用 WMI，更新脚本本身直接用前台 pwsh 执行（WMI 启动 pwsh 可能无日志静默失败）。
- `cordis.patch.yml` 可能在启动时被写，只在同一次停启前后比对；不要跨周期断言其哈希。
- 收尾证据交给脚本日志即可，不要每次手工读验收文档再编辑。
