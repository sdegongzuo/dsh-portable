/**
 * 更新脚本、PowerShell 回退与进程树安全、tar/本地构建还原等运维安全回归。
 * 全部使用临时目录、合成 fixture 或本测试自己 spawn 的 node 进程；绝不触碰真实 D:\app\dsh 与 portable-test 实例。
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error 独立脚本没有声明文件。
import { nativeStop } from '../scripts/stop-portable.mjs'
// @ts-expect-error 独立脚本没有声明文件。
import { resolvePowerShellExecutable, resolvePythonExecutable } from '../scripts/portable-process.mjs'
// @ts-expect-error 独立脚本没有声明文件。
import { buildRebuiltAsarUnpack, removeRebuildLibDir } from '../scripts/assemble-rebuilt-test-app.mjs'

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)))
const WIN_PS = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const HAS_WIN_PS = existsSync(WIN_PS)

const tempDirs: string[] = []
const tempDir = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(d); return d }
afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!
    try { rmSync(d, { recursive: true, force: true }) } catch { /* junction/句柄清理容错 */ }
  }
})

function runPs(exe: string, script: string, args: string[] = [], env: Record<string, string | undefined> = {}, timeoutMs = 90_000) {
  const r = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: timeoutMs, env: { ...process.env, ...env },
  })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error }
}

/* ---------- B. PowerShell 与 Python 解析 ---------- */

describe('PowerShell 与 Python 可执行文件解析', () => {
  it('pwsh 可用时优先 pwsh；缺失时回退 SystemRoot 的 Windows PowerShell；再退 PATH powershell', () => {
    const ok = resolvePowerShellExecutable({
      spawnSyncImpl: () => ({ error: undefined, status: 0 }),
      existsSyncImpl: () => false,
      env: { SystemRoot: 'C:\\Windows' },
    })
    expect(ok).toBe('pwsh.exe')

    const fall = resolvePowerShellExecutable({
      spawnSyncImpl: () => ({ error: new Error('ENOENT'), status: null }),
      existsSyncImpl: (p: string) => p.includes('System32'),
      env: { SystemRoot: 'D:\\CustomWin' },
    })
    expect(fall).toBe(join('D:\\CustomWin', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))

    const noSystem = resolvePowerShellExecutable({
      spawnSyncImpl: () => ({ error: new Error('ENOENT'), status: null }),
      existsSyncImpl: () => false,
      env: {},
    })
    expect(noSystem).toBe('powershell.exe')
  })

  it('Python 解析顺序：PYTHON > PATH python > py -3，失败给出 PYTHON 指引', () => {
    const calls: string[] = []
    const viaPy = resolvePythonExecutable({
      spawnSyncImpl: (cmd: string, args: string[]) => {
        calls.push(cmd + ' ' + args.join(' '))
        return { status: cmd === 'py.exe' ? 0 : 1, error: undefined }
      },
      env: {},
    })
    expect(viaPy).toEqual({ command: 'py.exe', prefixArgs: ['-3'] })
    expect(calls).toEqual(['python --version', 'python.exe --version', 'py.exe -3 --version'])

    const viaEnv = resolvePythonExecutable({
      spawnSyncImpl: () => ({ status: 0, error: undefined }),
      env: { PYTHON: 'D:\\py\\python.exe' },
    })
    expect(viaEnv).toEqual({ command: 'D:\\py\\python.exe', prefixArgs: [] })

    expect(() => resolvePythonExecutable({ spawnSyncImpl: () => ({ status: 1 }), env: { PYTHON: 'bad' } })).toThrow(/PYTHON/)
    expect(() => resolvePythonExecutable({ spawnSyncImpl: () => ({ status: 1 }), env: {} })).toThrow(/PYTHON/)
  })
})

/* ---------- B. nativeStop 的 PS5.1 兼容与进程树强杀（仅本测试自起 node 进程） ---------- */

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH' }
}
async function waitDead(pid: number, ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true
    await new Promise(r => setTimeout(r, 100))
  }
  return !processAlive(pid)
}
function processCreatedMs(pid: number): number {
  const cmd = `([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`
  const r = spawnSync(WIN_PS, ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) throw Error('查询进程创建时间失败：' + r.stderr)
  return Number(r.stdout.trim())
}
function processImagePath(pid: number): string {
  const cmd = `(Get-Process -Id ${pid} -ErrorAction Stop).Path`
  const r = spawnSync(WIN_PS, ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) throw Error('查询进程映像路径失败：' + r.stderr)
  return r.stdout.trim()
}

describe.runIf(process.platform === 'win32' && HAS_WIN_PS)('nativeStop 在 Windows PowerShell 5.1 下的安全行为', () => {
  it('force 强杀脚本可被 PS5.1 解析，PID 不存在时干净返回 False', () => {
    const r = nativeStop({ pid: 99_999_991, exePath: join('C:\\nowhere', 'DeepSeek Harness.exe'), createdAt: 1 }, true, { powerShell: WIN_PS })
    expect(r).toBe(false)
  })

  it('创建时间不符拒绝强杀；匹配时连同子进程树强杀而不动无关进程', { timeout: 60_000 }, async () => {
    const parentCode = [
      "const {spawn}=require('node:child_process')",
      "const c=spawn(process.execPath,['-e','setInterval(()=>{},60000)'],{stdio:'ignore'})",
      "console.log(JSON.stringify({self:process.pid,grand:c.pid}))",
      "setInterval(()=>{},60000)",
    ].join(';')
    const decoy = spawn(process.execPath, ['-e', 'setInterval(()=>{},60000)'], { stdio: 'ignore', windowsHide: true })
    const parent = spawn(process.execPath, ['-e', parentCode], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    let grandPid = 0
    try {
      const info = await new Promise<{ self: number, grand: number }>((resolveInfo, rejectInfo) => {
        let buf = ''
        const timer = setTimeout(() => rejectInfo(new Error('等待子进程 PID 输出超时')), 15_000)
        parent.stdout!.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8')
          const nl = buf.indexOf('\n')
          if (nl !== -1) { clearTimeout(timer); resolveInfo(JSON.parse(buf.slice(0, nl))) }
        })
        parent.on('exit', code => { clearTimeout(timer); rejectInfo(new Error('父进程提前退出 ' + code)) })
      })
      grandPid = info.grand
      expect(info.self).toBe(parent.pid)
      expect(processAlive(info.grand)).toBe(true)
      // 用与 nativeShell 内部一致的 Get-Process.Path（不做 realpath 目录联接解析），模拟 listProcesses 的 ExecutablePath
      const exePath = processImagePath(info.self)
      const createdAt = processCreatedMs(info.self)

      // 反向验证：创建时间错 5 秒，身份核验拒绝操作，父子进程都活着
      expect(() => nativeStop({ pid: info.self, exePath, createdAt: createdAt + 5000 }, true, { powerShell: WIN_PS })).toThrow(/身份已变化|退出请求失败/u)
      expect(processAlive(info.self)).toBe(true)
      expect(processAlive(grandPid)).toBe(true)

      // 正确身份：强杀主进程 + 其 node 孙进程，无关 decoy 不受影响
      expect(nativeStop({ pid: info.self, exePath, createdAt }, true, { powerShell: WIN_PS })).toBe(true)
      expect(await waitDead(info.self)).toBe(true)
      expect(await waitDead(grandPid)).toBe(true)
      expect(processAlive(decoy.pid!)).toBe(true)
    } finally {
      for (const p of [parent, decoy]) { try { if (p.exitCode === null) p.kill('SIGKILL') } catch {} }
      if (grandPid) { try { process.kill(grandPid, 'SIGKILL') } catch {} }
    }
  })

  it('local-multi-instance listProcesses 在 PATH 无 pwsh 时回退 5.1 并正常返回 JSON 进程数组', { timeout: 60_000 }, async () => {
    const emptyBin = tempDir('no-pwsh-bin-')
    const rootDir = tempDir('list-procs-root-')
    const script = [
      `import { listProcesses } from ${JSON.stringify(pathToFileURL(join(REPO, 'scripts/local-multi-instance-lib.mjs')).href)};`,
      'const scoped = listProcesses(process.argv[1]);',
      'const all = listProcesses();',
      'console.log(JSON.stringify({ scopedLen: scoped.length, allIsArr: Array.isArray(all), allCount: all.length, sampleOk: all.every(e => Number.isInteger(e.pid) && e.pid > 0 && typeof e.exePath === "string") }));',
    ].join('\n')
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, rootDir], {
      encoding: 'utf8', windowsHide: true, timeout: 45_000,
      env: { ...process.env, PATH: emptyBin },
    })
    expect(r.status, r.stderr).toBe(0)
    const out = JSON.parse(r.stdout.trim().split(/\r?\n/u).pop()!)
    expect(out).toEqual({ scopedLen: 0, allIsArr: true, allCount: expect.any(Number), sampleOk: true })
  })
})

/* ---------- A. 更新脚本纯函数提取测试 + DryRun ---------- */

function writeAstHarness(dir: string): string {
  const harness = [
    "param([string]$SourceScript, [string]$Mode, [string]$Arg1 = '', [string]$Arg2 = '', [string]$Arg3 = '', [string]$Arg4 = '')",
    "$ErrorActionPreference = 'Stop'",
    "$tokens = $null; $parseErrs = $null",
    "$ast = [System.Management.Automation.Language.Parser]::ParseFile($SourceScript, [ref]$tokens, [ref]$parseErrs)",
    "if ($parseErrs.Count -gt 0) { throw ($parseErrs -join '; ') }",
    "$wanted = @('Normalize-PathPrefix', 'Assert-SafeChild', 'TreeHash', 'Invoke-AtomicPluginSwap', 'Backup-ProdVendorFile')",
    "foreach ($name in $wanted) {",
    "  $fn = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $false) | Select-Object -First 1",
    "  if (-not $fn) { throw \"missing function $name\" }",
    "  Invoke-Expression $fn.Extent.Text",
    "}",
    "$node = $env:DSH_TEST_NODE",
    "try {",
    "  if ($Mode -eq 'prefix') {",
    "    $p1 = Normalize-PathPrefix $Arg1; $p2 = Normalize-PathPrefix $Arg2; $p3 = Normalize-PathPrefix 'D:\\'",
    "    [Console]::WriteLine((@{ p1 = $p1; p2 = $p2; root = $p3; collides = $Arg3.StartsWith($p1, [StringComparison]::OrdinalIgnoreCase) } | ConvertTo-Json -Compress))",
    "  } elseif ($Mode -eq 'safe-child') {",
    "    $ProdRoot = $Arg1",
    "    Assert-SafeChild $ProdRoot $Arg2 $Arg3",
    "    [Console]::WriteLine('SAFE_OK')",
    "  } elseif ($Mode -eq 'swap') {",
    "    $ProdRoot = $Arg1",
    "    Invoke-AtomicPluginSwap $Arg2 $Arg3 $Arg4 'dsh-lazy-tools'",
    "    [Console]::WriteLine('SWAP_OK')",
    "  } elseif ($Mode -eq 'vendor-backup') {",
    "    $ProdRoot = $Arg1; $backup = $Arg2",
    "    New-Item -ItemType Directory -Path $backup -Force | Out-Null",
    "    $script:backedUpVendor = @{}",
    "    Backup-ProdVendorFile 'demo-1.0.0.tgz'",
    "    [IO.File]::WriteAllText((Join-Path $ProdRoot 'vendor\\demo-1.0.0.tgz'), 'second-overwrite')",
    "    Backup-ProdVendorFile 'demo-1.0.0.tgz'",
    "    Backup-ProdVendorFile 'new-only-2.0.0.tgz'",
    "    $bkDir = Join-Path $backup 'vendor'",
    "    [Console]::WriteLine((@{ count = $script:backedUpVendor.Count; backed = [IO.File]::ReadAllText((Join-Path $bkDir 'demo-1.0.0.tgz')); hasNewOnly = (Test-Path (Join-Path $bkDir 'new-only-2.0.0.tgz')) } | ConvertTo-Json -Compress))",
    "  }",
    "} catch { [Console]::WriteLine('ERR: ' + $_.Exception.Message); exit 3 }",
  ].join('\r\n')
  const p = join(dir, 'harness.ps1')
  writeFileSync(p, harness, 'utf8')
  return p
}

describe.runIf(process.platform === 'win32')('update-production-instance.ps1 安全辅助函数', () => {
  // 更新脚本定位为 PS7 脚本，AST 提取辅助函数用 pwsh 执行
  const ps = resolvePowerShellExecutable()
  const envBase = { DSH_TEST_NODE: process.execPath }

  it('Normalize-PathPrefix 统一尾分隔符且不误伤 dsh-test 兄弟前缀目录', () => {
    const dir = tempDir('ps-prefix-')
    const h = writeAstHarness(dir)
    const r = runPs(ps, h, ['-SourceScript', join(REPO, 'scripts/update-production-instance.ps1'), '-Mode', 'prefix', '-Arg1', 'D:/app/dsh/', '-Arg2', 'D:\\app\\dsh\\\\', '-Arg3', 'D:\\app\\dsh-test\\app\\x.exe'], envBase)
    expect(r.status, r.stdout + r.stderr).toBe(0)
    const out = JSON.parse(r.stdout.trim())
    expect(out.p1).toBe('D:\\app\\dsh\\')
    expect(out.p2).toBe('D:\\app\\dsh\\')
    expect(out.root).toBe('D:\\')
    expect(out.collides).toBe(false)
  })

  it('Assert-SafeChild 拒绝 target/中间祖先 junction，即使叶子名与字符串前缀都匹配', { timeout: 60_000 }, () => {
    const dir = tempDir('ps-safe-child-')
    const prod = join(dir, 'prod')
    const realTarget = join(prod, 'home', 'node_modules', 'dsh-lazy-tools')
    mkdirSync(realTarget, { recursive: true })
    writeFileSync(join(realTarget, 'package.json'), '{}')
    const h = writeAstHarness(dir)
    const src = join(REPO, 'scripts/update-production-instance.ps1')

    const ok = runPs(ps, h, ['-SourceScript', src, '-Mode', 'safe-child', '-Arg1', prod, '-Arg2', realTarget, '-Arg3', 'dsh-lazy-tools'], envBase)
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    expect(ok.stdout).toContain('SAFE_OK')

    // 外部目录（放在另一个 prod 外目录里，但叶子名同样叫 dsh-lazy-tools）
    const outsideParent = join(dir, 'outside')
    const outsideLeaf = join(outsideParent, 'dsh-lazy-tools')
    mkdirSync(outsideLeaf, { recursive: true })
    writeFileSync(join(outsideLeaf, 'package.json'), '{}')
    const nmDir = join(prod, 'home', 'node_modules')

    // 1) target 本身是 junction 指向 prod 外部同名叶子目录 -> 字符串 Resolve-Path 前缀看着合法
    const linkLeaf = join(nmDir, 'lazy-link-test')
    symlinkSync(outsideLeaf, linkLeaf, 'junction')
    // linkLeaf 名不同，叶子检查就会拒；把 junction 放到另一个 prod2 下同名位置测真实外部指向
    const prod2 = join(dir, 'prod2')
    const nm2 = join(prod2, 'home', 'node_modules')
    mkdirSync(nm2, { recursive: true })
    symlinkSync(outsideLeaf, join(nm2, 'dsh-lazy-tools'), 'junction')
    const r1 = runPs(ps, h, ['-SourceScript', src, '-Mode', 'safe-child', '-Arg1', prod2, '-Arg2', join(nm2, 'dsh-lazy-tools'), '-Arg3', 'dsh-lazy-tools'], envBase)
    expect(r1.status).not.toBe(0)
    expect(r1.stdout).toContain('reparse point')

    // 2) target 自身是普通真实目录，但中间祖先 home 被替换为指向外部 home 的 junction
    const prod3 = join(dir, 'prod3')
    const outsideHome = join(dir, 'outside-home')
    mkdirSync(join(outsideHome, 'node_modules', 'dsh-lazy-tools'), { recursive: true })
    mkdirSync(prod3, { recursive: true })
    symlinkSync(outsideHome, join(prod3, 'home'), 'junction')
    const viaAncestor = join(prod3, 'home', 'node_modules', 'dsh-lazy-tools')
    const r2 = runPs(ps, h, ['-SourceScript', src, '-Mode', 'safe-child', '-Arg1', prod3, '-Arg2', viaAncestor, '-Arg3', 'dsh-lazy-tools'], envBase)
    expect(r2.status).not.toBe(0)
    expect(r2.stdout).toContain('reparse point')

    // 清理 junction 本体（rmSync 对 junction 只删链接；避免测试结束 rm 递归误碰源目录的顾虑）
    rmSync(linkLeaf, { force: true })
  })

  it('Invoke-AtomicPluginSwap：staging 校验失败旧目录完全不动；成功时清除旧残留文件且无 .bak/.staging 残留', { timeout: 60_000 }, () => {
    const dir = tempDir('ps-swap-')
    const prod = join(dir, 'prod')
    const nm = join(prod, 'home', 'node_modules')
    const oldDir = join(nm, 'dsh-lazy-tools')
    const newDir = join(dir, 'candidate-lazy')
    mkdirSync(oldDir, { recursive: true }); mkdirSync(newDir, { recursive: true })
    writeFileSync(join(oldDir, 'package.json'), '{"version":"0.1.0"}')
    writeFileSync(join(oldDir, 'stale-old.js'), 'should disappear')
    writeFileSync(join(newDir, 'package.json'), '{"version":"0.2.0"}')
    const h = writeAstHarness(dir)
    const src = join(REPO, 'scripts/update-production-instance.ps1')

    // 传一个错误 expectedTree -> staging 树哈希不符立即 throw，旧目录文件原样保留
    const bad = runPs(ps, h, ['-SourceScript', src, '-Mode', 'swap', '-Arg1', prod, '-Arg2', newDir, '-Arg3', oldDir, '-Arg4', '0 0000000000000000000000000000000000000000000000000000000000000000'], envBase)
    expect(bad.status).not.toBe(0)
    expect(bad.stdout).toContain('staging tree mismatch')
    expect(readFileSync(join(oldDir, 'stale-old.js'), 'utf8')).toBe('should disappear')
    expect(readdirSafe(nm).filter(n => n.startsWith('.')).length).toBe(0)

    // 正确哈希：计算 candidate 的 TreeHash 后交换成功，stale-old.js 消失，package.json 为新版
    const hashOut = spawnSync(process.execPath, ['-e', 'const fs=require("node:fs"),c=require("crypto");const d=process.argv[1];const f=[];(function w(x,p){for(const e of fs.readdirSync(x,{withFileTypes:true})){const fp=require("path").join(x,e.name);if(e.isDirectory())w(fp,p+e.name+"/");else f.push(p+e.name)}})(d,"");f.sort();const l=f.map(x=>x+":"+c.createHash("sha256").update(fs.readFileSync(require("path").join(d,x))).digest("hex"));console.log(f.length+" "+c.createHash("sha256").update(l.join("\\n")).digest("hex"))', newDir], { encoding: 'utf8' }).stdout.trim()
    const ok = runPs(ps, h, ['-SourceScript', src, '-Mode', 'swap', '-Arg1', prod, '-Arg2', newDir, '-Arg3', oldDir, '-Arg4', hashOut], envBase)
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    expect(existsSync(join(oldDir, 'stale-old.js'))).toBe(false)
    expect(readFileSync(join(oldDir, 'package.json'), 'utf8')).toContain('0.2.0')
    expect(readdirSafe(nm).filter(n => n.startsWith('.')).length).toBe(0)
  })

  it('Backup-ProdVendorFile 同一文件只备份第一次原版，原本不存在的记录 existed=false', () => {
    const dir = tempDir('ps-vendor-bak-')
    const prod = join(dir, 'prod')
    mkdirSync(join(prod, 'vendor'), { recursive: true })
    writeFileSync(join(prod, 'vendor', 'demo-1.0.0.tgz'), 'first-original')
    const h = writeAstHarness(dir)
    const r = runPs(ps, h, ['-SourceScript', join(REPO, 'scripts/update-production-instance.ps1'), '-Mode', 'vendor-backup', '-Arg1', prod, '-Arg2', join(dir, 'backup')], envBase)
    expect(r.status, r.stdout + r.stderr).toBe(0)
    const out = JSON.parse(r.stdout.trim())
    expect(out.count).toBe(2)
    expect(out.backed).toBe('first-original')
    expect(out.hasNewOnly).toBe(false)
  })

  it('合成临时实例目录下 -DryRun 与 update-test-instance.ps1 包装均跑通且不写文件', { timeout: 120_000 }, () => {
    const dir = tempDir('ps-dryrun-')
    const prod = join(dir, 'prod')
    const sourceApp = join(dir, 'win-unpacked')
    const cand = join(dir, 'candidate-x')
    const logRoot = join(dir, 'logs')
    const syncNames = ['dsh-context', 'dsh-better-sidebar', 'dsh-connect-workbuddy', 'ds-harness-remote', 'dsh-auto-memory', 'meow-memory', 'dsh-windows-mcp']
    const putJson = (p: string, obj: unknown) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(obj)) }
    putJson(join(prod, 'app', 'resources', 'dsh', 'package.json'), { version: '0.1.0' })
    writeFileSync(join(prod, 'app', 'DeepSeek Harness.exe'), 'dummy')
    writeFileSync(join(prod, 'app', 'resources', 'app.asar'), 'old-asar')
    for (const [root, ver] of [[prod, '1.0.0'], [cand, '2.0.0']] as const) {
      const nm = join(root, 'home', 'profiles', 'desktop', 'node_modules')
      putJson(join(nm, 'dsh-webops-plugin', 'package.json'), { name: 'dsh-webops-plugin', version: ver })
      writeFileSync(join(nm, 'dsh-webops-plugin', 'index.js'), ver)
      putJson(join(nm, 'dsh-connect-workbuddy', 'package.json'), { name: 'dsh-connect-workbuddy', version: '5.43.4' })
      for (const n of syncNames) putJson(join(nm, n, 'package.json'), { name: n, version: '1.0.0' })
      putJson(join(root, 'home', 'profiles', 'desktop', 'package.json'), { name: 'p', dependencies: Object.fromEntries([['dsh-webops-plugin', 'file:../../../vendor/dsh-webops-plugin-' + ver + '.tgz'], ...syncNames.map(n => [n, '1.0.0'])]) })
      writeFileSync(join(root, 'home', 'profiles', 'desktop', 'cordis.patch.yml'), '[]')
    }
    mkdirSync(join(prod, 'data'), { recursive: true })
    writeFileSync(join(prod, 'home', '.credentials.yaml'), 'cred: 1')
    mkdirSync(join(cand, 'vendor'), { recursive: true })
    writeFileSync(join(cand, 'vendor', 'dsh-webops-plugin-2.0.0.tgz'), 'tgz')
    putJson(join(sourceApp, 'resources', 'dsh', 'package.json'), { version: '0.2.0' })
    putJson(join(sourceApp, 'resources', 'dsh', 'desktop-runtime.json'), { release: { version: '0.2.0' } })
    writeFileSync(join(sourceApp, 'resources', 'app.asar'), 'new-asar')

    const pwsh = resolvePowerShellExecutable()
    const prodScript = join(REPO, 'scripts/update-production-instance.ps1')
    const r1 = runPs(pwsh, prodScript, ['-SourceApp', sourceApp, '-CandidateDir', cand, '-ProdRoot', prod, '-LogRoot', logRoot, '-Label', 'prod', '-RepoRoot', REPO, '-NodePath', process.execPath, '-DryRun'], { PATH: process.env.PATH })
    expect(r1.status, r1.stdout + r1.stderr).toBe(0)
    expect(r1.stdout).toContain('DRY_RUN_OK')

    const testScript = join(REPO, 'scripts/update-test-instance.ps1')
    const r2 = runPs(pwsh, testScript, ['-SourceApp', sourceApp, '-CandidateDir', cand, '-TestRoot', prod, '-LogRoot', logRoot, '-RepoRoot', REPO, '-NodePath', process.execPath, '-DryRun'])
    expect(r2.status, r2.stdout + r2.stderr).toBe(0)
    expect(r2.stdout).toContain('DRY_RUN_OK')
    // DryRun 不产生备份与日志目录、也不改 prod 内文件
    expect(existsSync(logRoot)).toBe(false)
    expect(readFileSync(join(prod, 'app', 'resources', 'app.asar'), 'utf8')).toBe('old-asar')
  })
})

function readdirSafe(dir: string): string[] { return existsSync(dir) ? readdirSync(dir) : [] }

/* ---------- local-harness-build.ps1 WindowOverride 字节还原 ---------- */

describe.runIf(process.platform === 'win32')('local-harness-build.ps1 -WindowOverride 临时注入还原', () => {
  it('pnpm 构建失败并破坏 prepare-dsh.ts 后仍按原始字节（含 BOM）还原；成功路径同样还原', { timeout: 120_000 }, () => {
    const root = tempDir('harness-build-test-')
    const repoCopy = join(root, 'repo')
    mkdirSync(join(repoCopy, 'scripts'), { recursive: true })
    mkdirSync(join(repoCopy, 'runtime-lock'), { recursive: true })
    writeFileSync(join(repoCopy, 'runtime-lock', 'pnpm-lock.yaml'), 'lock: dummy\n')
    const scriptCopy = join(repoCopy, 'scripts', 'local-harness-build.ps1')
    writeFileSync(scriptCopy, readFileSync(join(REPO, 'scripts/local-harness-build.ps1')))

    const harness = join(root, 'fake-harness')
    const preparePath = join(harness, 'apps', 'desktop', 'scripts', 'prepare-dsh.ts')
    mkdirSync(dirname(preparePath), { recursive: true })
    const origBody = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("const x = 1\nrunPnpm(['install', '--lockfile-only'])\n", 'utf8')])
    writeFileSync(preparePath, origBody)

    const bin = join(root, 'fake-bin')
    mkdirSync(bin, { recursive: true })
    const fakeNodeScript = join(bin, 'fake-pnpm.cjs')
    writeFileSync(fakeNodeScript, [
      "const fs = require('node:fs');",
      "const target = process.env.FAKE_PREPARE;",
      "fs.writeFileSync(target, 'corrupted-by-build');",
      "process.exit(Number(process.env.FAKE_PNPM_EXIT || '0'));",
    ].join('\n'))
    writeFileSync(join(bin, 'pnpm.cmd'), `@echo off\r\n"${process.execPath}" "${fakeNodeScript}" %*\r\nexit /b %ERRORLEVEL%\r\n`)

    const logRoot = join(root, 'logs')
    const pwsh = resolvePowerShellExecutable()
    for (const exitCode of [7, 0]) {
      const stamp = 't' + String(exitCode)
      const r = runPs(pwsh, scriptCopy, ['-WindowOverride', '-LogRoot', logRoot, '-Stamp', stamp, '-PnpmPath', join(bin, 'pnpm.cmd')], {
        DSH_HARNESS: harness, FAKE_PREPARE: preparePath, FAKE_PNPM_EXIT: String(exitCode),
      })
      expect(r.status, r.stdout + r.stderr).toBe(exitCode)
      expect(readFileSync(join(logRoot, `harness-build-normal-${stamp}.exit`), 'utf8').trim()).toBe(String(exitCode))
      expect(readFileSync(preparePath).equals(origBody), `exit=${exitCode} 时 prepare-dsh.ts 字节还原不一致`).toBe(true)
    }

    // 反向验证：把脚本副本里的 finally 还原代码删掉后，同样故障必须留下损坏文件、测试断言会变红
    const brokenScript = join(repoCopy, 'scripts', 'local-harness-build-norestore.ps1')
    const stripped = readFileSync(scriptCopy, 'utf8')
      .replace('[IO.File]::WriteAllBytes($prepare, $origPrepareBytes)', '# restore removed for negative control')
      .replace('if (Test-Path -LiteralPath $prepareBackup) { Copy-Item -LiteralPath $prepareBackup -Destination $prepare -Force }', '# backup fallback removed')
    expect(stripped).not.toContain('WriteAllBytes($prepare, $origPrepareBytes)')
    writeFileSync(brokenScript, stripped)
    const negStamp = 'neg'
    const neg = runPs(pwsh, brokenScript, ['-WindowOverride', '-LogRoot', logRoot, '-Stamp', negStamp, '-PnpmPath', join(bin, 'pnpm.cmd')], {
      DSH_HARNESS: harness, FAKE_PREPARE: preparePath, FAKE_PNPM_EXIT: '0',
    })
    expect(neg.status, neg.stdout + neg.stderr).toBe(1)
    expect(readFileSync(preparePath, 'utf8')).toContain('corrupted-by-build')
    writeFileSync(preparePath, origBody)
  })
})

/* ---------- local-multi-instance evidenceDir 独占 + rebuilt app lib/unpack + 启动器编译 ---------- */

describe('evidenceDir 非递归独占创建与 rebuilt app 安全清理', () => {
  it('local-multi-instance.mjs 源码用非递归 mkdirSync + EEXIST 重试', () => {
    const src = readFileSync(join(REPO, 'scripts/local-multi-instance.mjs'), 'utf8')
    const segment = src.slice(src.indexOf('const baseRunId ='), src.indexOf('const cdpArg ='))
    expect(segment).toContain('mkdirSync(evidenceDir)')
    expect(segment).not.toContain('mkdirSync(evidenceDir, { recursive: true })')
    expect(segment).toContain("'EEXIST'")
  })

  it('buildRebuiltAsarUnpack 与正式 electron-builder-config.mjs unpack 清单一致且被 @electron/asar 实际执行', { timeout: 60_000 }, async () => {
    const { createPackageWithOptions, statFile } = await import('@electron/asar')
    const pattern = buildRebuiltAsarUnpack('win32', 'x64')
    expect(typeof pattern).toBe('string')
    expect(pattern.startsWith('{')).toBe(true)
    expect(pattern).not.toContain(',,')

    const hits = [
      'lib/native/win32-x64/frame-forwarding.json',
      'lib/native/win32-x64/addon.node',
      'lib/native/win32-x64/helper.dll',
      'node_modules/@vscode/ripgrep-win32-x64/bin/rg',
      'node_modules/@deepseek-ai/dsh-cua-windows/native/bin/config.json',
      'node_modules/@deepseek-ai/libreoffice-kit-win32-x64/program/types.rdb',
      'native/addon.so.1',
    ]
    const misses = ['lib/main.js', 'package.json', 'renderer/index.html', 'lib/native/win32-x64/frame-forwarding.jsonx']
    // 直接用 @electron/asar 对合成目录打包，读取 header 的 unpacked 标志验证 glob 在真实 minimatch 下生效
    const fixture = tempDir('asar-unpack-fixture-')
    for (const rel of [...hits, ...misses]) {
      const target = join(fixture, ...rel.split('/'))
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, rel)
    }
    const outDir = tempDir('asar-unpack-out-')
    const archive = join(outDir, 'out.asar')
    await createPackageWithOptions(fixture, archive, { unpack: pattern })
    for (const rel of hits) expect(Boolean(statFile(archive, join(...rel.split('/'))).unpacked), `应 unpack: ${rel}`).toBe(true)
    for (const rel of misses) expect(Boolean(statFile(archive, join(...rel.split('/'))).unpacked), `不应 unpack: ${rel}`).toBe(false)

    // 与上游正式配置的 unpack 规则逐条核对存在（不猜规则）
    const eb = readFileSync('D:\\dev\\cli\\deepseek-harness\\apps\\desktop\\scripts\\electron-builder-config.mjs', 'utf8')
    for (const frag of ['**/spawn-helper', 'node-addon-system-linux-x64/bin/landlock-run', 'libreoffice-kit-${resolvedPlatform}-${resolvedArch}/**/*', 'dsh-cua-windows/native/bin/**/*', 'frame-forwarding']) {
      expect(eb).toContain(frag)
    }
  })
  it('removeRebuildLibDir 清掉旧 lib 残留模块，拒绝越界与 symlink lib', () => {
    const root = tempDir('rebuilt-lib-')
    const pkg = join(root, 'node_modules', 'pkg-a')
    const lib = join(pkg, 'lib')
    mkdirSync(lib, { recursive: true })
    writeFileSync(join(lib, 'removed-module.js'), 'old')
    const removed = removeRebuildLibDir(pkg, lib)
    expect(removed).toBe(lib)
    expect(existsSync(lib)).toBe(false)

    expect(() => removeRebuildLibDir(pkg, join(pkg, '..', 'lib'))).toThrow()
    expect(() => removeRebuildLibDir(pkg, pkg)).toThrow()
    expect(() => removeRebuildLibDir(pkg, join(pkg, 'not-lib'))).toThrow()

    const outsideLib = join(root, 'outside-lib')
    mkdirSync(outsideLib)
    const linkLib = join(pkg, 'lib')
    symlinkSync(outsideLib, linkLib, 'junction')
    expect(() => removeRebuildLibDir(pkg, linkLib)).toThrow(/符号链接/u)
    expect(existsSync(join(outsideLib))).toBe(true)
  })
})

describe.runIf(process.platform === 'win32')('portable-launcher.cs 本机 .NET Framework 编译', () => {
  it('csc.exe 编译通过并生成 GUI 子系统 PE 启动器', { timeout: 60_000 }, async () => {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows'
    const csc = join(sysRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
    if (!existsSync(csc)) return
    const dir = tempDir('launcher-csc-')
    const cfg = join(dir, 'cfg.cs')
    writeFileSync(cfg, 'internal static partial class PortableLauncher { private const string DesktopExecutable = "DeepSeek Harness.exe"; private const string DirectHosts = "localhost,127.0.0.1"; }', 'utf8')
    const outExe = join(dir, 'DeepSeek Harness.exe')
    const r = spawnSync(csc, ['/nologo', '/codepage:65001', '/target:winexe', '/optimize+', '/reference:System.Windows.Forms.dll', `/out:${outExe}`, join(REPO, 'scripts/portable-launcher.cs'), cfg], { encoding: 'utf8', windowsHide: true, timeout: 45_000 })
    expect(r.status, (r.stdout ?? '') + (r.stderr ?? '')).toBe(0)
    expect(existsSync(outExe)).toBe(true)
    const launcherMod = await import(pathToFileURL(join(REPO, 'scripts/portable-launcher.mjs')).href) as { verifyPortableLauncher(root: string): void }
    launcherMod.verifyPortableLauncher(dir)
    // 源码静态断言：where.exe 走 SystemDirectory、代理解析带 socks5h/注释过滤与规范化环境键
    const src = readFileSync(join(REPO, 'scripts/portable-launcher.cs'), 'utf8')
    expect(src).toContain('Path.Combine(Environment.SystemDirectory, "where.exe")')
    expect(src).not.toContain('CommandAvailable("where.exe"')
    expect(src).toContain('socks5h')
    expect(src).toContain('StartsWith("#")')
    expect(src).toContain('SetCanonicalEnv(env, "HTTP_PROXY", proxy)')
  })
})
