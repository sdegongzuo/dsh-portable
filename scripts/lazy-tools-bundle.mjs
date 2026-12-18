/**
 * 内置按需加载插件 dsh-lazy-tools 的打包与物化唯一真相源。
 *
 * 两个便携打包脚本（package-desktop-portable.mjs / package-release-portable.mjs）
 * 共享此模块：
 *   1. 把 packages/dsh-lazy-tools/ 打成不可变 tarball 放到 `<stage>/vendor/`；
 *   2. 把真实文件复制到 `<profileDir>/node_modules/dsh-lazy-tools/`；
 *   3. 返回给 profile package.json 的 `file:../../../vendor/...` 登记信息，避免
 *      install_bundle 时 pnpm add 向 npmjs.org 解析本地未发布包 404。
 */
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pluginFileSpec, pluginTarballName } from './plugin-registration.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const LAZY_TOOLS_DIR = join(ROOT, 'packages', 'dsh-lazy-tools')

export function readLazyToolsMeta() {
  const pkg = JSON.parse(readFileSync(join(LAZY_TOOLS_DIR, 'package.json'), 'utf8'))
  const name = pkg.name
  const version = pkg.version
  return {
    name,
    version,
    tarballName: pluginTarballName(name, version),
    spec: pluginFileSpec(name, version),
  }
}

/**
 * 把 dsh-lazy-tools 打包到 `<stage>/vendor/` 并物化真实文件到 `<profileDir>/node_modules/dsh-lazy-tools/`。
 */
export function stageLazyToolsPlugin({ stageDir, profileDir }) {
  const meta = readLazyToolsMeta()
  const vendorDir = join(stageDir, 'vendor')
  mkdirSync(vendorDir, { recursive: true })
  const tarballPath = join(vendorDir, meta.tarballName)

  const pack = spawnSync('python', ['-c',
    'import os, sys, tarfile\n'
    + 'src, out = sys.argv[1], sys.argv[2]\n'
    + 'files = ["package.json", "cordis.patch.yml", os.path.join("lib", "index.js"), os.path.join("lib", "index.d.ts")]\n'
    + 'with tarfile.open(out, "w:gz") as tf:\n'
    + '  for rel in files:\n'
    + '    tf.add(os.path.join(src, rel), arcname="package/" + rel.replace("\\\\", "/"))\n',
    LAZY_TOOLS_DIR, tarballPath,
  ], { encoding: 'utf8' })
  if (pack.status !== 0) {
    const detail = (pack.stderr ?? '').trim() || (pack.error instanceof Error ? pack.error.message : '未知错误')
    throw new Error(`dsh-lazy-tools tarball 生成失败：${detail}`)
  }

  const targetDir = join(profileDir, 'node_modules', meta.name)
  mkdirSync(targetDir, { recursive: true })
  cpSync(join(LAZY_TOOLS_DIR, 'package.json'), join(targetDir, 'package.json'))
  cpSync(join(LAZY_TOOLS_DIR, 'cordis.patch.yml'), join(targetDir, 'cordis.patch.yml'))
  cpSync(join(LAZY_TOOLS_DIR, 'lib'), join(targetDir, 'lib'), { recursive: true })

  return { ...meta, tarballPath, targetDir }
}
