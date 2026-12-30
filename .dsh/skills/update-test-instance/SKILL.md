---
name: update-test-instance
description: 当用户说「更新固定测试实例」「更新测试实例」「把 portable-test 升到新版」时使用。直接运行 scripts/update-test-instance.ps1，把 D:\dsh-build\portable-test 的 app、dsh-webops-plugin、dsh-lazy-tools、七个预置第三方插件与 WorkBuddy 300K 补丁同步到已验收候选并带 CDP 9333 重启核对；不要先查文档、会话历史或逐目录对比。
---

# 更新固定测试实例（最短流程）

目标固定是 `D:\dsh-build\portable-test`，保留其 home、会话、凭据与 data；重启后带 `--remote-debugging-port=9333`。

## 直接执行

**先确认当前会话是否承载在目标实例里**：本仓会话通常运行在 `D:\dsh-build\portable-test` 本身。若在它里面直接停服替换，会杀掉当前会话；脚本会检测祖先进程并拒绝执行。此时不要在会话里改用 WMI/Start-Process 绕开，直接把下面命令交给用户，让用户从独立终端（DSH 外的 Windows Terminal / PowerShell）执行：

```powershell
Set-Location D:\dev\cli\dsh-portable
& 'D:\APP\PowerShell-7.7.0-win-x64\pwsh.exe' -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File scripts\update-test-instance.ps1
```

如果当前会话承载在其他实例（不是 portable-test），可直接执行同一命令。只校验不修改时加 `-DryRun`。来源路径或候选目录变化时追加：

```powershell
-SourceApp '<win-unpacked>' -CandidateDir '<已验收候选便携目录>' -CdpPort 9333
```

脚本自动完成：校验来源 → 清 PTC 子进程并正常停止测试实例 → 备份 `backup-test-<stamp>` → 用本轮已验收 `win-unpacked` 替换 `app/` → 用同版本候选目录整目录替换 `dsh-webops-plugin` 并同步 `vendor` tgz（以及有变化的 `dsh-lazy-tools`）→ 同步 `dsh-context`、`dsh-better-sidebar`、`dsh-connect-workbuddy`、`ds-harness-remote`、`dsh-auto-memory`、`meow-memory`、`dsh-windows-mcp` 七个预置第三方插件（含嵌套依赖、tgz 与 profile 依赖）→ 按宿主判定重写 `compatibility.json` → 幂等确保 WorkBuddy `workbuddy-context-300k-v1` 补丁与回执 → 核对凭据/设置不变 → 重启并等待主进程、宿主与 CDP 9333 就绪 → 写 `test-update-<stamp>.log`。

## 结果判定与回复

- 退出码 0 且日志末尾 `UPDATE_OK` 即完成；日志在 `D:\dsh-build\test-update-<stamp>.log`，备份在 `D:\dsh-build\backup-test-<stamp>`。
- 若日志出现 `refuse: updater is running inside target instance`，说明当前会话就在 portable-test 里：把上面的命令原样交给用户到独立终端执行，不要反复尝试停启。
- 完成后回复：旧/新 dsh 版本、插件版本/哈希、WorkBuddy 回执、新 PID、CDP 9333 状态、备份与日志路径。

## 必须保持的事实与坑

- 只动 `D:\dsh-build\portable-test`；不覆盖 `home/`、`data/`，不修改 `.credentials.yaml`、`cordis.patch.yml` 和 profile 中自定义链接插件；七个预置第三方插件随候选包同步。
- 固定测试实例的插件目录可能因历次覆盖累积旧 chunk（文件数会多于候选），所以 `dsh-webops-plugin` 要整目录替换，不能只叠加文件。
- 测试实例的 WorkBuddy 可能已经打过 300K 补丁但缺少 `dsh-host-compatibility.json` 回执；脚本会在文件哈希与候选补丁后文件一致时采用并补写候选回执，再交给补丁函数幂等校验。
- 不要用 `portable-dev.mjs refresh` 来更新候选：它会先跑 `pnpm build`（清空插件仓 `lib`）并重新打增量包；本流程只消费已验收候选产物。
- 来源 app 仍用 `win-unpacked`，不要用候选便携目录的 `app/`（瘦身删 locale 且可能带验收日志）；不要用 WMI 启动更新脚本，它在本机会无日志静默失败；WMI 只用于重启 GUI exe。
- 测试实例旧主进程必须在没有任何目标树进程残留后才替换；停 PTC 子进程后再用 `graceful-stop-dsh-instance.py --end-session`（要求唯一主进程）。
