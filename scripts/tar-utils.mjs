/** 纯 Node tar / tgz 读取与解包工具：不依赖 python 或外部 tar，默认拒绝链接与越界路径。 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'

const NUL = '\u0000'
const NEWLINE = 0x0a
const SPACE = 0x20
const EQUALS = 0x3d

function headerString(header, start, length) {
  const slice = header.subarray(start, start + length)
  const nul = slice.indexOf(0)
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8')
}

function parseSize(header, offset) {
  const field = header.subarray(124, 136)
  if ((field[0] & 0x80) !== 0) {
    if ((field[0] & 0x40) !== 0) throw new Error(`tar size 为负数（不支持）：offset=${String(offset)}`)
    let value = BigInt(field[0] & 0x7f)
    for (let i = 1; i < field.length; i += 1) value = (value << 8n) | BigInt(field[i])
    const size = Number(value)
    if (!Number.isSafeInteger(size)) throw new Error(`tar size 超出安全整数范围：${String(value)}`)
    return size
  }
  const text = field.toString('ascii').replace(/[\u0000 ]+$/u, '').replace(/^[ ]+/u, '')
  if (text === '') return 0
  if (!/^[0-7]+$/u.test(text)) throw new Error(`tar size 八进制字段非法：${JSON.stringify(text)}`)
  return Number.parseInt(text, 8)
}

function verifyChecksum(header, offset) {
  const raw = header.subarray(148, 156).toString('ascii').replace(/[\u0000 ]+$/u, '').replace(/^[ ]+/u, '')
  if (!/^[0-7]+$/u.test(raw)) throw new Error(`tar header checksum 字段非法：offset=${String(offset)}`)
  const expected = Number.parseInt(raw, 8)
  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += (i >= 148 && i < 156) ? 32 : header[i]
  if (sum !== expected) throw new Error(`tar header checksum 不匹配（offset=${String(offset)}：期望 ${String(expected)}，实得 ${String(sum)}）`)
}

/** 解析 PAX "<len> key=value\n" 记录（按字节长度切分，路径含换行也安全）。 */
function parsePaxRecords(data) {
  const records = new Map()
  let pos = 0
  while (pos < data.length) {
    const space = data.indexOf(SPACE, pos)
    if (space === -1) throw new Error('PAX 扩展头缺少长度分隔空格')
    const lenText = data.subarray(pos, space).toString('ascii')
    if (!/^\d+$/u.test(lenText)) throw new Error(`PAX 记录长度非法：${lenText}`)
    const len = Number.parseInt(lenText, 10)
    if (len <= space - pos + 1 || pos + len > data.length || data[pos + len - 1] !== NEWLINE) {
      throw new Error(`PAX 记录长度越界或缺少换行：len=${String(len)}`)
    }
    const body = data.subarray(space + 1, pos + len - 1)
    const eq = body.indexOf(EQUALS)
    if (eq <= 0) throw new Error('PAX 记录缺少 key=value 结构')
    records.set(body.subarray(0, eq).toString('utf8'), body.subarray(eq + 1).toString('utf8'))
    pos += len
  }
  return records
}

function isPaxHeaderPath(path) {
  return path === 'PaxHeader' || path.startsWith('PaxHeader/') || path.includes('/PaxHeader/')
}

/**
 * 解析未压缩 tar Buffer，返回 [{ path, type, size, data, linkName }]。
 * type 为 '0'（普通文件）或 '5'（目录）；symlink/hardlink 默认抛错，特殊设备文件一律拒绝。
 */
export function parseTarArchive(buffer, options = {}) {
  const allowLinks = options.allowLinks === true
  if (!Buffer.isBuffer(buffer) || buffer.length < 512) throw new Error('tar 内容太短（不足一个 512 字节头块）')
  const entries = []
  let offset = 0
  let pendingPax = new Map()
  let pendingLongName
  let pendingLongLink
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) return entries
    verifyChecksum(header, offset)
    const size = parseSize(header, offset)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > buffer.length) throw new Error(`tar 条目数据被截断：offset=${String(dataStart)} size=${String(size)}`)
    const rawType = header[156] || 0x30
    const typeChar = rawType === 0 ? '0' : String.fromCharCode(rawType)
    const magicPosix = header.subarray(257, 262).toString('ascii') === 'ustar' && header[262] === 0
    const name = headerString(header, 0, 100)
    const prefix = magicPosix ? headerString(header, 345, 500) : ''
    let entryPath = prefix !== '' ? `${prefix}/${name}` : name
    const linkName = headerString(header, 157, 100)
    const data = size > 0 ? buffer.subarray(dataStart, dataEnd) : Buffer.alloc(0)
    offset = dataStart + Math.ceil(size / 512) * 512
    if (typeChar === 'x') {
      for (const [k, v] of parsePaxRecords(data)) pendingPax.set(k, v)
      continue
    }
    if (typeChar === 'g') continue // global pax 头不携带文件内容
    if (typeChar === 'L') { pendingLongName = data.toString('utf8').replace(/\u0000+$/u, ''); continue }
    if (typeChar === 'K') { pendingLongLink = data.toString('utf8').replace(/\u0000+$/u, ''); continue }
    if (pendingPax.has('path')) entryPath = pendingPax.get('path')
    else if (pendingLongName !== undefined) entryPath = pendingLongName
    let entryLink = pendingPax.has('linkpath') ? pendingPax.get('linkpath') : (pendingLongLink ?? linkName)
    pendingPax = new Map()
    pendingLongName = undefined
    pendingLongLink = undefined
    while (entryPath.startsWith('./')) entryPath = entryPath.slice(2)
    if (typeChar === '1' || typeChar === '2') {
      if (!allowLinks) throw new Error(`tar 含不允许的链接条目（${typeChar === '2' ? 'symlink' : 'hardlink'}）：${entryPath}`)
    } else if (typeChar !== '0' && typeChar !== '5' && typeChar !== '7') {
      throw new Error(`tar 含不支持的条目类型 ${typeChar}：${entryPath}`)
    }
    entries.push({ path: entryPath, type: typeChar === '5' ? '5' : '0', size: data.length, data, linkName: entryLink })
  }
  if (offset !== buffer.length) throw new Error(`tar 尾部字节不完整：剩余 ${String(buffer.length - offset)} 字节`)
  return entries
}

export function readTarGzEntries(gzipBuffer, options = {}) {
  return parseTarArchive(gunzipSync(gzipBuffer), options)
}

/** 拒绝绝对路径、盘符、UNC、反斜杠逃逸与任意 `..` 段。 */
export function assertSafeTarRelativePath(relPath) {
  if (typeof relPath !== 'string' || relPath === '' || relPath.includes(NUL)) throw new Error(`tar 含空或非法路径：${String(relPath)}`)
  const slashed = relPath.replace(/\\/g, '/')
  if (slashed.startsWith('/') || /^[A-Za-z]:/u.test(slashed)) throw new Error(`tar 含绝对路径：${relPath}`)
  const segments = slashed.split('/')
  if (segments.some(seg => seg === '..')) throw new Error(`tar 含越界路径（..）：${relPath}`)
  if (segments.some(seg => seg === '')) throw new Error(`tar 含空路径段：${relPath}`)
  return segments
}

function normalizedEntrySegments(entryPath) {
  let clean = entryPath.replace(/\\/g, '/')
  while (clean.startsWith('./')) clean = clean.slice(2)
  while (clean.endsWith('/')) clean = clean.slice(0, -1)
  if (clean === '') return []
  return assertSafeTarRelativePath(clean)
}

/** 计算条目的公共目录前缀，定位 package.json 所在根目录。 */
export function findTarPackageRoot(entries) {
  const fileEntries = entries.filter(entry => entry.type === '0' && !isPaxHeaderPath(entry.path))
  if (fileEntries.length === 0) throw new Error('tarball 解出来是空的（没有文件条目）')
  let commonDir
  const normalized = new Map()
  for (const entry of fileEntries) {
    const segments = normalizedEntrySegments(entry.path)
    normalized.set(entry, segments)
    const dir = segments.slice(0, -1)
    if (commonDir === undefined) { commonDir = dir; continue }
    let i = 0
    while (i < commonDir.length && i < dir.length && commonDir[i] === dir[i]) i += 1
    commonDir = commonDir.slice(0, i)
  }
  const prefix = (commonDir ?? []).join('/')
  const packageJsonPath = prefix === '' ? 'package.json' : `${prefix}/package.json`
  const matches = fileEntries.filter(entry => (normalized.get(entry) ?? []).join('/') === packageJsonPath)
  if (matches.length !== 1) throw new Error(`tarball 缺少唯一的顶层 package.json（期望 ${packageJsonPath}，命中 ${String(matches.length)} 处）`)
  return { prefix, packageJsonPath, manifestEntry: matches[0], normalized }
}

/** 定位顶层内某个文件（relPath 用 POSIX 分隔符，如 lib/index.js、package.json）。 */
export function findEntryUnderPrefix(entries, prefix, relPath) {
  const target = prefix === '' ? relPath : `${prefix}/${relPath}`
  const matches = entries.filter(entry => entry.type === '0' && normalizedKey(entry.path) === target)
  return matches.length === 1 ? matches[0] : undefined
}

function normalizedKey(entryPath) {
  let clean = entryPath.replace(/\\/g, '/')
  while (clean.startsWith('./')) clean = clean.slice(2)
  return clean
}

/**
 * 纯 Node 解开 tgz 到 targetDir（剥掉公共顶层目录前缀，支持根级文件或非 package/ 目录）。
 * 先完整校验所有条目路径与类型、解析 package.json，全部通过后才写盘，避免半物化。
 * @returns package.json 解析出的对象。
 */
export function extractTarGz(tarballBody, targetDir) {
  const entries = readTarGzEntries(tarballBody)
  const { prefix, manifestEntry } = findTarPackageRoot(entries)
  let meta
  try { meta = JSON.parse(manifestEntry.data.toString('utf8')) } catch (error) { throw new Error(`tarball 内 package.json 解析失败：${error.message}`) }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('tarball 内 package.json 不是对象')
  const rootResolved = resolve(targetDir)
  const writes = []
  const dirs = []
  for (const entry of entries) {
    if (isPaxHeaderPath(entry.path)) continue
    const segments = normalizedEntrySegments(entry.path)
    if (segments.length === 0) continue
    const segPrefix = prefix === '' ? [] : prefix.split('/')
    const underRoot = segPrefix.every((part, i) => segments[i] === part)
    if (!underRoot) throw new Error(`tarball 含公共前缀（${prefix || '<root>'}）之外的路径：${entry.path}`)
    const relSegments = segments.slice(segPrefix.length)
    if (relSegments.length === 0) continue
    const target = resolve(rootResolved, ...relSegments)
    if (target !== rootResolved && !target.startsWith(rootResolved + sep)) throw new Error(`tarball 含越界路径 ${entry.path}，拒绝解包`)
    if (target === rootResolved) continue
    if (entry.type === '5') dirs.push(target)
    else writes.push({ target, data: entry.data })
  }
  mkdirSync(rootResolved, { recursive: true })
  for (const dir of dirs) mkdirSync(dir, { recursive: true })
  for (const { target, data } of writes) {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, data)
  }
  return meta
}

export function readTarGzFile(tarballPath, options = {}) {
  return readTarGzEntries(readFileSync(tarballPath), options)
}
