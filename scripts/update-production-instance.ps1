# 更新便携实例（正式 D:\app\dsh 或测试 D:\dsh-build\portable-test）到已验收候选。
# 注意：dsh-lazy-tools 内容有任何变更时，必须同步提升 packages/dsh-lazy-tools/package.json 的 version，
# 以生成新的 vendor/dsh-lazy-tools-<version>.tgz 文件名；本脚本据此更新 profile 的 file: 依赖，
# 让 plugin_manager 的 pnpm add 命中新文件名 tarball 而不是旧的 store/integrity。
param(
  [string]$SourceApp = 'D:\dev\cli\deepseek-harness\apps\desktop\.desktop-build\targets\win-x64\unsigned-artifacts\win-unpacked',
  [string]$CandidateDir = '',
  [string]$ProdRoot = 'D:\app\dsh',
  [string]$LogRoot = 'D:\dsh-build',
  [string]$Label = 'prod',
  [int]$CdpPort = 0,
  [string]$RepoRoot = (Split-Path -Parent $PSScriptRoot),
  [string]$NodePath = '',
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$repo = if ($RepoRoot) { (Resolve-Path -LiteralPath $RepoRoot -ErrorAction Stop).Path } else { Split-Path -Parent $PSScriptRoot }
$node = if ($NodePath) { $NodePath } elseif ($env:DSH_UPDATE_NODE) { $env:DSH_UPDATE_NODE } elseif (Test-Path -LiteralPath 'D:\app\nvm4w\nodejs\node.exe' -PathType Leaf) { 'D:\app\nvm4w\nodejs\node.exe' } elseif (Get-Command node.exe -ErrorAction SilentlyContinue) { (Get-Command node.exe -ErrorAction Stop).Source } else { throw 'node.exe not found; pass -NodePath or add node to PATH' }
if (-not (Test-Path -LiteralPath $node -PathType Leaf)) { throw "node executable not found: $node" }
$workbuddyPatch = Join-Path $repo 'scripts\workbuddy-context-300k.mjs'
# 随包升级的预置第三方插件；用户自定义 link: 插件不在列表里，永远保留。
$syncPluginNames = @('dsh-context', 'dsh-better-sidebar', 'dsh-connect-workbuddy', 'ds-harness-remote', 'dsh-auto-memory', 'meow-memory', 'dsh-windows-mcp')
$exe = Join-Path $ProdRoot 'app\DeepSeek Harness.exe'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$log = Join-Path $LogRoot "$Label-update-$stamp.log"
$backup = Join-Path $LogRoot "backup-$Label-$stamp"
foreach ($k in @('DSH_HOME','ELECTRON_RUN_AS_NODE','NODE_OPTIONS')) { Remove-Item ("Env:" + $k) -ErrorAction SilentlyContinue }
Get-ChildItem Env: | Where-Object { $_.Name -like 'DSH_*' -or $_.Name -like 'ELECTRON_*' } | ForEach-Object { Remove-Item ("Env:" + $_.Name) -ErrorAction SilentlyContinue }
$nodeDir = Split-Path -Parent $node
$prependDirs = @($nodeDir, 'D:\app\Python\Python311', 'D:\APP\PowerShell-7.7.0-win-x64') | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) }
if ($prependDirs) { $env:PATH = ($prependDirs -join ';') + ';' + $env:PATH }
$env:CODEBUDDY_SAFE_DELETE_ENABLED = '0'
function Log([string]$m) { $line = '[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss'), $m; if ($DryRun) { Write-Output $line } else { Add-Content -LiteralPath $log -Value $line -Encoding utf8 } }
function Sha([string]$p) { if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { return '<missing>' }; (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant() }
function Stats([string]$dir) { if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return [pscustomobject]@{ Count = -1; Bytes = [int64]0 } }; $files = @(Get-ChildItem -LiteralPath $dir -Recurse -File -Force -ErrorAction SilentlyContinue); $sum = ($files | Measure-Object -Property Length -Sum).Sum; if ($null -eq $sum) { $sum = 0 }; [pscustomobject]@{ Count = $files.Count; Bytes = [int64]$sum } }
function TreeHash([string]$dir) {
  $code = @'
const fs=require("fs"),c=require("crypto"),path=require("path");
const dir=process.argv[1]; const files=[];
(function walk(x,pre){ for(const e of fs.readdirSync(x,{withFileTypes:true})){ const f=path.join(x,e.name); if(e.isDirectory()) walk(f,pre+e.name+"/"); else files.push(pre+e.name); } })(dir,"");
files.sort();
const lines=files.map(f=>f+":"+c.createHash("sha256").update(fs.readFileSync(path.join(dir,f))).digest("hex"));
console.log(files.length+" "+c.createHash("sha256").update(lines.join("\n")).digest("hex"));
'@
  $out = & $node -e $code $dir
  if ($LASTEXITCODE -ne 0) { throw "TreeHash failed: $dir" }
  return ($out -join '').Trim()
}
function Normalize-PathPrefix([string]$p) {
  if ([string]::IsNullOrWhiteSpace($p)) { throw 'Normalize-PathPrefix: path is empty' }
  $full = [IO.Path]::GetFullPath($p.Replace('/', [string][IO.Path]::DirectorySeparatorChar))
  $trimmed = $full.TrimEnd('\', '/')
  $sep = [string][IO.Path]::DirectorySeparatorChar
  if ($trimmed.Length -eq 2 -and $trimmed[1] -eq ':') { return $trimmed + $sep }
  return $trimmed + $sep
}
function MainProcs { @(Get-CimInstance Win32_Process -Filter "Name = 'DeepSeek Harness.exe'" | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $exe) -and $_.CommandLine -and -not ($_.CommandLine -match '--type=|--expose-internals|--user-data-dir=|runner\.js|dsh-ptc-runtime-node') }) }
function InstanceProcs { $prefix = Normalize-PathPrefix $ProdRoot; @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.Replace('/', '\').StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) }) }
function LaunchProd {
  Remove-Item Env:DSH_HOME -ErrorAction SilentlyContinue
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
  $launchArgs = '"' + $exe + '"'
  if ($CdpPort -gt 0) {
    if (@(Get-NetTCPConnection -State Listen -LocalPort $CdpPort -ErrorAction SilentlyContinue).Count -gt 0) { throw "CDP port $CdpPort is already in use" }
    $launchArgs += " --remote-debugging-port=$CdpPort"
  }
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $launchArgs }
  Log ("launch ReturnValue=" + $r.ReturnValue + " PID=" + $r.ProcessId)
  if ($r.ReturnValue -ne 0) { throw "WMI launch failed: $($r.ReturnValue)" }
}
function PackageVersion([string]$p) { (Get-Content -LiteralPath $p -Raw -Encoding utf8 | ConvertFrom-Json).version }
function Assert-SafeChild([string]$root, [string]$target, [string]$leaf) {
  $rr = (Resolve-Path -LiteralPath $root -ErrorAction Stop).Path
  $rt = (Resolve-Path -LiteralPath $target -ErrorAction Stop).Path
  $rPrefix = Normalize-PathPrefix $rr
  $tPrefix = Normalize-PathPrefix $rt
  if (-not $tPrefix.StartsWith($rPrefix, [StringComparison]::OrdinalIgnoreCase) -or (Split-Path $rt -Leaf) -ine $leaf) {
    throw "unsafe target path (prefix/leaf): root=$rr target=$rt expectedLeaf=$leaf"
  }
  # 检查 target 本身与从 root 到 target 之间的中间组件不含 junction/symlink 等 ReparsePoint。
  $rel = $rt.Substring($rPrefix.Length - 1).TrimStart('\')
  $cur = $rPrefix.TrimEnd('\')
  foreach ($seg in ($rel.Split([char]'\') | Where-Object { $_ -ne '' })) {
    $cur = Join-Path $cur $seg
    $attrs = (Get-Item -LiteralPath $cur -Force -ErrorAction Stop).Attributes
    if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "unsafe reparse point (junction/symlink) in target chain: component=$cur root=$rr target=$rt"
    }
  }
  # 再用 Node fs.realpathSync.native 解析双方真实路径，确认 targetReal 仍位于 rootReal 下且叶子名匹配。
  $realJson = & $node -e "const fs=require('node:fs');console.log(JSON.stringify({rootReal:fs.realpathSync.native(process.argv[1]),targetReal:fs.realpathSync.native(process.argv[2])}))" $rr $rt
  if ($LASTEXITCODE -ne 0) { throw "realpathSync.native failed: root=$rr target=$rt" }
  $real = ($realJson -join '') | ConvertFrom-Json
  $rootReal = [string]$real.rootReal
  $targetReal = [string]$real.targetReal
  if (-not (Normalize-PathPrefix $targetReal).StartsWith((Normalize-PathPrefix $rootReal), [StringComparison]::OrdinalIgnoreCase) -or (Split-Path $targetReal -Leaf) -ine $leaf) {
    throw "unsafe real path escape: root=$rr (real=$rootReal) target=$rt (real=$targetReal) expectedLeaf=$leaf"
  }
}

# 原子替换 node_modules 下的插件目录：先同级 staging 复制 + TreeHash 校验，再 .bak 改名与落位，失败立即恢复。
function Invoke-AtomicPluginSwap([string]$sourceDir, [string]$targetDir, [string]$expectedTree, [string]$leaf) {
  $parent = Split-Path -Parent $targetDir
  Assert-SafeChild $ProdRoot $parent 'node_modules'
  if (Test-Path -LiteralPath $targetDir -PathType Container) { Assert-SafeChild $ProdRoot $targetDir $leaf }
  elseif (Test-Path -LiteralPath $targetDir) { throw "target exists but is not a directory: $targetDir" }
  $guid = [guid]::NewGuid().ToString('N')
  $staging = Join-Path $parent (".$leaf.staging-$guid")
  $bak = Join-Path $parent (".$leaf.bak-$guid")
  $hadExisting = Test-Path -LiteralPath $targetDir -PathType Container
  try {
    & $node -e "require('node:fs').cpSync(process.argv[1],process.argv[2],{recursive:true})" $sourceDir $staging
    if ($LASTEXITCODE -ne 0) { throw "stage copy failed for $leaf exit=$LASTEXITCODE" }
    $stageHash = TreeHash $staging
    if ($stageHash -ne $expectedTree) { throw "staging tree mismatch for $leaf ($stageHash != $expectedTree)" }
    if ($hadExisting) { Move-Item -LiteralPath $targetDir -Destination $bak -ErrorAction Stop }
    try {
      Move-Item -LiteralPath $staging -Destination $targetDir -ErrorAction Stop
    } catch {
      $swapErr = $_
      if ($hadExisting -and (Test-Path -LiteralPath $bak) -and -not (Test-Path -LiteralPath $targetDir)) {
        Move-Item -LiteralPath $bak -Destination $targetDir -ErrorAction Stop
      }
      throw $swapErr
    }
    $installedHash = TreeHash $targetDir
    if ($installedHash -ne $expectedTree) {
      if ($hadExisting -and (Test-Path -LiteralPath $bak)) {
        & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})" $targetDir
        Move-Item -LiteralPath $bak -Destination $targetDir -ErrorAction Stop
      }
      throw "installed tree mismatch for $leaf ($installedHash != $expectedTree); old restored if backed up"
    }
    if (Test-Path -LiteralPath $bak) { & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true,maxRetries:5,retryDelay:300})" $bak }
  } catch {
    if (Test-Path -LiteralPath $staging) { & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})" $staging | Out-Null }
    throw
  }
}

function Backup-ProdVendorFile([string]$name) {
  if ([string]::IsNullOrWhiteSpace($name) -or $name -ne (Split-Path $name -Leaf)) { throw "vendor tgz 文件名非法：$name" }
  $key = $name.ToLowerInvariant()
  if ($script:backedUpVendor.ContainsKey($key)) { return }
  $prodVendorDir = Join-Path $ProdRoot 'vendor'
  $src = Join-Path $prodVendorDir $name
  $existed = Test-Path -LiteralPath $src -PathType Leaf
  $script:backedUpVendor[$key] = [pscustomobject]@{ name = $name; existed = $existed }
  if ($existed) {
    $backupVendorDir = Join-Path $backup 'vendor'
    New-Item -ItemType Directory -Path $backupVendorDir -Force | Out-Null
    Copy-Item -LiteralPath $src -Destination (Join-Path $backupVendorDir $name) -Force
  }
}
$swappedApp = $false
$movedOldApp = $false
$swappedPlugins = @()
$priorProfilePkg = $null
$compatTouched = $false
$script:backedUpVendor = @{}
$script:prodRunningBefore = $false
$script:launchedProdByUpdater = $false
try {
  if (-not $DryRun -and (Test-Path -LiteralPath $log)) { throw "log already exists: $log" }
  Log "update started flavor=$Label target=$ProdRoot source=$SourceApp candidate=[$CandidateDir] dryRun=$DryRun"
  # 1. safety: never stop/swap the instance hosting this process
  if (-not $DryRun) {
    $cur = $PID
    for ($i = 0; $i -lt 30; $i++) {
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$cur" -ErrorAction SilentlyContinue
      if (-not $p) { break }
      if ($p.ExecutablePath -and $p.ExecutablePath.Replace('/', '\').StartsWith((Normalize-PathPrefix $ProdRoot), [StringComparison]::OrdinalIgnoreCase)) { throw "refuse: updater is running inside target instance $ProdRoot; run from an independent terminal" }
      $cur = $p.ParentProcessId
      if (-not $cur) { break }
    }
  }
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "prod exe missing: $exe" }
  if (-not (Test-Path -LiteralPath $SourceApp -PathType Container)) { throw "source app missing: $SourceApp" }
  if (-not (Test-Path -LiteralPath $workbuddyPatch -PathType Leaf)) { throw "workbuddy patch script missing: $workbuddyPatch" }
  $sourcePkgPath = Join-Path $SourceApp 'resources\dsh\package.json'
  $sourceDescPath = Join-Path $SourceApp 'resources\dsh\desktop-runtime.json'
  $sourcePkg = Get-Content -LiteralPath $sourcePkgPath -Raw -Encoding utf8 | ConvertFrom-Json
  $sourceDesc = Get-Content -LiteralPath $sourceDescPath -Raw -Encoding utf8 | ConvertFrom-Json
  $sourceAsar = Sha (Join-Path $SourceApp 'resources\app.asar')
  if (-not $sourcePkg.version) { throw 'cannot read source dsh version' }
  if ($sourceDesc.release.version -and $sourceDesc.release.version -ne $sourcePkg.version) { throw "source descriptor version mismatch: $($sourceDesc.release.version) vs $($sourcePkg.version)" }
  if (-not $CandidateDir) {
    $cands = @(Get-ChildItem -LiteralPath $LogRoot -Directory -Filter '*candidate*' -ErrorAction SilentlyContinue | Where-Object {
      (Test-Path -LiteralPath (Join-Path $_.FullName 'app\resources\dsh\package.json')) -and
      (Test-Path -LiteralPath (Join-Path $_.FullName 'home\profiles\desktop\node_modules\dsh-webops-plugin\package.json')) -and
      ((PackageVersion (Join-Path $_.FullName 'app\resources\dsh\package.json')) -eq $sourcePkg.version)
    } | Sort-Object LastWriteTime -Descending)
    if ($cands.Count -eq 0) { throw "no candidate dir under $LogRoot for version $($sourcePkg.version); pass -CandidateDir <accepted candidate dir>" }
    $CandidateDir = $cands[0].FullName
  }
  $CandidateDir = (Resolve-Path -LiteralPath $CandidateDir).Path
  $candPlugin = Join-Path $CandidateDir 'home\profiles\desktop\node_modules\dsh-webops-plugin'
  $candLazy = Join-Path $CandidateDir 'home\profiles\desktop\node_modules\dsh-lazy-tools'
  if (-not (Test-Path -LiteralPath $candPlugin -PathType Container)) { throw "candidate webops plugin missing: $candPlugin" }
  $candPluginPkg = Get-Content -LiteralPath (Join-Path $candPlugin 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json
  $candVendor = Join-Path $CandidateDir 'vendor'
  $candTgz = Get-ChildItem -LiteralPath $candVendor -File -Filter "dsh-webops-plugin-$($candPluginPkg.version).tgz" -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $candTgz) { throw "candidate webops tgz missing in $candVendor for version $($candPluginPkg.version)" }
  $candTgz = $candTgz.FullName
  $candTree = TreeHash $candPlugin
  Log "resolved candidate=$CandidateDir sourceVersion=$($sourcePkg.version) sourceAsar=$sourceAsar plugin=$($candPluginPkg.version) tree=$candTree tgz=$(Split-Path -Leaf $candTgz) sha=$(Sha $candTgz)"
  $candProfilePkg = Get-Content -LiteralPath (Join-Path $CandidateDir 'home\profiles\desktop\package.json') -Raw -Encoding utf8 | ConvertFrom-Json
  $syncSpecs = @{}
  $syncVersionSummary = @()
  $syncPluginsRoot = Join-Path $CandidateDir 'home\profiles\desktop\node_modules'
  foreach ($name in $syncPluginNames) {
    $candSyncDir = Join-Path $syncPluginsRoot $name
    if (-not (Test-Path -LiteralPath $candSyncDir -PathType Container)) { throw "candidate plugin missing: $candSyncDir" }
    $candSyncPkg = Get-Content -LiteralPath (Join-Path $candSyncDir 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json
    if ($candSyncPkg.name -ne $name -or -not $candSyncPkg.version) { throw "candidate plugin identity mismatch: $name" }
    $depSpec = $candProfilePkg.dependencies.$name
    if (-not $depSpec) { throw "candidate profile dependency missing: $name" }
    $syncTgz = Get-ChildItem -LiteralPath $candVendor -File -Filter "$name-$($candSyncPkg.version).tgz" -ErrorAction SilentlyContinue | Select-Object -First 1
    if (([string]$depSpec).StartsWith('file:') -and -not $syncTgz) { throw "candidate vendor tgz missing for $name@$($candSyncPkg.version) (required by $depSpec)" }
    $syncSpecs[$name] = [pscustomobject]@{
      name = $name
      candDir = $candSyncDir
      version = $candSyncPkg.version
      depSpec = [string]$depSpec
      tgz = if ($syncTgz) { $syncTgz.FullName } else { $null }
      tree = TreeHash $candSyncDir
    }
    $prodSyncPkgPath = Join-Path $ProdRoot "home\profiles\desktop\node_modules\$name\package.json"
    $prodSyncVersion = if (Test-Path -LiteralPath $prodSyncPkgPath) { PackageVersion $prodSyncPkgPath } else { '<missing>' }
    $syncVersionSummary += "$name=$prodSyncVersion->$($candSyncPkg.version)"
  }
  Log ("sync plugins: " + ($syncVersionSummary -join ', '))
  # current prod state
  $prodAppPkg = Get-Content -LiteralPath (Join-Path $ProdRoot 'app\resources\dsh\package.json') -Raw -Encoding utf8 | ConvertFrom-Json
  $homeDir = Join-Path $ProdRoot 'home'
  $dataDir = Join-Path $ProdRoot 'data'
  $profileDir = Join-Path $homeDir 'profiles\desktop'
  $pluginDir = Join-Path $profileDir 'node_modules\dsh-webops-plugin'
  $lazyDir = Join-Path $profileDir 'node_modules\dsh-lazy-tools'
  $workbuddyDir = Join-Path $profileDir 'node_modules\dsh-connect-workbuddy'
  $profilePkgPath = Join-Path $profileDir 'package.json'
  $patchPath = Join-Path $profileDir 'cordis.patch.yml'
  $compatPath = Join-Path $profileDir 'compatibility.json'
  $credPath = Join-Path $homeDir '.credentials.yaml'
  $before = [ordered]@{
    appVersion = $prodAppPkg.version
    appAsar = Sha (Join-Path $ProdRoot 'app\resources\app.asar')
    pluginVersion = PackageVersion (Join-Path $pluginDir 'package.json')
    pluginTree = TreeHash $pluginDir
    lazyTree = if (Test-Path -LiteralPath $lazyDir) { TreeHash $lazyDir } else { '<missing>' }
    workbuddyVersion = PackageVersion (Join-Path $workbuddyDir 'package.json')
    workbuddyReceipt = if (Test-Path -LiteralPath (Join-Path $workbuddyDir 'dsh-host-compatibility.json')) { Sha (Join-Path $workbuddyDir 'dsh-host-compatibility.json') } else { '<missing>' }
    cred = Sha $credPath
    patch = Sha $patchPath
    profilePkg = Sha $profilePkgPath
    home = Stats $homeDir
    data = Stats $dataDir
    mainPids = (MainProcs).ProcessId -join ','
  }
  Log "before app=$($before.appVersion) asar=$($before.appAsar) plugin=$($before.pluginVersion) tree=$($before.pluginTree) workbuddy=$($before.workbuddyVersion) receipt=$($before.workbuddyReceipt)"
  Log "before main PIDs=$($before.mainPids); home files=$($before.home.Count) bytes=$($before.home.Bytes); data files=$($before.data.Count) bytes=$($before.data.Bytes)"
  Log "before cred=$($before.cred) patch=$($before.patch) profile-pkg=$($before.profilePkg)"
  if ($DryRun) {
    Log "DRY_RUN_OK would swap app -> $($sourcePkg.version), plugin -> $($candPluginPkg.version), sync $($syncPluginNames -join ', '), apply workbuddy 300k patch, relaunch"
    exit 0
  }
  $script:prodRunningBefore = ((MainProcs).Count -gt 0)
  # 2. stop prod
  Log 'step 1: stop target processes'
  & $node (Join-Path $PSScriptRoot 'portable-dev.mjs') stop --dir $ProdRoot --end-session 2>&1 | ForEach-Object { Log ("stop: " + $_) }
  if ($LASTEXITCODE -ne 0) {
    throw "portable stop failed exit=$LASTEXITCODE"
  }
  Log 'target fully stopped'
  # 3. backup & swap app
  if (Test-Path -LiteralPath $backup) { throw "backup exists: $backup" }
  New-Item -ItemType Directory -Path $backup -Force | Out-Null
  $appDir = Join-Path $ProdRoot 'app'
  $backupApp = Join-Path $backup 'app'
  Move-Item -LiteralPath $appDir -Destination $backupApp
  $movedOldApp = $true
  if ((Sha (Join-Path $backupApp 'resources\app.asar')) -ne $before.appAsar) { throw 'old app backup hash mismatch' }
  Copy-Item -LiteralPath $pluginDir -Destination (Join-Path $backup 'dsh-webops-plugin') -Recurse -Force
  Copy-Item -LiteralPath $profilePkgPath -Destination (Join-Path $backup 'profile-package.json') -Force
  Copy-Item -LiteralPath $patchPath -Destination (Join-Path $backup 'cordis.patch.yml') -Force
  $prodVendor = Join-Path $ProdRoot 'vendor'
  $backupVendorDir = Join-Path $backup 'vendor'
  $script:backedUpVendor = @{}
  $oldPluginTgz = Get-ChildItem -LiteralPath $prodVendor -File -Filter 'dsh-webops-plugin-*.tgz' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($oldPluginTgz) { Copy-Item -LiteralPath $oldPluginTgz.FullName -Destination $backup -Force }
  $backupPluginsDir = Join-Path $backup 'plugins'
  New-Item -ItemType Directory -Path $backupPluginsDir -Force | Out-Null
  foreach ($name in $syncPluginNames) {
    $prodSyncDir = Join-Path $profileDir "node_modules\$name"
    if (Test-Path -LiteralPath $prodSyncDir -PathType Container) {
      Copy-Item -LiteralPath $prodSyncDir -Destination (Join-Path $backupPluginsDir $name) -Recurse -Force
    }
  }
  if (Test-Path -LiteralPath $lazyDir -PathType Container) {
    Copy-Item -LiteralPath $lazyDir -Destination (Join-Path $backupPluginsDir 'dsh-lazy-tools') -Recurse -Force
  }
  if (Test-Path -LiteralPath $compatPath -PathType Leaf) {
    Copy-Item -LiteralPath $compatPath -Destination (Join-Path $backup 'compatibility.json') -Force
  }
  Log "backup complete at $backup"
  Log 'step 2: swap app'
  & $node -e "require('node:fs').cpSync(process.argv[1],process.argv[2],{recursive:true})" $SourceApp $appDir
  if ($LASTEXITCODE -ne 0) { throw "copy app failed exit=$LASTEXITCODE" }
  $swappedApp = $true
  $newAppPkg = Get-Content -LiteralPath (Join-Path $appDir 'resources\dsh\package.json') -Raw -Encoding utf8 | ConvertFrom-Json
  $newDesc = Get-Content -LiteralPath (Join-Path $appDir 'resources\dsh\desktop-runtime.json') -Raw -Encoding utf8 | ConvertFrom-Json
  $newAsar = Sha (Join-Path $appDir 'resources\app.asar')
  $newAppStats = Stats $appDir; $sourceStats = Stats $SourceApp
  Log "new app version=$($newAppPkg.version) runtime=$($newDesc.release.version) files=$($newAppStats.Count) sourceFiles=$($sourceStats.Count) asar=$newAsar"
  if ($newAppPkg.version -ne $sourcePkg.version -or $newDesc.release.version -ne $sourcePkg.version) { throw 'new app version mismatch' }
  if ($newAsar -ne $sourceAsar) { throw 'new app asar mismatch' }
  if ($newAppStats.Count -ne $sourceStats.Count) { throw "new app file count mismatch: $($newAppStats.Count) vs $($sourceStats.Count)" }
  # 4. swap webops plugin + vendor tgz（全部先同级 staging 再原子改名，vendor tgz 覆盖前先备份原版）
  Log 'step 3: replace dsh-webops-plugin'
  Assert-SafeChild $ProdRoot $pluginDir 'dsh-webops-plugin'
  Invoke-AtomicPluginSwap $candPlugin $pluginDir $candTree 'dsh-webops-plugin'
  $swappedPlugins += 'dsh-webops-plugin'
  $tgzName = Split-Path -Leaf $candTgz
  Backup-ProdVendorFile $tgzName
  Copy-Item -LiteralPath $candTgz -Destination (Join-Path $prodVendor $tgzName) -Force
  # lazy-tools sync：候选含 lazy-tools 且树有变化（含 prod 原本缺失）时补装；依赖字符串不一致则更新
  $lazyDepTgzName = $null
  if (Test-Path -LiteralPath $candLazy -PathType Container) {
    $candLazyTree = TreeHash $candLazy
    $candLazyPkg = Get-Content -LiteralPath (Join-Path $candLazy 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json
    $lazyDepTgzName = "dsh-lazy-tools-$($candLazyPkg.version).tgz"
    if ($candLazyTree -ne $before.lazyTree) {
      Invoke-AtomicPluginSwap $candLazy $lazyDir $candLazyTree 'dsh-lazy-tools'
      $swappedPlugins += 'dsh-lazy-tools'
      $lazyTgz = Get-ChildItem -LiteralPath $candVendor -File -Filter $lazyDepTgzName -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($lazyTgz) {
        Backup-ProdVendorFile $lazyTgz.Name
        Copy-Item -LiteralPath $lazyTgz.FullName -Destination (Join-Path $prodVendor $lazyTgz.Name) -Force
      }
      Log "synced dsh-lazy-tools tree=$candLazyTree tgz=$(if ($lazyTgz) { $lazyTgz.Name } else { '-' })"
    }
  }
  # 4.5 sync the preseeded third-party plugins from the accepted candidate
  Log ('step 3.5: sync third-party plugins: ' + ($syncPluginNames -join ', '))
  foreach ($name in $syncPluginNames) {
    $spec = $syncSpecs[$name]
    $prodSyncDir = Join-Path $profileDir "node_modules\$name"
    Invoke-AtomicPluginSwap $spec.candDir $prodSyncDir $spec.tree $name
    $swappedPlugins += $name
    $tgzLabel = '-'
    if ($spec.tgz) {
      $syncTgzLeaf = Split-Path -Leaf $spec.tgz
      Backup-ProdVendorFile $syncTgzLeaf
      Copy-Item -LiteralPath $spec.tgz -Destination (Join-Path $prodVendor $syncTgzLeaf) -Force
      $tgzLabel = $syncTgzLeaf
    }
    $afterSyncTree = TreeHash $prodSyncDir
    if ($afterSyncTree -ne $spec.tree) { throw "installed $name tree mismatch" }
    if ((PackageVersion (Join-Path $prodSyncDir 'package.json')) -ne $spec.version) { throw "installed $name version mismatch" }
    Log "synced $name version=$($spec.version) tree=$afterSyncTree tgz=$tgzLabel dep=$($spec.depSpec)"
  }
  # 5. update profile dependencies only when value actually differs（缺失的 dsh-lazy-tools 键也会补）
  $profileBefore = Get-Content -LiteralPath $profilePkgPath -Raw -Encoding utf8
  $profileBeforeText = $profileBefore
  $expectedWebopsDep = "file:../../../vendor/$tgzName"
  $profileObj = $profileBefore | ConvertFrom-Json
  if (-not $profileObj.dependencies) { throw 'profile package.json has no dependencies object' }
  $changedDeps = @()
  if ($profileObj.dependencies.'dsh-webops-plugin' -ne $expectedWebopsDep) { Add-Member -InputObject $profileObj.dependencies -NotePropertyName 'dsh-webops-plugin' -NotePropertyValue $expectedWebopsDep -Force; $changedDeps += 'dsh-webops-plugin' }
  if ($lazyDepTgzName -and (Test-Path -LiteralPath (Join-Path $candVendor $lazyDepTgzName) -PathType Leaf)) {
    $expectedLazyDep = "file:../../../vendor/$lazyDepTgzName"
    if ($profileObj.dependencies.'dsh-lazy-tools' -ne $expectedLazyDep) { Add-Member -InputObject $profileObj.dependencies -NotePropertyName 'dsh-lazy-tools' -NotePropertyValue $expectedLazyDep -Force; $changedDeps += 'dsh-lazy-tools' }
  }
  foreach ($name in $syncPluginNames) {
    $expectedSyncDep = $syncSpecs[$name].depSpec
    if ($profileObj.dependencies.$name -ne $expectedSyncDep) { Add-Member -InputObject $profileObj.dependencies -NotePropertyName $name -NotePropertyValue $expectedSyncDep -Force; $changedDeps += $name }
  }
  if ($changedDeps.Count -gt 0) {
    [IO.File]::WriteAllText($profilePkgPath, ($profileObj | ConvertTo-Json -Depth 100) + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
    Log "profile dependency updated: $($changedDeps -join ', ')"
  }
  $afterPluginTree = TreeHash $pluginDir
  $afterVendorTgz = Sha (Join-Path $prodVendor $tgzName)
  Log "after plugin version=$(PackageVersion (Join-Path $pluginDir 'package.json')) tree=$afterPluginTree vendor-tgz=$afterVendorTgz"
  if ($afterPluginTree -ne $candTree) { throw 'installed plugin tree mismatch' }
  if ($afterVendorTgz -ne (Sha $candTgz)) { throw 'installed vendor tgz mismatch' }
  # 5.5 write profile compatibility exemptions using the bundled host's own evaluator
  Log 'step 3.6: write compatibility exemptions'
  $compatTouched = $true
  $compatCode = @'
const fs=require("node:fs"), path=require("node:path");
(async()=>{
  const [appDir, profileDir, compatModulePath] = process.argv.slice(1);
  const m = await import(require("node:url").pathToFileURL(compatModulePath).href);
  const pkg = JSON.parse(fs.readFileSync(path.join(profileDir, "package.json"), "utf8"));
  const names = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles || []).filter(n => fs.existsSync(path.join(profileDir, "node_modules", n, "package.json")));
  const runtimeVersion = JSON.parse(fs.readFileSync(path.join(appDir, "resources", "dsh", "package.json"), "utf8")).version;
  const exemptions = await m.writeProfileExemptions({ appDir, profileDir, runtimeVersion, names });
  const compatPath = path.join(profileDir, "compatibility.json");
  if (Object.keys(exemptions).length === 0 && fs.existsSync(compatPath)) fs.rmSync(compatPath, { force: true });
  console.log("compatibility_exemptions=" + JSON.stringify(exemptions));
})().catch(e => { console.error(e); process.exit(1) });
'@
  $compatOut = & $node -e $compatCode (Join-Path $ProdRoot 'app') $profileDir (Join-Path $repo 'scripts\vendor-compatibility.mjs')
  if ($LASTEXITCODE -ne 0) { throw "write profile exemptions failed exit=$LASTEXITCODE" }
  Log ('compat: ' + ($compatOut -join ' '))
  # 6. apply WorkBuddy 300K patch
  Log 'step 4: ensure WorkBuddy 300K patch'
  if (-not (Test-Path -LiteralPath $workbuddyDir -PathType Container)) { throw "prod workbuddy dir missing: $workbuddyDir" }
  $candWorkbuddy = Join-Path $CandidateDir 'home\profiles\desktop\node_modules\dsh-connect-workbuddy'
  $prodWorkbuddyPkg = Get-Content -LiteralPath (Join-Path $workbuddyDir 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json
  if ($prodWorkbuddyPkg.name -ne 'dsh-connect-workbuddy') { throw "unexpected workbuddy package: $($prodWorkbuddyPkg.name)" }
  $candWorkbuddyPkgPath = Join-Path $candWorkbuddy 'package.json'
  if (Test-Path -LiteralPath $candWorkbuddyPkgPath -PathType Leaf) {
    $candWorkbuddyPkg = Get-Content -LiteralPath $candWorkbuddyPkgPath -Raw -Encoding utf8 | ConvertFrom-Json
    if ($candWorkbuddyPkg.version -ne $prodWorkbuddyPkg.version) {
      throw "WorkBuddy version drift: prod=$($prodWorkbuddyPkg.version) candidate=$($candWorkbuddyPkg.version); migrate/sync WorkBuddy before applying the 300K patch"
    }
  }
  $receiptPath = Join-Path $workbuddyDir 'dsh-host-compatibility.json'
  $candReceiptPath = Join-Path $candWorkbuddy 'dsh-host-compatibility.json'
  $candClientPath = Join-Path $candWorkbuddy 'lib\client.js'
  $prodClientPath = Join-Path $workbuddyDir 'lib\client.js'
  $candHostFiles = @(Get-ChildItem -LiteralPath (Join-Path $candWorkbuddy 'lib') -File -Filter 'host-heartbeat-*.js' -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch 'pre-context' })
  if ((Test-Path -LiteralPath $candClientPath) -and (Test-Path -LiteralPath $prodClientPath) -and (-not (Test-Path -LiteralPath $receiptPath)) -and (Test-Path -LiteralPath $candReceiptPath) -and ((Sha $prodClientPath) -eq (Sha $candClientPath)) -and ($candHostFiles.Count -eq 1)) {
    $prodHostPath = Join-Path $workbuddyDir ('lib\' + $candHostFiles[0].Name)
    if ((Test-Path -LiteralPath $prodHostPath) -and ((Sha $prodHostPath) -eq (Sha $candHostFiles[0].FullName))) {
      Copy-Item -LiteralPath $candReceiptPath -Destination $receiptPath -Force
      Log 'adopted existing patched WorkBuddy files; copied candidate receipt'
    }
  }
  $patchRun = & $node -e "import(require('node:url').pathToFileURL(process.argv[2]).href).then(m=>{console.log(JSON.stringify(m.applyWorkbuddyContext300k(process.argv[1])))})" $workbuddyDir $workbuddyPatch
  if ($LASTEXITCODE -ne 0) { throw "workbuddy patch failed exit=$LASTEXITCODE" }
  Log ("workbuddy patch: " + ($patchRun -join ' '))
  if (-not (Test-Path -LiteralPath $receiptPath -PathType Leaf)) { throw 'workbuddy receipt missing after patch' }
  $receipt = Get-Content -LiteralPath $receiptPath -Raw -Encoding utf8 | ConvertFrom-Json
  if ($receipt.uiPatch -ne 'workbuddy-context-300k-v1') { throw "workbuddy receipt wrong: $($receipt.uiPatch)" }
  if (Test-Path -LiteralPath $candReceiptPath -PathType Leaf) {
    $candReceipt = Get-Content -LiteralPath $candReceiptPath -Raw -Encoding utf8 | ConvertFrom-Json
    if ($receipt.uiOriginalSha256 -ne $candReceipt.uiOriginalSha256 -or $receipt.uiAdaptedSha256 -ne $candReceipt.uiAdaptedSha256) { throw 'workbuddy receipt mismatch with candidate' }
  }
  if (Test-Path -LiteralPath (Join-Path $candWorkbuddy 'lib\client.js') -PathType Leaf) {
    if ((Sha (Join-Path $workbuddyDir 'lib\client.js')) -ne (Sha (Join-Path $candWorkbuddy 'lib\client.js'))) { throw 'patched workbuddy client differs from candidate' }
  }
  Log "workbuddy version=$($prodWorkbuddyPkg.version) receipt-uiPatch=$($receipt.uiPatch) adapted=$($receipt.uiAdaptedSha256) changed=$($swappedPlugins -join ',')"
  # sanitize forbidden data changes
  $credAfter = Sha $credPath; $patchAfter = Sha $patchPath; $profileAfter = Sha $profilePkgPath
  if ($credAfter -ne $before.cred) { throw '.credentials.yaml changed' }
  if ($patchAfter -ne $before.patch) { throw 'cordis.patch.yml changed' }
  if ($profileAfter -ne $before.profilePkg) {
    $pNew = (Get-Content -LiteralPath $profilePkgPath -Raw -Encoding utf8 | ConvertFrom-Json)
    $pOld = ($profileBeforeText | ConvertFrom-Json)
    $strip = { param($o) $c = ($o | ConvertTo-Json -Depth 100 | ConvertFrom-Json); $c.PSObject.Properties.Remove('dependencies') | Out-Null; $c | ConvertTo-Json -Depth 100 -Compress }
    if ((& $strip $pNew) -ne (& $strip $pOld)) { throw 'profile package.json changed outside dependencies' }
    foreach ($prop in $pNew.dependencies.PSObject.Properties) {
      if ($pOld.dependencies.$($prop.Name) -ne $prop.Value) {
        if ((@('dsh-webops-plugin','dsh-lazy-tools') + $syncPluginNames) -notcontains $prop.Name) { throw "unexpected profile dependency change: $($prop.Name)" }
      }
    }
    $oldNames = @($pOld.dependencies.PSObject.Properties.Name); $newNames = @($pNew.dependencies.PSObject.Properties.Name)
    $removedKeys = @($oldNames | Where-Object { $newNames -notcontains $_ })
    $addedKeys = @($newNames | Where-Object { $oldNames -notcontains $_ })
    if ($removedKeys.Count -gt 0 -or @($addedKeys | Where-Object { $_ -ne 'dsh-lazy-tools' }).Count -gt 0) { throw "profile dependency key set changed unexpectedly (removed=$($removedKeys -join ','), added=$($addedKeys -join ','))" }
  }
  # 7. relaunch + verify
  Log 'step 5: launch target instance'
  LaunchProd
  $script:launchedProdByUpdater = $true
  $ready = $false
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 1
    $m = MainProcs
    $hp = @(Get-CimInstance Win32_Process -Filter "Name = 'DeepSeek Harness.exe'" | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $exe) -and $_.CommandLine -and ($_.CommandLine -match 'dsh-desktop-host') })
    if ($m.Count -eq 1 -and $hp.Count -ge 1) {
      if ($CdpPort -le 0) { $ready = $true; break }
      try { $pages = Invoke-RestMethod -Uri "http://127.0.0.1:$CdpPort/json/list" -TimeoutSec 2 -ErrorAction Stop; if ($pages) { $ready = $true; Log "CDP port $CdpPort ready targets=$(@($pages).Count)"; break } } catch { }
    }
  }
  $fm = MainProcs; $fh = @(Get-CimInstance Win32_Process -Filter "Name = 'DeepSeek Harness.exe'" | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $exe) -and $_.CommandLine -and ($_.CommandLine -match 'dsh-desktop-host') })
  Log "after launch main PIDs=$($fm.ProcessId -join ',') host PIDs=$($fh.ProcessId -join ',') instance procs=$((InstanceProcs).Count)"
  if (-not $ready) { throw 'target instance did not become ready' }
  Start-Sleep -Seconds 3
  $gp = Get-Process -Id $fm[0].ProcessId -ErrorAction SilentlyContinue
  if ($gp) { Log "ready main PID=$($gp.Id) title=[$($gp.MainWindowTitle)] start=$($gp.StartTime.ToString('yyyy-MM-dd HH:mm:ss'))" }
  if ((Sha $credPath) -ne $before.cred) { throw '.credentials.yaml changed after launch' }
  if ((Sha $patchPath) -ne $before.patch) { throw 'cordis.patch.yml changed after launch' }
  Log "final home files=$((Stats $homeDir).Count) bytes=$((Stats $homeDir).Bytes); data files=$((Stats $dataDir).Count) bytes=$((Stats $dataDir).Bytes) cred=$(Sha $credPath) patch=$(Sha $patchPath)"
  Log 'UPDATE_OK'
  exit 0
} catch {
  Log "ERROR: $($_.Exception.Message)"
  try {
    $canRollback = ($movedOldApp -or $swappedApp -or $swappedPlugins.Count -gt 0 -or $compatTouched)
    if ($canRollback) {
      $beforePidList = @()
      if ($null -ne $before -and $before.mainPids) { $beforePidList = @("$($before.mainPids)".Split(',') | Where-Object { $_ -ne '' } | ForEach-Object { [int]$_ }) }
      # 先停掉本次更新新拉起的主进程（更新前未运行而现在出现的也算），身份须已核验 ExecutablePath 与创建时间。
      $currentMains = @(MainProcs)
      $toStopMains = @($currentMains | Where-Object {
        $pidInt = [int]$_.ProcessId
        ($beforePidList -notcontains $pidInt) -and ($script:launchedProdByUpdater -or -not $script:prodRunningBefore)
      })
      foreach ($proc in $toStopMains) {
        $id = [int]$proc.ProcessId
        $live = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
        if ($live -and $live.ExecutablePath -and ($live.ExecutablePath -ieq $exe) -and $live.CreationDate -and ([DateTimeOffset]$live.CreationDate -eq [DateTimeOffset]$proc.CreationDate)) {
          Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
          Log "ROLLBACK stopped updater-launched main PID=$id"
        }
      }
      if ($script:launchedProdByUpdater) {
        foreach ($ip in @(InstanceProcs)) {
          $ipid = [int]$ip.ProcessId
          if ($beforePidList -contains $ipid) { continue }
          $live = Get-CimInstance Win32_Process -Filter "ProcessId=$ipid" -ErrorAction SilentlyContinue
          if ($live -and $live.ExecutablePath -and ($live.ExecutablePath -ieq $ip.ExecutablePath)) { Stop-Process -Id $ipid -Force -ErrorAction SilentlyContinue }
        }
      }
      for ($w = 0; $w -lt 30 -and (MainProcs).Count -gt 0; $w++) { Start-Sleep -Milliseconds 500 }
    }
    if ($canRollback -and (MainProcs).Count -eq 0) {
      if ($movedOldApp -and (Test-Path -LiteralPath (Join-Path $backup 'app'))) {
        $appDir = Join-Path $ProdRoot 'app'
        if ((Test-Path -LiteralPath $appDir) -and $swappedApp) {
          Assert-SafeChild $ProdRoot $appDir 'app'
          & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true,maxRetries:5,retryDelay:300})" $appDir
        }
        Move-Item -LiteralPath (Join-Path $backup 'app') -Destination $appDir
        Log 'ROLLBACK app restored'
      }
      if ($swappedPlugins -contains 'dsh-webops-plugin') {
        $pluginDir = Join-Path $ProdRoot 'home\profiles\desktop\node_modules\dsh-webops-plugin'
        $bkPlugin = Join-Path $backup 'dsh-webops-plugin'
        if (Test-Path -LiteralPath $bkPlugin -PathType Container) {
          if (Test-Path -LiteralPath $pluginDir) { Assert-SafeChild $ProdRoot $pluginDir 'dsh-webops-plugin'; & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true,maxRetries:5,retryDelay:300})" $pluginDir }
          Copy-Item -LiteralPath $bkPlugin -Destination $pluginDir -Recurse -Force
          Log 'ROLLBACK webops plugin restored'
        }
      }
      if ($swappedPlugins -contains 'dsh-lazy-tools') {
        $bkLazy = Join-Path $backup 'plugins\dsh-lazy-tools'
        $lazyNow = Join-Path $ProdRoot 'home\profiles\desktop\node_modules\dsh-lazy-tools'
        if (Test-Path -LiteralPath $lazyNow) { Assert-SafeChild $ProdRoot $lazyNow 'dsh-lazy-tools'; & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true,maxRetries:5,retryDelay:300})" $lazyNow }
        if (Test-Path -LiteralPath $bkLazy -PathType Container) {
          Copy-Item -LiteralPath $bkLazy -Destination $lazyNow -Recurse -Force
          Log 'ROLLBACK dsh-lazy-tools restored'
        } else {
          Log 'ROLLBACK dsh-lazy-tools newly-added copy removed (was absent before update)'
        }
      }
      foreach ($name in $syncPluginNames) {
        if ($swappedPlugins -contains $name) {
          $bkSync = Join-Path $backup "plugins\$name"
          $syncNow = Join-Path $ProdRoot "home\profiles\desktop\node_modules\$name"
          if (Test-Path -LiteralPath $syncNow) { Assert-SafeChild $ProdRoot $syncNow $name; & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true,maxRetries:5,retryDelay:300})" $syncNow }
          if (Test-Path -LiteralPath $bkSync -PathType Container) {
            Copy-Item -LiteralPath $bkSync -Destination $syncNow -Recurse -Force
            Log "ROLLBACK $name restored"
          } else {
            Log "ROLLBACK $name newly-added copy removed (was absent before update)"
          }
        }
      }
      if ($compatTouched) {
        $compatNow = Join-Path $ProdRoot 'home\profiles\desktop\compatibility.json'
        $bkCompat = Join-Path $backup 'compatibility.json'
        if (Test-Path -LiteralPath $bkCompat) { Copy-Item -LiteralPath $bkCompat -Destination $compatNow -Force }
        elseif (Test-Path -LiteralPath $compatNow) { Remove-Item -LiteralPath $compatNow -Force }
        Log 'ROLLBACK compatibility.json restored'
      }
      if (Test-Path -LiteralPath (Join-Path $ProdRoot 'home\profiles\desktop\package.json')) {
        $bkProfile = Join-Path $backup 'profile-package.json'
        if (Test-Path -LiteralPath $bkProfile) { Copy-Item -LiteralPath $bkProfile -Destination (Join-Path $ProdRoot 'home\profiles\desktop\package.json') -Force }
      }
      # vendor/*.tgz 回滚：原本存在的从 backup\vendor 还原原版，原本不存在的删掉本次拷入的文件，保证与 node_modules 一致。
      $prodVendorNow = Join-Path $ProdRoot 'vendor'
      $backupVendorNow = Join-Path $backup 'vendor'
      foreach ($key in @($script:backedUpVendor.Keys)) {
        $entry = $script:backedUpVendor[$key]
        $dstTgz = Join-Path $prodVendorNow $entry.name
        if ($entry.existed) {
          $bkTgz = Join-Path $backupVendorNow $entry.name
          if (Test-Path -LiteralPath $bkTgz -PathType Leaf) { Copy-Item -LiteralPath $bkTgz -Destination $dstTgz -Force }
          else { throw "vendor backup missing during rollback: $bkTgz" }
        } elseif (Test-Path -LiteralPath $dstTgz -PathType Leaf) {
          Remove-Item -LiteralPath $dstTgz -Force
        }
      }
      if ($script:backedUpVendor.Count -gt 0) { Log "ROLLBACK vendor tgz restored ($($script:backedUpVendor.Count) entries)" }
      # 按「更新前是否在运行 / 本次是否已拉起过」决定是否重启恢复运行。
      if ((Test-Path -LiteralPath $exe -PathType Leaf) -and ($script:prodRunningBefore -or $script:launchedProdByUpdater)) {
        LaunchProd; Log 'ROLLBACK relaunch requested'
      } else {
        Log 'ROLLBACK left instance stopped (was not running before update)'
      }
    } elseif ($canRollback) {
      Log "ROLLBACK SKIPPED restore: main procs still running ($((MainProcs).ProcessId -join ','))"
    } elseif ($script:prodRunningBefore -and (MainProcs).Count -eq 0 -and (Test-Path -LiteralPath $exe -PathType Leaf)) {
      # 停服后、替换前即失败：原本在运行的实例恢复拉起。
      LaunchProd; Log 'ROLLBACK relaunch after pre-swap failure'
    }
  } catch { Log "ROLLBACK_ERROR: $($_.Exception.Message)" }
  exit 1
}
