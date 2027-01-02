# 本机 harness:build 包装：固定构建宿主环境；-RefreshLock 先备份并移走旧锁再刷新；
# -WindowOverride 仅在目标 tag 发布不足 24h、必须本机验证候选时显式使用：
# 临时给上游 prepare-dsh.ts 的 lockfile 解析加 --config.minimumReleaseAge=0，
# finally 中按字节还原并核对 sha256，绝不写入补丁，也不要默认开启。
param(
  [switch]$RefreshLock,
  [switch]$WindowOverride,
  [switch]$DryRun,
  [string]$LogRoot = 'D:\dsh-build',
  [string]$Stamp = '',
  [string]$PnpmPath = ''
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if (-not $Stamp) { $Stamp = Get-Date -Format 'yyyyMMdd-HHmmss' }

# 上游源码根：环境变量优先，其次 .env.local 的 DSH_HARNESS
$harness = $env:DSH_HARNESS
if (-not $harness) {
  $envFile = Join-Path $repo '.env.local'
  if (Test-Path -LiteralPath $envFile) {
    $line = Get-Content -LiteralPath $envFile | Where-Object { $_ -match '^\s*DSH_HARNESS\s*=' } | Select-Object -First 1
    if ($line -match '^\s*DSH_HARNESS\s*=\s*(.+?)\s*$') { $harness = $Matches[1].Trim('"', "'") }
  }
}
if (-not $harness) { throw 'DSH_HARNESS 未配置（环境变量或 .env.local）' }

$lock = Join-Path $repo 'runtime-lock\pnpm-lock.yaml'
$prepare = Join-Path $harness 'apps\desktop\scripts\prepare-dsh.ts'
if (-not (Test-Path -LiteralPath $prepare)) { throw "找不到 $prepare" }
$mode = if ($RefreshLock) { 'refresh' } else { 'normal' }
$log = Join-Path $LogRoot "harness-build-$mode-$Stamp.log"
$exitFile = Join-Path $LogRoot "harness-build-$mode-$Stamp.exit"
$backupLock = Join-Path $LogRoot "runtime-lock-backup-$Stamp.yaml"
$prepareBackup = Join-Path $LogRoot "prepare-dsh-backup-$Stamp.ts"

function Log($m) { Add-Content -LiteralPath $log -Value ("{0} {1}" -f (Get-Date -Format o), $m) }

# 本机构建宿主硬前置（见 docs/打包机制参考.md §2 末尾）；工具路径优先环境变量/已探测 PATH，存在才前置，避免写死盘符
$dotnetRoot = if ($env:DSH_DOTNET_ROOT) { $env:DSH_DOTNET_ROOT } elseif (Test-Path -LiteralPath 'D:\app\dotnet-sdk-10') { 'D:\app\dotnet-sdk-10' } elseif ($env:DOTNET_ROOT) { $env:DOTNET_ROOT } else { '' }
if ($dotnetRoot -and (Test-Path -LiteralPath $dotnetRoot)) { $env:DOTNET_ROOT = $dotnetRoot }
$pf = $env:ProgramFiles; if (-not $pf) { $pf = 'C:\Program Files' }
$pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'); if (-not $pf86) { $pf86 = 'C:\Program Files (x86)' }
$env:ProgramFiles = $pf
[Environment]::SetEnvironmentVariable('ProgramFiles(x86)', $pf86, 'Process')
$env:ProgramW6432 = $pf
$prependPaths = @(
  $dotnetRoot,
  (Join-Path $pf 'dotnet'),
  (Join-Path $pf 'Git\cmd'),
  $env:PNPM_HOME
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
# 保留本机既有工具的兼容路径（仅当目录真实存在且尚未在前缀里才追加）
foreach ($legacy in @('D:\APP\PowerShell-7.7.0-win-x64', 'D:\app\Git\cmd', 'D:\app\nvm4w\nodejs', 'D:\Dev\pnpm', 'D:\Dev\pnpm\bin')) {
  if ((Test-Path -LiteralPath $legacy) -and ($prependPaths -notcontains $legacy)) { $prependPaths += $legacy }
}
$env:PATH = (($prependPaths + $env:PATH) -join ';').Trim(';')
$env:ELECTRON_BUILDER_CACHE = if ($env:DSH_ELECTRON_BUILDER_CACHE) { $env:DSH_ELECTRON_BUILDER_CACHE } else { Join-Path $LogRoot 'electron-builder-cache' }

if ($DryRun) {
  Write-Output "mode=$mode"
  Write-Output "repo=$repo"
  Write-Output "harness=$harness"
  Write-Output "lock=$lock"
  Write-Output "prepare=$prepare"
  Write-Output "log=$log"
  Write-Output "windowOverride=$WindowOverride"
  Write-Output ('python=' + (Get-Command python -ErrorAction SilentlyContinue).Source)
  if (Test-Path -LiteralPath $lock) { Write-Output ('lock_sha=' + (Get-FileHash -LiteralPath $lock -Algorithm SHA256).Hash.ToLower()) }
  Write-Output ('prepare_sha=' + (Get-FileHash -LiteralPath $prepare -Algorithm SHA256).Hash.ToLower())
  exit 0
}

New-Item -ItemType Directory -Path $LogRoot -Force | Out-Null
foreach ($p in @($log, $exitFile, $prepareBackup)) {
  if (Test-Path -LiteralPath $p) { throw "目标已存在：$p" }
}
if ($RefreshLock -and (Test-Path -LiteralPath $backupLock)) { throw "目标已存在：$backupLock" }
if (-not (Test-Path -LiteralPath $lock)) { throw "找不到运行时锁：$lock" }

$origPrepareSha = (Get-FileHash -LiteralPath $prepare -Algorithm SHA256).Hash.ToLower()
$origLockSha = (Get-FileHash -LiteralPath $lock -Algorithm SHA256).Hash.ToLower()
Log "mode=$mode repo=$repo harness=$harness"
Log "lock_sha_before=$origLockSha"
Log "prepare_sha_before=$origPrepareSha"

$tempApplied = $false
$origPrepareBytes = [IO.File]::ReadAllBytes($prepare)
$oldLockMoved = $false
$code = 1
try {
  if ($WindowOverride) {
    Copy-Item -LiteralPath $prepare -Destination $prepareBackup -Force
    $origText = [Text.Encoding]::UTF8.GetString($origPrepareBytes)
    $old = "runPnpm(['install', '--lockfile-only'])"
    $new = "runPnpm(['install', '--lockfile-only', '--config.minimumReleaseAge=0'])"
    $count = ([regex]::Matches($origText, [regex]::Escape($old))).Count
    if ($count -ne 1) { throw "prepare-dsh.ts 中 lockfile 调用出现 $count 次（期望 1），拒绝替换" }
    [IO.File]::WriteAllBytes($prepare, [Text.Encoding]::UTF8.GetBytes($origText.Replace($old, $new)))
    $tempApplied = $true
    Log "window_override_applied temp_prepare_sha=$((Get-FileHash -LiteralPath $prepare -Algorithm SHA256).Hash.ToLower())"
  }
  if ($RefreshLock) {
    Move-Item -LiteralPath $lock -Destination $backupLock
    $oldLockMoved = $true
    Log "moved_old_lock_to=$backupLock sha=$origLockSha"
  }
  $ErrorActionPreference = 'Continue'
  $pnpmArgs = @('harness:build')
  if ($RefreshLock) { $pnpmArgs += '--refresh-runtime-lock' }
  $pnpmCommand = if ($PnpmPath) { $PnpmPath } else { 'pnpm' }
  Log ('build_start ' + $pnpmCommand + ' ' + ($pnpmArgs -join ' '))
  & $pnpmCommand @pnpmArgs *>&1 | Tee-Object -FilePath $log -Append | ForEach-Object { $_ }
  $code = $LASTEXITCODE
  Log "build_exit=$code"
} catch {
  Log "wrapper_error=$_"
  $code = 1
} finally {
  $ErrorActionPreference = 'Stop'
  if ($tempApplied) {
    # 优先按原始字节还原（同时有磁盘备份兜底）；任何失败都令退出码非 0 并大声报错。
    try {
      [IO.File]::WriteAllBytes($prepare, $origPrepareBytes)
    } catch {
      if (Test-Path -LiteralPath $prepareBackup) { Copy-Item -LiteralPath $prepareBackup -Destination $prepare -Force }
      else { throw }
    }
    $restoredSha = (Get-FileHash -LiteralPath $prepare -Algorithm SHA256).Hash.ToLower()
    Log "prepare_sha_after=$restoredSha restored_match=$($restoredSha -eq $origPrepareSha)"
    if ($restoredSha -ne $origPrepareSha) { $code = 1; Log 'RESTORE_HASH_MISMATCH'; Write-Error "prepare-dsh.ts 还原后哈希不匹配：$restoredSha != $origPrepareSha" -ErrorAction Continue }
  }
  if ($RefreshLock) {
    if (-not (Test-Path -LiteralPath $lock)) {
      if ($oldLockMoved -and (Test-Path -LiteralPath $backupLock)) {
        Copy-Item -LiteralPath $backupLock -Destination $lock -Force
        Log 'no_new_lock_restored_old_lock'
      }
      if ($code -eq 0) { $code = 1; Log 'refresh_succeeded_but_lock_missing' }
    } else {
      $newLockSha = (Get-FileHash -LiteralPath $lock -Algorithm SHA256).Hash.ToLower()
      Log "new_lock_sha=$newLockSha"
    }
  } else {
    $postLockSha = (Get-FileHash -LiteralPath $lock -Algorithm SHA256).Hash.ToLower()
    Log "lock_sha_after=$postLockSha unchanged=$($postLockSha -eq $origLockSha)"
    if ($postLockSha -ne $origLockSha) { $code = 1; Log 'LOCK_CHANGED_ON_NORMAL_BUILD' }
  }
  Set-Content -LiteralPath $exitFile -Value $code -Encoding utf8
  Log "done_exit=$code log=$log"
}
exit $code
