/** 随包插件登记：未发布 npm 的本地插件必须以 file: 指向包内 tarball。 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

const { buildRoot } = await import(new URL('../scripts/local-env.mjs', import.meta.url).href)
const {
  checkVendoredPluginRegistrations,
  pluginFileSpecForTarball,
  stageLocalVendoredPluginTarballs,
  vendoredPluginDependencySpec,
} = await import(new URL('../scripts/plugin-registration.mjs', import.meta.url).href)

const npmPlugin = { name: 'dsh-better-sidebar', version: '0.35.1', tarball: 'dsh-better-sidebar-0.35.1.tgz', source: 'https://registry.npmjs.org/...' }
const localPlugin = { name: '@sdegongzuo/dsh-rtk', version: '3.0.0', tarball: 'sdegongzuo-dsh-rtk-3.0.0.tgz', sourceCommit: 'abc' }

function fixture(plugins: Record<string, unknown>[], tarballs: Record<string, Buffer> = {}) {
  const root = mkdtempSync(join(buildRoot(), 'plugin-registration-test-'))
  const profileDir = join(root, 'home', 'profiles', 'desktop')
  mkdirSync(join(root, 'vendor'), { recursive: true })
  mkdirSync(profileDir, { recursive: true })
  for (const [name, body] of Object.entries(tarballs)) writeFileSync(join(root, 'vendor', name), body)
  const profileManifest = {
    dependencies: Object.fromEntries(plugins.map(plugin => [(plugin as { name: string }).name, vendoredPluginDependencySpec(plugin)])),
  }
  return { root, profileDir, profileManifest }
}

describe('随包第三方插件的 profile 登记', () => {
  it('npm 官方包保持精确版本，本地未发布包走 file: 且支持 scoped tarball 名', () => {
    expect(vendoredPluginDependencySpec(npmPlugin)).toBe('0.35.1')
    expect(vendoredPluginDependencySpec(localPlugin)).toBe('file:../../../vendor/sdegongzuo-dsh-rtk-3.0.0.tgz')
    expect(() => pluginFileSpecForTarball('@sdegongzuo/dsh-rtk-3.0.0.tgz')).toThrow('单个文件名')
  })

  it('只把本地随包插件的 tarball 复制到暂存包根 vendor', () => {
    const sourceDir = mkdtempSync(join(buildRoot(), 'plugin-registration-source-'))
    const stageDir = mkdtempSync(join(buildRoot(), 'plugin-registration-stage-'))
    writeFileSync(join(sourceDir, localPlugin.tarball), 'local')
    writeFileSync(join(sourceDir, npmPlugin.tarball), 'npm')
    const staged = stageLocalVendoredPluginTarballs({ plugins: [localPlugin, npmPlugin], stageDir, sourceDir })
    expect(staged).toEqual([{ name: localPlugin.name, tarball: localPlugin.tarball, spec: 'file:../../../vendor/sdegongzuo-dsh-rtk-3.0.0.tgz' }])
    expect(existsSync(join(stageDir, 'vendor', localPlugin.tarball))).toBe(true)
    expect(existsSync(join(stageDir, 'vendor', npmPlugin.tarball))).toBe(false)
  })

  it('校验通过，并拒绝本地插件退回精确版本、缺 tarball 或 integrity 不符', () => {
    const body = Buffer.from('rtk tarball')
    const integrity = 'sha512-' + createHash('sha512').update(body).digest('base64')
    const local = { ...localPlugin, integrity }
    const { root, profileDir, profileManifest } = fixture([npmPlugin, local], { [local.tarball]: body })
    expect(checkVendoredPluginRegistrations({ root, plugins: [npmPlugin, local], profileManifest, profileDir })).toEqual([])

    const exact = { ...profileManifest, dependencies: { ...profileManifest.dependencies, [local.name]: local.version } }
    expect(checkVendoredPluginRegistrations({ root, plugins: [npmPlugin, local], profileManifest: exact, profileDir })[0])
      .toContain('登记必须是 file:../../../vendor/sdegongzuo-dsh-rtk-3.0.0.tgz')

    const missing = fixture([npmPlugin, local])
    expect(checkVendoredPluginRegistrations({ root: missing.root, plugins: [npmPlugin, local], profileManifest: missing.profileManifest, profileDir: missing.profileDir })[0])
      .toContain('缺少本地随包插件 tarball')

    const tampered = { ...local, integrity: integrity.replace(/=+$/u, '') + 'x' }
    const tamperedManifest = { ...profileManifest, dependencies: { ...profileManifest.dependencies, [local.name]: vendoredPluginDependencySpec(tampered) } }
    expect(checkVendoredPluginRegistrations({ root, plugins: [npmPlugin, tampered], profileManifest: tamperedManifest, profileDir })[0])
      .toContain('manifest.integrity 不一致')
  })

  it('仓库 manifest 里所有未发布 npm 的随包插件都按 file: 登记', () => {
    const manifest = JSON.parse(readFileSync(new URL('../vendor/plugins/manifest.json', import.meta.url), 'utf8'))
    const localNames = manifest.plugins.filter((plugin: { source?: string }) => plugin.source === undefined).map((plugin: { name: string }) => plugin.name)
    expect(localNames).toContain('@sdegongzuo/dsh-rtk')
    expect(localNames).toContain('dsh-elevate-plugin')
    for (const name of localNames) {
      const plugin = manifest.plugins.find((item: { name: string }) => item.name === name)
      expect(vendoredPluginDependencySpec(plugin)).toMatch(/^file:\.\.\/\.\.\/\.\.\/vendor\/[^/]+$/u)
    }
  })

  it('manifest.dependencies 无未被 runtimeDependencies 引用的孤儿依赖，且反向引用齐全', () => {
    const manifest = JSON.parse(readFileSync(new URL('../vendor/plugins/manifest.json', import.meta.url), 'utf8'))
    const declared = new Set(manifest.dependencies.map((item: { name: string }) => item.name))
    const referenced = new Set(manifest.plugins.flatMap((plugin: { runtimeDependencies?: string[] }) => plugin.runtimeDependencies ?? []))
    for (const name of declared) expect(referenced.has(name), `孤儿依赖：${name}`).toBe(true)
    for (const name of referenced) expect(declared.has(name), `缺少依赖声明：${name}`).toBe(true)
  })
})

/* ---------- 纯 Node tar 读取（inspectPluginTarball / tar-utils） ---------- */

interface TarSpec { path: string, content?: string, type?: string, prefix?: string, linkname?: string, base256?: boolean }

function tarHeader(spec: TarSpec, size: number): Buffer {
  const h = Buffer.alloc(512)
  const writeStr = (s: string, off: number, max: number) => { const b = Buffer.from(s, 'utf8'); b.copy(h, off, 0, Math.min(max, b.length)) }
  writeStr(spec.path, 0, 100)
  writeStr('0000644\0', 100, 8)
  writeStr('0000000\0', 108, 8)
  writeStr('0000000\0', 116, 8)
  if (spec.base256) { h[124] = 0x80; h.writeBigUInt64BE(BigInt(size), 128) }
  else writeStr(size.toString(8).padStart(11, '0') + '\0', 124, 12)
  writeStr('00000000000\0', 136, 12)
  writeStr('        ', 148, 8)
  h[156] = spec.type ? spec.type.charCodeAt(0) : '0'.charCodeAt(0)
  writeStr(spec.linkname ?? '', 157, 100)
  writeStr('ustar\0', 257, 6)
  writeStr('00', 263, 2)
  writeStr(spec.prefix ?? '', 345, 155)
  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += h[i]!
  writeStr(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  return h
}

function tarBlock(data: Buffer): Buffer {
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([data, pad])
}

function paxRecord(key: string, value: string): Buffer {
  let len = Buffer.byteLength(key) + Buffer.byteLength(value) + 3
  while (Buffer.byteLength(`${String(len)} ${key}=${value}\n`) !== len) len += 1
  return Buffer.from(`${String(len)} ${key}=${value}\n`, 'utf8')
}

function makeTarGz(specs: TarSpec[], extraRaw?: Buffer): Buffer {
  const chunks: Buffer[] = []
  for (const spec of specs) {
    const data = Buffer.from(spec.content ?? '', 'utf8')
    if (spec.path.length > 100 && !spec.prefix) {
      const pax = paxRecord('path', spec.path)
      chunks.push(tarHeader({ path: 'PaxHeader/0', type: 'x' }, pax.length), tarBlock(pax))
    }
    chunks.push(tarHeader(spec, data.length), tarBlock(data))
  }
  if (extraRaw) chunks.push(extraRaw)
  chunks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(chunks))
}

const tarSpecsFixture = (root: string): TarSpec[] => [
  { path: `${root}/package.json`, content: JSON.stringify({ name: 'demo', version: '1.2.3' }) },
  { path: `${root}/cordis.patch.yml`, content: '[]' },
  { path: `${root}/lib/index.js`, content: 'export default 42' },
]

describe('纯 Node tarball 元信息读取与安全解包', () => {
  it('支持非 package/ 前缀与多层前缀，且 PATH 置空时不依赖 python', async () => {
    const { inspectPluginTarball } = await import(new URL('../scripts/plugin-registration.mjs', import.meta.url).href)
    const root = mkdtempSync(join(buildRoot(), 'tar-inspect-'))
    const tgz = join(root, 'nested.tgz')
    writeFileSync(tgz, makeTarGz(tarSpecsFixture('release/bundle')))
    const savedPath = process.env.PATH
    process.env.PATH = ''
    try {
      const info = inspectPluginTarball(tgz)
      expect(info.version).toBe('1.2.3')
      expect(info.hasIndex).toBe(true)
      expect(info.hasPatch).toBe(true)
      expect(info.hasFakeLlm).toBe(false)
      expect(info.indexSha).toBe(createHash('sha256').update('export default 42').digest('hex'))
    } finally {
      if (savedPath === undefined) delete process.env.PATH
      else process.env.PATH = savedPath
    }
  })

  it('支持根级 package.json/lib/index.js（无顶层目录）', async () => {
    const { inspectPluginTarball } = await import(new URL('../scripts/plugin-registration.mjs', import.meta.url).href)
    const root = mkdtempSync(join(buildRoot(), 'tar-root-'))
    const tgz = join(root, 'root.tgz')
    writeFileSync(tgz, makeTarGz(tarSpecsFixture('').map(s => ({ ...s, path: s.path.replace(/^\//u, '') }))))
    const info = inspectPluginTarball(tgz)
    expect(info.version).toBe('1.2.3')
    expect(info.hasIndex).toBe(true)
    expect(info.hasPatch).toBe(true)
  })

  it('PAX 长路径、ustar prefix 拼接、GNU longname 与 base-256 size 都能解析', async () => {
    const tarUtils = await import(new URL('../scripts/tar-utils.mjs', import.meta.url).href)
    const longPath = 'pkg/' + 'a'.repeat(120) + '/package.json'
    const base256Body = makeTarGz([{ path: 'pkg/big.txt', content: 'x', base256: true }])
    expect(tarUtils.readTarGzEntries(base256Body).find((e: { path: string }) => e.path === 'pkg/big.txt')?.size).toBe(1)
    const paxBuf = makeTarGz([
      { path: longPath, content: JSON.stringify({ name: 'long', version: '9.0.0' }) },
      { path: 'index.js', content: 'x', prefix: 'pkg/ustar' },
    ])
    const entries = tarUtils.readTarGzEntries(paxBuf)
    expect(entries.map((e: { path: string }) => e.path)).toContain(longPath)
    expect(entries.map((e: { path: string }) => e.path)).toContain('pkg/ustar/index.js')
    const gnuName = Buffer.from('pkg-gnu/' + 'b'.repeat(130) + '/index.js\0', 'utf8')
    const gnuTar = Buffer.concat([
      tarHeader({ path: '././@LongLink', type: 'L' }, gnuName.length), tarBlock(gnuName),
      tarHeader({ path: 'short' }, 1), tarBlock(Buffer.from('y')),
      Buffer.alloc(1024),
    ])
    const rawEntries = tarUtils.parseTarArchive(gnuTar)
    expect(rawEntries.map((e: { path: string }) => e.path)).toEqual(['pkg-gnu/' + 'b'.repeat(130) + '/index.js'])
    // PAX 扩展头真实二进制块也要覆盖（构造 length 字段含多字节字符的 path= 记录）
    const utf8Pax = paxRecord('path', 'pkg/中文目录/package.json')
    const utf8Tar = Buffer.concat([
      tarHeader({ path: 'PaxHeader/1', type: 'x' }, utf8Pax.length), tarBlock(utf8Pax),
      tarHeader({ path: 'package.json' }, 2), tarBlock(Buffer.from('{}')),
      Buffer.alloc(1024),
    ])
    expect(tarUtils.parseTarArchive(utf8Tar).map((e: { path: string }) => e.path)).toEqual(['pkg/中文目录/package.json'])
  })

  it('tarball 含 symlink/hardlink 时直接报错，不静默跳过也不写半物化目录', async () => {
    const { inspectPluginTarball } = await import(new URL('../scripts/plugin-registration.mjs', import.meta.url).href)
    const tarUtils = await import(new URL('../scripts/tar-utils.mjs', import.meta.url).href)
    const root = mkdtempSync(join(buildRoot(), 'tar-symlink-'))
    for (const type of ['2', '1']) {
      const tgz = join(root, `link-${type}.tgz`)
      const body = makeTarGz([...tarSpecsFixture('package'), { path: 'package/lib/evil', content: '', type, linkname: '../../outside' }])
      writeFileSync(tgz, body)
      expect(() => inspectPluginTarball(tgz)).toThrow(/不允许的链接条目/u)
      const out = join(root, `out-${type}`)
      expect(() => tarUtils.extractTarGz(body, out)).toThrow(/不允许的链接条目/u)
      expect(existsSync(out)).toBe(false)
    }
  })

  it('拒绝 zip-slip（.. / 绝对路径 / 盘符）与损坏 checksum', async () => {
    const tarUtils = await import(new URL('../scripts/tar-utils.mjs', import.meta.url).href)
    for (const bad of ['package/../../evil.txt', 'package/../evil.txt', '/abs/evil.txt', 'C:/evil.txt', 'pkg/..\\evil.txt']) {
      const body = makeTarGz([...tarSpecsFixture('package'), { path: bad, content: 'bad' }])
      const outDir = join(mkdtempSync(join(buildRoot(), 'tar-slip-')), 'out')
      expect(() => tarUtils.extractTarGz(body, outDir)).toThrow(/越界|绝对路径/u)
      expect(existsSync(outDir)).toBe(false)
    }
    const broken = makeTarGz(tarSpecsFixture('package'))
    const raw = gunzipSync(broken)
    raw[0] = (raw[0] ?? 0) ^ 0x01
    expect(() => tarUtils.parseTarArchive(raw)).toThrow(/checksum/u)
  })
})
