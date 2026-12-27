import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { findInstanceProcesses, findPortListener, listProcesses } from './local-multi-instance-lib.mjs'
import { assertPortableCallerHome, portableRootForExecutable } from './portable-process.mjs'

export async function stopPortable(exePath, { force = false, endSession = false, audit = () => {} } = {}) {
  const root = portableRootForExecutable(exePath)
  assertPortableCallerHome(root)
  const snapshot = listProcesses(root)
  const { main, mains, cdpPort } = findInstanceProcesses(exePath, snapshot)
  if (mains.length > 1) throw Error(`多个主进程，无法唯一定位退出目标：${mains.map(({ pid }) => pid).join(', ')}`)
  if (!main) {
    if (snapshot.length) throw Error(`仍有实例进程，无法定位主进程：${snapshot.map(({ pid }) => pid).join(', ')}`)
    return false
  }
  if (!Number.isSafeInteger(main.createdAt) || main.createdAt <= 0) throw Error(`无法核验创建时间：PID ${main.pid}`)
  const request = method => {
    console.log(`请求退出 ${root}（PID ${main.pid}，${method}）`)
    audit('requested', method, main)
  }
  const settled = method => {
    audit('exited', method, main)
    return true
  }

  // 普通关窗会隐藏到托盘。调试端口可用时直接请求应用退出。
  if (cdpPort !== undefined) {
    await closeViaCdp(exePath, main, cdpPort, () => request('Browser.close'))
    if (await waitUntilGone(exePath, main, 20_000)) return settled('Browser.close')
  } else if (endSession) {
    request('end-session')
    const script = fileURLToPath(new URL('./graceful-stop-dsh-instance.py', import.meta.url))
    const result = spawnSync('python', [script, exePath, '--end-session', '--pid', String(main.pid)], { stdio: 'inherit', windowsHide: true })
    if (result.error) throw result.error
    if (result.status !== 0) throw Error(`结束会话请求失败，退出码 ${result.status}`)
    if (await waitUntilGone(exePath, main, 20_000)) return settled('end-session')
  } else {
    request('CloseMainWindow')
    const requested = nativeStop(main, false)
    if (await waitUntilGone(exePath, main, requested ? 3_000 : 0)) return settled('CloseMainWindow')
  }

  if (force && findOriginalMain(exePath, main)) {
    request('force')
    nativeStop(main, true)
    if (await waitUntilGone(exePath, main, 10_000)) return settled('force')
  }
  throw Error(`实例仍有进程在运行，请在 ${root} 的「应用 → 退出」完成退出后重试`)
}

/** 同一个 Process 持有句柄，先核验映像与创建时间，再发送关窗请求或执行明确授权的强退。 */
function nativeStop(target, force) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$target = Get-Process -Id ([int]$env:MI_TARGET_PID) -ErrorAction SilentlyContinue',
    'if ($null -eq $target) { [Console]::WriteLine($false); exit 0 }',
    'try {',
    '  $null = $target.Handle',
    '  if ($target.HasExited) { [Console]::WriteLine($false); exit 0 }',
    '  if (![string]::Equals($target.Path, $env:MI_TARGET_EXE, [StringComparison]::OrdinalIgnoreCase) -or',
    '      ([DateTimeOffset]$target.StartTime).ToUnixTimeMilliseconds() -ne [long]$env:MI_TARGET_CREATED_AT) {',
    '    throw "退出目标身份已变化（PID $($target.Id)，当前映像 $($target.Path)），拒绝操作"',
    '  }',
    force ? '  $target.Kill(); [Console]::WriteLine($true)' : '  [Console]::WriteLine($target.CloseMainWindow())',
    '} finally { $target.Dispose() }',
  ].join('\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const result = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8', windowsHide: true,
    env: { ...process.env, MI_TARGET_PID: String(target.pid), MI_TARGET_EXE: target.exePath, MI_TARGET_CREATED_AT: String(target.createdAt) },
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw Error(`退出请求失败：${result.stderr.trim() || `exit=${result.status}`}`)
  return result.stdout.trim() === 'True'
}

function findOriginalMain(exePath, target, snapshot) {
  const { main, mains } = findInstanceProcesses(exePath, snapshot)
  if (mains.length > 1 || (main !== undefined && (main.pid !== target.pid || main.createdAt !== target.createdAt))) {
    throw Error(`实例主进程已变化（原 PID ${String(target.pid)}，当前候选 ${mains.map(({ pid }) => pid).join(', ')}），拒绝继续退出`)
  }
  return main
}

async function closeViaCdp(exePath, target, port, onRequest) {
  function assertCdpOwner() {
    if (findOriginalMain(exePath, target) === undefined || findPortListener(port, { pidOnly: true })?.pid !== target.pid) {
      throw Error(`无法核验 CDP 端口 ${String(port)} 归属 PID ${String(target.pid)}，拒绝发送退出请求`)
    }
  }
  assertCdpOwner()
  const base = `127.0.0.1:${String(port)}`
  const response = await fetch(`http://${base}/json/version`, { redirect: 'error', signal: AbortSignal.timeout(5_000) })
  if (!response.ok) throw Error(`CDP /json/version 返回 HTTP ${String(response.status)}`)
  const version = await response.json()
  const debuggerUrl = new URL(version.webSocketDebuggerUrl)
  if (debuggerUrl.protocol !== 'ws:' || debuggerUrl.host !== base || !debuggerUrl.pathname.startsWith('/devtools/browser/')) {
    throw Error('CDP 返回的 WebSocket 地址不属于目标实例')
  }
  assertCdpOwner()
  const socket = new WebSocket(debuggerUrl)
  let timer
  try {
    await new Promise((resolvePromise, reject) => {
      timer = setTimeout(() => reject(Error('CDP WebSocket 连接超时')), 5_000)
      socket.onopen = resolvePromise
      socket.onerror = () => reject(Error('CDP WebSocket 连接失败'))
    })
    assertCdpOwner()
    onRequest()
    socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
  } finally {
    clearTimeout(timer)
    socket.close()
  }
}

/** 等待本次定位的进程退出，遇到替代进程时立即停止操作。 */
async function waitUntilGone(exePath, target, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const snapshot = listProcesses(portableRootForExecutable(exePath))
    const main = findOriginalMain(exePath, target, snapshot)
    if (main === undefined && snapshot.length === 0) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1000))
  }
}
