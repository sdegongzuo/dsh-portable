/** 便携实例身份校验与独立启动。 */

let cachedPowerShell
let cachedPython

/**
 * 解析 PowerShell 可执行文件：优先 PATH 上可用的 pwsh.exe，缺失时回退
 * SystemRoot 下的 Windows PowerShell 5.1（再退 PATH 的 powershell.exe）。
 * 结果缓存；传 options（如测试注入 spawnSyncImpl / existsSyncImpl）时不读写缓存。
 */
export function resolvePowerShellExecutable(options = {}) {
  const custom = Object.keys(options).length > 0
  if (!custom && cachedPowerShell !== undefined) return cachedPowerShell
  const spawnImpl = options.spawnSyncImpl ?? spawnSync
  const existsImpl = options.existsSyncImpl ?? existsSync
  const env = options.env ?? process.env
  const probe = spawnImpl('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
    windowsHide: true, timeout: 10_000, stdio: 'ignore',
  })
  let resolved
  if (!probe.error && probe.status === 0) {
    resolved = 'pwsh.exe'
  } else {
    const systemRoot = env.SystemRoot || 'C:\\Windows'
    const winPs = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    resolved = existsImpl(winPs) ? winPs : 'powershell.exe'
  }
  if (!custom) cachedPowerShell = resolved
  return resolved
}

/**
 * 解析 Python 解释器：PYTHON 环境变量（显式指定则校验后严格使用）→ PATH python → py -3。
 * 返回 { command, prefixArgs }；找不到时抛出带 PYTHON 提示的错误，由调用方在 spawn 前处理。
 */
export function resolvePythonExecutable(options = {}) {
  const custom = Object.keys(options).length > 0
  if (!custom && cachedPython !== undefined) return cachedPython
  const spawnImpl = options.spawnSyncImpl ?? spawnSync
  const env = options.env ?? process.env
  const probe = (command, prefixArgs) => {
    try {
      const r = spawnImpl(command, [...prefixArgs, '--version'], { windowsHide: true, timeout: 10_000, encoding: 'utf8' })
      return !r.error && r.status === 0
    } catch { return false }
  }
  let found
  const explicit = (env.PYTHON ?? '').trim()
  if (explicit !== '') {
    if (probe(explicit, [])) found = { command: explicit, prefixArgs: [] }
    else throw Error(`环境变量 PYTHON 指定的解释器不可执行（--version 探测失败）：${explicit}`)
  } else {
    if (probe('python', [])) found = { command: 'python', prefixArgs: [] }
    else if (probe('python.exe', [])) found = { command: 'python.exe', prefixArgs: [] }
    else if (probe('py.exe', ['-3'])) found = { command: 'py.exe', prefixArgs: ['-3'] }
    else throw Error('找不到可用的 Python 解释器（已尝试 PATH 的 python 与 py -3）；请安装 Python 或设置环境变量 PYTHON 指向 python.exe')
  }
  if (!custom) cachedPython = found
  return found
}
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'

const DESKTOP_EXE = 'DeepSeek Harness.exe'
const pathKey = (path) => process.platform === 'win32' ? path.toLowerCase() : path

export function portableRootForExecutable(exePath) {
  const appDir = dirname(exePath)
  if (!isAbsolute(exePath) || pathKey(basename(exePath)) !== pathKey(DESKTOP_EXE) || pathKey(basename(appDir)) !== 'app') {
    throw Error(`目标 exe 必须位于便携目录的 app 下：${exePath}`)
  }
  const root = realpathSync.native(dirname(appDir))
  const exe = realpathSync.native(exePath)
  if (pathKey(exe) !== pathKey(join(root, 'app', DESKTOP_EXE)) || !statSync(exe).isFile()) {
    throw Error(`目标 exe 不属于便携实例：${exe}，目标包根：${root}`)
  }
  return root
}

export function assertPortableCallerHome(portableRoot, callerHome = process.env.DSH_HOME) {
  if (callerHome === undefined || callerHome === '') return
  const targetHome = join(portableRoot, 'home')
  const identities = `调用者 DSH_HOME=${callerHome}，目标 home=${targetHome}`
  if (isAbsolute(callerHome)) {
    let sameHome
    try {
      const expectedHome = pathKey(targetHome)
      sameHome = pathKey(realpathSync.native(callerHome)) === expectedHome
        && pathKey(realpathSync.native(targetHome)) === expectedHome
    } catch (error) {
      throw Error(`无法核验便携实例身份：${identities}（${error.message}）`)
    }
    if (sameHome) return
  }
  throw Error(`拒绝跨实例停启：${identities}。请在独立终端操作目标实例。`)
}

const psLiteral = (value) => `'${value.replaceAll("'", "''")}'`
// 按 Windows argv 规则引用双引号及其前面的反斜杠，也处理末尾的反斜杠。
function winArgument(value) {
  if (value !== '' && !/[\s"]/u.test(value)) return value
  return `"${value.replace(/(\\*)("|$)/gu, (_, slashes, quote) =>
    slashes.repeat(2) + (quote === '"' ? '\\"' : ''))}"`
}

export function launchPortableProcess(exePath, args = []) {
  if (process.platform !== 'win32') throw Error('便携实例独立启动仅支持 Windows')
  const root = portableRootForExecutable(exePath)
  assertPortableCallerHome(root)
  const launcher = join(root, DESKTOP_EXE)
  const entry = existsSync(launcher) ? launcher : join(root, 'app', DESKTOP_EXE)
  if (pathKey(realpathSync.native(entry)) !== pathKey(entry) || !statSync(entry).isFile()) {
    throw Error(`启动入口不属于目标便携实例：${entry}`)
  }
  const commandLine = [entry, ...args].map(winArgument).join(' ')
  // WMI 创建桌面进程，使它脱离本次工具调用的 Job。
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$launch = ([wmiclass]'Win32_Process').Create(${psLiteral(commandLine)}, ${psLiteral(dirname(entry))})`,
    'if ($launch.ReturnValue -ne 0) { throw "WMI ReturnValue=$($launch.ReturnValue)" }',
    '[Console]::WriteLine($launch.ProcessId)',
  ].join('\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const result = spawnSync(resolvePowerShellExecutable(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8', windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw Error(`WMI 创建进程失败：${result.stderr.trim() || `exit=${result.status}`}`)
  const pid = Number(result.stdout.trim())
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('WMI 未返回有效的启动入口 PID')
  return pid
}
