/** 在 Windows 打包时生成带桌面应用图标的无控制台启动器。 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderNoProxyValue } from './factory-proxy.mjs'

// 2026-09-17 18:13:00 UTC，与 zip-stage.py 的条目时间同一时刻。
// Framework 自带的 csc.exe 不认 /deterministic。同一份源码连编两次，变的只有 PE 时间戳和 16 字节 #GUID。
const LAUNCHER_PE_TIMESTAMP = 1789668780

export const PORTABLE_LAUNCHER_NAME = 'DeepSeek Harness.exe'

export function verifyPortableLauncher(root) {
  const target = join(root, PORTABLE_LAUNCHER_NAME)
  if (!existsSync(target)) throw Error(`便携包缺少启动器：${target}`)
  const bytes = readFileSync(target)
  const header = bytes.length >= 64 && bytes.readUInt16LE(0) === 0x5a4d ? bytes.readUInt32LE(60) : 0
  const optionalHeader = header + 24
  // PE 可选头的 Subsystem 字段为 2 时，Windows 按图形程序启动。
  if (header < 64 || optionalHeader + 70 > bytes.length || bytes.readUInt32LE(header) !== 0x4550
    || bytes.readUInt16LE(header + 20) < 70 || bytes.readUInt16LE(optionalHeader + 68) !== 2) {
    throw Error(`便携启动器不是 Windows 图形程序：${target}`)
  }
}

function rvaToOffset(bytes, sections, rva) {
  const section = sections.find((item) => rva >= item.va && rva < item.va + Math.max(item.raw, 1))
  if (section === undefined) throw Error('启动器元数据 RVA 对不上文件')
  return section.ptr + (rva - section.va)
}

function moduleVersionIdOffset(bytes) {
  const pe = bytes.readUInt32LE(0x3c)
  const magic = bytes.readUInt16LE(pe + 24)
  const dataDirectory = pe + 24 + (magic === 0x20b ? 112 : 96)
  const cliRva = bytes.readUInt32LE(dataDirectory + 14 * 8)
  const sectionCount = bytes.readUInt16LE(pe + 6)
  const sectionStart = pe + 24 + bytes.readUInt16LE(pe + 20)
  const sections = []
  for (let index = 0; index < sectionCount; index += 1) {
    const start = sectionStart + index * 40
    sections.push({
      va: bytes.readUInt32LE(start + 12),
      raw: bytes.readUInt32LE(start + 16),
      ptr: bytes.readUInt32LE(start + 20),
    })
  }
  const cli = rvaToOffset(bytes, sections, cliRva)
  const meta = rvaToOffset(bytes, sections, bytes.readUInt32LE(cli + 8))
  if (bytes.readUInt32LE(meta) !== 0x424A5342) throw Error('启动器没有 CLI 元数据')
  const versionLength = bytes.readUInt32LE(meta + 12)
  let cursor = meta + 16 + versionLength + 2
  const streamCount = bytes.readUInt16LE(cursor)
  cursor += 2
  for (let index = 0; index < streamCount; index += 1) {
    const streamOffset = bytes.readUInt32LE(cursor)
    const streamSize = bytes.readUInt32LE(cursor + 4)
    const nameStart = cursor + 8
    const nameEnd = bytes.indexOf(0, nameStart)
    const name = bytes.toString('utf8', nameStart, nameEnd)
    if (name === '#GUID') {
      if (streamSize < 16) throw Error('启动器 GUID 堆太短')
      return meta + streamOffset
    }
    const nameLength = nameEnd - nameStart + 1
    cursor = nameEnd + 1 + ((4 - (nameLength % 4)) % 4)
  }
  throw Error('启动器没有 #GUID')
}

function stabilizeCompiledLauncher(target, inputs) {
  const bytes = readFileSync(target)
  const pe = bytes.readUInt32LE(0x3c)
  if (bytes.readUInt16LE(0) !== 0x5a4d || bytes.readUInt32LE(pe) !== 0x4550) {
    throw Error(`启动器不是 PE：${target}`)
  }
  const checksumAt = pe + 88
  if (bytes.readUInt32LE(checksumAt) !== 0) throw Error('启动器带了 PE 校验和，改时间戳后需要重算')
  bytes.writeUInt32LE(LAUNCHER_PE_TIMESTAMP, pe + 8)
  const digest = createHash('sha256')
  for (const input of inputs) digest.update(readFileSync(input))
  digest.digest().subarray(0, 16).copy(bytes, moduleVersionIdOffset(bytes))
  writeFileSync(target, bytes)
}

function run(program, args, env) {
  const result = spawnSync(program, args, { env, windowsHide: true, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw Error(`${basename(program)} 执行失败（exit=${result.status}）：${result.stdout}${result.stderr}`)
  }
}

export function writePortableLauncher(stage, desktopExecutable) {
  // SystemRoot 缺失时按 Windows 默认目录回落，与 local-multi-instance-lib 的 systemExe 写法一致；
  // 调用方若从被裁剪环境的父进程起（见 src/browser-electron/child-environment.cjs），这里会直接 undefined 拼路径。
  const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  if (!existsSync(compiler)) throw Error(`缺少 .NET Framework C# 编译器：${compiler}`)
  const target = join(stage, PORTABLE_LAUNCHER_NAME)
  if (existsSync(target)) throw Error(`启动入口已存在：${stage}`)

  const scratch = mkdtempSync(join(dirname(stage), 'launcher-build-'))
  const config = join(scratch, 'launcher-config.cs')
  const icon = join(scratch, 'desktop.ico')
  const env = { ...process.env, TEMP: scratch, TMP: scratch,
    DSH_LAUNCHER_ICON_SOURCE: join(stage, 'app', desktopExecutable), DSH_LAUNCHER_ICON_TARGET: icon }
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Drawing',
    '$icon = [System.Drawing.Icon]::ExtractAssociatedIcon($env:DSH_LAUNCHER_ICON_SOURCE)',
    '$stream = [System.IO.File]::Create($env:DSH_LAUNCHER_ICON_TARGET)',
    'try { $icon.Save($stream) } finally { $stream.Dispose(); $icon.Dispose() }',
  ].join('\n')], env)
  writeFileSync(config, `internal static partial class PortableLauncher {
    private const string DesktopExecutable = ${JSON.stringify(desktopExecutable)};
    private const string DirectHosts = ${JSON.stringify(renderNoProxyValue())};
}\n`, 'utf8')
  const source = fileURLToPath(new URL('./portable-launcher.cs', import.meta.url))
  run(compiler, ['/nologo', '/codepage:65001', '/target:winexe', '/optimize+', '/reference:System.Windows.Forms.dll',
    `/win32icon:${icon}`, `/out:${target}`, source, config], env)
  stabilizeCompiledLauncher(target, [source, config, icon])
  writeFileSync(join(stage, '.env.local.example'), [
    '# 网页视频下载：复制为 .env.local，填写本机绝对路径。',
    'DSH_YTDLP_BIN=',
    'DSH_FFMPEG_BIN=',
    'DSH_FFPROBE_BIN=',
    'DSH_VIDEO_DOWNLOAD_TEMP_DIR=',
    '# YouTube 可指定运行时和路径，如 node:D:/tools/node/node.exe。',
    'DSH_YTDLP_JS_RUNTIME=',
    '',
  ].join('\r\n'), { flag: 'wx' })
  verifyPortableLauncher(stage)
}
