/** 随包插件登记：未发布 npm 的本地插件必须以 file: 指向包内 tarball。 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
})
