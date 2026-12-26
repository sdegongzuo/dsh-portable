param(
  [string]$SourceApp = 'D:\dev\cli\deepseek-harness\apps\desktop\.desktop-build\targets\win-x64\unsigned-artifacts\win-unpacked',
  [string]$CandidateDir = '',
  [string]$ProdRoot = 'D:\app\dsh',
  [string]$LogRoot = 'D:\dsh-build',
  [string]$Label = 'prod',
  [int]$CdpPort = 0,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$repo = 'D:\dev\cli\dsh-portable'
$node = 'D:\app\nvm4w\nodejs\node.exe'
$python = 'D:\app\Python\Python311\python.exe'
$workbuddyPatch = Join-Path $repo 'scripts\workbuddy-context-300k.mjs'
# 随包升级的预置第三方插件；用户自定义 link: 插件不在列表里，永远保留。
$syncPluginNames = @('dsh-context', 'dsh-better-sidebar', 'dsh-connect-workbuddy', 'dsh-auto-memory', 'meow-memory', 'dsh-windows-mcp')
$exe = Join-Path $ProdRoot 'app\DeepSeek Harness.exe'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$log = Join-Path $LogRoot "$Label-update-$stamp.log"
$backup = Join-Path $LogRoot "backup-$Label-$stamp"
foreach ($k in @('DSH_HOME','ELECTRON_RUN_AS_NODE','NODE_OPTIONS')) { Remove-Item ("Env:" + $k) -ErrorAction SilentlyContinue }
Get-ChildItem Env: | Where-Object { $_.Name -like 'DSH_*' -or $_.Name -like 'ELECTRON_*' } | ForEach-Object { Remove-Item ("Env:" + $_.Name) -ErrorAction SilentlyContinue }
$env:PATH = 'D:\app\nvm4w\nodejs;D:\app\Python\Python311;D:\APP\PowerShell-7.7.0-win-x64;' + $env:PATH
$env:CODEBUDDY_SAFE_DELETE_ENABLED = '0'
function Log([string]$m) { $line = '[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss'), $m; if ($DryRun) { Write-Output $line } else { Add-Content -LiteralPath $log -Value $line -Encoding utf8 } }
function Sha([string]$p) { if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { return '<missing>' }; (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant() }
function Stats([string]$dir) { if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return [pscustomobject]@{ Count = -1; Bytes = [int64]0 } }; $files = @(Get-ChildItem -LiteralPath $dir -Recurse -File -Force -ErrorAction SilentlyContinue); $sum = ($files | Measure-Object -Property Length -Sum).Sum; [pscustomobject]@{ Count = $files.Count; Bytes = [int64]($sum ?? 0) } }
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
function MainProcs { @(Get-CimInstance Win32_Process -Filter "Name = 'DeepSeek Harness.exe'" | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $exe) -and $_.CommandLine -and -not ($_.CommandLine -match '--type=|--expose-internals|--user-data-dir=|runner\.js|dsh-ptc-runtime-node') }) }
function InstanceProcs { @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($ProdRoot, [StringComparison]::OrdinalIgnoreCase) }) }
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
  $rr = (Resolve-Path -LiteralPath $root).Path
  $rt = (Resolve-Path -LiteralPath $target).Path
  if (-not $rt.StartsWith($rr + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or (Split-Path $rt -Leaf) -ine $leaf) { throw "unsafe target path: $rt" }
}

$swappedApp = $false
$movedOldApp = $false
$swappedPlugins = @()
$priorProfilePkg = $null
$compatTouched = $false
try {
  if (-not $DryRun -and (Test-Path -LiteralPath $log)) { throw "log already exists: $log" }
  Log "update started flavor=$Label target=$ProdRoot source=$SourceApp candidate=[$CandidateDir] dryRun=$DryRun"
  # 1. safety: never stop/swap the instance hosting this process
  if (-not $DryRun) {
    $cur = $PID
    for ($i = 0; $i -lt 30; $i++) {
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$cur" -ErrorAction SilentlyContinue
      if (-not $p) { break }
      if ($p.ExecutablePath -and $p.ExecutablePath.StartsWith($ProdRoot, [StringComparison]::OrdinalIgnoreCase)) { throw "refuse: updater is running inside target instance $ProdRoot; run from an independent terminal" }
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
  # 2. stop prod
  Log 'step 1: stop target processes'
  $ptc = @(Get-CimInstance Win32_Process -Filter "Name = 'DeepSeek Harness.exe'" | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $exe) -and $_.CommandLine -and ($_.CommandLine -match 'dsh-ptc-runtime-node') })
  foreach ($p in $ptc) { Log "stop ptc child PID=$($p.ProcessId)"; Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  if ($ptc.Count -gt 0) { Start-Sleep -Seconds 2 }
  & $python (Join-Path $repo 'scripts\graceful-stop-dsh-instance.py') $exe --end-session 2>&1 | ForEach-Object { Log ("stop: " + $_) }
  $stopCode = $LASTEXITCODE
  Log "graceful-stop exit=$stopCode"
  if ($stopCode -ne 0) { throw "graceful-stop failed exit=$stopCode" }
  for ($i = 0; $i -lt 45; $i++) { if ((InstanceProcs).Count -eq 0) { break }; Start-Sleep -Seconds 1 }
  $left = InstanceProcs
  if ($left.Count -gt 0) {
    Log ("leftover instance processes: " + (($left | ForEach-Object { "$($_.ProcessId):$($_.Name)" }) -join ', ') + "; stopping them")
    foreach ($p in $left) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 3
    $left = InstanceProcs
  }
  if ($left.Count -gt 0) { throw 'target processes still alive' }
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
  # 4. swap webops plugin + vendor tgz
  Log 'step 3: replace dsh-webops-plugin'
  Assert-SafeChild $ProdRoot $pluginDir 'dsh-webops-plugin'
  $swappedPlugins += 'dsh-webops-plugin'
  & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true,maxRetries:5,retryDelay:300})" $pluginDir
  if ($LASTEXITCODE -ne 0) { throw "remove old plugin failed exit=$LASTEXITCODE" }
  & $node -e "require('node:fs').cpSync(process.argv[1],process.argv[2],{recursive:true})" $candPlugin $pluginDir
  if ($LASTEXITCODE -ne 0) { throw "copy candidate plugin failed exit=$LASTEXITCODE" }
  $tgzName = Split-Path -Leaf $candTgz
  Copy-Item -LiteralPath $candTgz -Destination (Join-Path $prodVendor $tgzName) -Force
  # optional lazy-tools sync if candidate differs
  if (Test-Path -LiteralPath $candLazy -PathType Container) {
    $candLazyTree = TreeHash $candLazy
    if ($candLazyTree -ne $before.lazyTree -and (Test-Path -LiteralPath $lazyDir)) {
      Assert-SafeChild $ProdRoot $lazyDir 'dsh-lazy-tools'
      $candLazyPkg = Get-Content -LiteralPath (Join-Path $candLazy 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json
      $lazyTgz = Get-ChildItem -LiteralPath $candVendor -File -Filter "dsh-lazy-tools-$($candLazyPkg.version).tgz" -ErrorAction SilentlyContinue | Select-Object -First 1
      Assert-SafeChild $ProdRoot $lazyDir 'dsh-lazy-tools'
      $swappedPlugins += 'dsh-lazy-tools'
      & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true,maxRetries:5,retryDelay:300})" $lazyDir
      if ($LASTEXITCODE -ne 0) { throw 'remove old lazy-tools failed' }
      & $node -e "require('node:fs').cpSync(process.argv[1],process.argv[2],{recursive:true})" $candLazy $lazyDir
      if ($LASTEXITCODE -ne 0) { throw 'copy candidate lazy-tools failed' }
      if ($lazyTgz) { Copy-Item -LiteralPath $lazyTgz.FullName -Destination (Join-Path $prodVendor $lazyTgz.Name) -Force }
      Log "synced dsh-lazy-tools tree=$candLazyTree tgz=$($lazyTgz.Name)"
    }
  }
  # 4.5 sync the preseeded third-party plugins from the accepted candidate
  Log ('step 3.5: sync third-party plugins: ' + ($syncPluginNames -join ', '))
  foreach ($name in $syncPluginNames) {
    $spec = $syncSpecs[$name]
    $prodSyncDir = Join-Path $profileDir "node_modules\$name"
    Assert-SafeChild $ProdRoot $prodSyncDir $name
    $swappedPlugins += $name
    & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true,maxRetries:5,retryDelay:300})" $prodSyncDir
    if ($LASTEXITCODE -ne 0) { throw "remove old $name failed exit=$LASTEXITCODE" }
    & $node -e "require('node:fs').cpSync(process.argv[1],process.argv[2],{recursive:true})" $spec.candDir $prodSyncDir
    if ($LASTEXITCODE -ne 0) { throw "copy candidate $name failed exit=$LASTEXITCODE" }
    $tgzLabel = '-'
    if ($spec.tgz) {
      Copy-Item -LiteralPath $spec.tgz -Destination (Join-Path $prodVendor (Split-Path -Leaf $spec.tgz)) -Force
      $tgzLabel = Split-Path -Leaf $spec.tgz
    }
    $afterSyncTree = TreeHash $prodSyncDir
    if ($afterSyncTree -ne $spec.tree) { throw "installed $name tree mismatch" }
    if ((PackageVersion (Join-Path $prodSyncDir 'package.json')) -ne $spec.version) { throw "installed $name version mismatch" }
    Log "synced $name version=$($spec.version) tree=$afterSyncTree tgz=$tgzLabel dep=$($spec.depSpec)"
  }
  # 5. update profile dependency key only if filename/version actually changed
  $profileBefore = Get-Content -LiteralPath $profilePkgPath -Raw -Encoding utf8
  $profileBeforeText = $profileBefore
  $expectedWebopsDep = "file:../../../vendor/$tgzName"
  $profileObj = $profileBefore | ConvertFrom-Json
  $changedDeps = @()
  if ($profileObj.dependencies.'dsh-webops-plugin' -ne $expectedWebopsDep) { $profileObj.dependencies.'dsh-webops-plugin' = $expectedWebopsDep; $changedDeps += 'dsh-webops-plugin' }
  if ($swappedPlugins -contains 'dsh-lazy-tools') {
    $candLazyPkg2 = Get-Content -LiteralPath (Join-Path $candLazy 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json
    $lazyTgzName = "dsh-lazy-tools-$($candLazyPkg2.version).tgz"
    $expectedLazyDep = "file:../../../vendor/$lazyTgzName"
    if ($profileObj.dependencies.'dsh-lazy-tools' -and $profileObj.dependencies.'dsh-lazy-tools' -ne $expectedLazyDep) { $profileObj.dependencies.'dsh-lazy-tools' = $expectedLazyDep; $changedDeps += 'dsh-lazy-tools' }
  }
  foreach ($name in $syncPluginNames) {
    $expectedSyncDep = $syncSpecs[$name].depSpec
    if ($profileObj.dependencies.$name -ne $expectedSyncDep) { $profileObj.dependencies.$name = $expectedSyncDep; $changedDeps += $name }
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
  const [appDir, profileDir] = process.argv.slice(1);
  const m = await import("file:///D:/dev/cli/dsh-portable/scripts/vendor-compatibility.mjs");
  const pkg = JSON.parse(fs.readFileSync(path.join(profileDir, "package.json"), "utf8"));
  const names = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles || []).filter(n => fs.existsSync(path.join(profileDir, "node_modules", n, "package.json")));
  const runtimeVersion = JSON.parse(fs.readFileSync(path.join(appDir, "resources", "dsh", "package.json"), "utf8")).version;
  const exemptions = await m.writeProfileExemptions({ appDir, profileDir, runtimeVersion, names });
  const compatPath = path.join(profileDir, "compatibility.json");
  if (Object.keys(exemptions).length === 0 && fs.existsSync(compatPath)) fs.rmSync(compatPath, { force: true });
  console.log("compatibility_exemptions=" + JSON.stringify(exemptions));
})().catch(e => { console.error(e); process.exit(1) });
'@
  $compatOut = & $node -e $compatCode (Join-Path $ProdRoot 'app') $profileDir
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
  $patchRun = & $node -e "import('file:///D:/dev/cli/dsh-portable/scripts/workbuddy-context-300k.mjs').then(m=>{console.log(JSON.stringify(m.applyWorkbuddyContext300k(process.argv[1])))})" $workbuddyDir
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
    if (($oldNames -join '|') -ne ($newNames -join '|')) { throw 'profile dependency key set changed' }
  }
  # 7. relaunch + verify
  Log 'step 5: launch target instance'
  LaunchProd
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
    if ((MainProcs).Count -eq 0) {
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
        if (Test-Path -LiteralPath $bkPlugin) {
          if (Test-Path -LiteralPath $pluginDir) { Assert-SafeChild $ProdRoot $pluginDir 'dsh-webops-plugin'; & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true,maxRetries:5,retryDelay:300})" $pluginDir }
          Copy-Item -LiteralPath $bkPlugin -Destination $pluginDir -Recurse -Force
          Log 'ROLLBACK webops plugin restored'
        }
      }
      if ($swappedPlugins -contains 'dsh-lazy-tools') {
        $bkLazy = Join-Path $backup 'plugins\dsh-lazy-tools'
        if (Test-Path -LiteralPath $bkLazy) {
          $lazyNow = Join-Path $ProdRoot 'home\profiles\desktop\node_modules\dsh-lazy-tools'
          if (Test-Path -LiteralPath $lazyNow) { Assert-SafeChild $ProdRoot $lazyNow 'dsh-lazy-tools'; & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true,maxRetries:5,retryDelay:300})" $lazyNow }
          Copy-Item -LiteralPath $bkLazy -Destination $lazyNow -Recurse -Force
          Log 'ROLLBACK dsh-lazy-tools restored'
        }
      }
      foreach ($name in $syncPluginNames) {
        if ($swappedPlugins -contains $name) {
          $bkSync = Join-Path $backup "plugins\$name"
          $syncNow = Join-Path $ProdRoot "home\profiles\desktop\node_modules\$name"
          if (Test-Path -LiteralPath $bkSync) {
            if (Test-Path -LiteralPath $syncNow) { Assert-SafeChild $ProdRoot $syncNow $name; & $node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true,maxRetries:5,retryDelay:300})" $syncNow }
            Copy-Item -LiteralPath $bkSync -Destination $syncNow -Recurse -Force
            Log "ROLLBACK $name restored"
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
      if (Test-Path -LiteralPath $exe -PathType Leaf) { LaunchProd; Log 'ROLLBACK relaunch requested' }
    }
  } catch { Log "ROLLBACK_ERROR: $($_.Exception.Message)" }
  exit 1
}
