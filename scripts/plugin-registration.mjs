/**
 * 出厂 profile 里「本插件怎么登记」的唯一真相源。
 *
 * 为什么需要它（2026-11-19 实测定位）：宿主的「安装插件」动作 `install_bundle` 就是
 * profile 目录里的 `pnpm add <spec>`，会**全量解析** profile 的 dependencies。本插件是
 * 本地构建产物、从未发布到 registry，所以登记写精确版本号（`"0.2.28"`）时，任何一次
 * 安装其它插件都会去 registry 拉它并 404。出厂登记因此改成 `file:` 相对路径，指向包根
 * `vendor\` 里那份不可变 tarball。
 *
 * 这段字面量原本散落在三个打包脚本、两个门禁脚本、单测和文档里共七八处，改一处漏三处
 * 的风险太高 —— 收敛到这里。**唯一允许拼接这条路径的地方就是本文件。**
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { findEntryUnderPrefix, findTarPackageRoot, readTarGzEntries } from './tar-utils.mjs'

/** profile 目录（`<包根>/home/profiles/desktop`）上三级回到包根，所以相对路径固定是这一段。 */
const SPEC_PREFIX = 'file:../../../vendor/'

export function pluginTarballName(pluginName, version) {
  return `${pluginName}-${version}.tgz`
}

/** 指向包根 `vendor/<tarballName>` 的 file: 登记。tarball 名必须不带目录分隔符。 */
export function pluginFileSpecForTarball(tarballName) {
  if (typeof tarballName !== 'string' || tarballName === '' || /[\\/]/u.test(tarballName)) {
    throw Error(`插件 tarball 名必须是单个文件名：${String(tarballName)}`)
  }
  return `${SPEC_PREFIX}${tarballName}`
}

export function pluginFileSpec(pluginName, version) {
  return pluginFileSpecForTarball(pluginTarballName(pluginName, version))
}

/** 登记值是否是「本插件指向包内 tarball」的 file: 写法（不校验文件是否真的存在）。 */
export function isPluginFileSpec(spec, pluginName, version) {
  return spec === pluginFileSpec(pluginName, version)
}

/**
 * 随包第三方插件是否本地源码打包、未发布到 npm：manifest 里只有 sourceCommit、没有 source。
 * 这类插件必须以 file: 指向包内 tarball；精确版本会让 profile 的任意一次 pnpm 解析 404。
 */
export function isLocalVendoredPlugin(plugin) {
  return plugin?.source === undefined
}

/** 随包第三方插件在出厂 profile 里的 dependencies 登记值。 */
export function vendoredPluginDependencySpec(plugin) {
  if (isLocalVendoredPlugin(plugin)) {
    if (typeof plugin?.tarball !== 'string' || plugin.tarball === '') {
      throw Error(`本地随包插件缺 manifest.tarball：${String(plugin?.name)}`)
    }
    return pluginFileSpecForTarball(plugin.tarball)
  }
  return plugin.version
}

/**
 * 把本地随包插件（未发布 npm）的不可变 tarball 复制到 `<stage>/vendor/`，
 * 供出厂 profile 的 file: 登记解析；npm 官方包不复制。
 */
export function stageLocalVendoredPluginTarballs({ plugins, stageDir, sourceDir }) {
  const staged = []
  for (const plugin of plugins) {
    if (!isLocalVendoredPlugin(plugin)) continue
    const src = join(sourceDir, plugin.tarball)
    if (!existsSync(src)) {
      throw Error(`vendor 缺本地随包插件 tarball：${plugin.tarball}（${plugin.name}）`)
    }
    const vendorDir = join(stageDir, 'vendor')
    mkdirSync(vendorDir, { recursive: true })
    copyFileSync(src, join(vendorDir, plugin.tarball))
    staged.push({ name: plugin.name, tarball: plugin.tarball, spec: vendoredPluginDependencySpec(plugin) })
  }
  return staged
}

/**
 * 校验随包第三方插件的 profile 登记与包内 tarball 自洽。
 * 返回 problems 数组，由调用方决定 fail-fast 或累计报告。
 */
export function checkVendoredPluginRegistrations({ root, plugins, profileManifest, profileDir: explicitProfileDir }) {
  const problems = []
  const profileDir = explicitProfileDir ?? join(root, 'home', 'profiles', 'desktop')
  for (const plugin of plugins) {
    const registered = profileManifest?.dependencies?.[plugin.name]
    const expected = vendoredPluginDependencySpec(plugin)
    if (registered !== expected) {
      problems.push(`随包第三方插件 ${plugin.name} 登记必须是 ${expected}（实际：${String(registered)}）`)
      continue
    }
    if (!isLocalVendoredPlugin(plugin)) continue
    const tarballPath = join(root, 'vendor', plugin.tarball)
    if (!existsSync(tarballPath)) {
      problems.push(`出厂包缺少本地随包插件 tarball：vendor/${plugin.tarball}（${plugin.name}）`)
      continue
    }
    const resolved = resolve(profileDir, registered.slice('file:'.length))
    if (resolved !== resolve(tarballPath)) {
      problems.push(`本地随包插件 ${plugin.name} 的登记路径没指到包内 tarball：解析为 ${resolved}，实际应为 ${resolve(tarballPath)}`)
    }
    const actual = 'sha512-' + createHash('sha512').update(readFileSync(tarballPath)).digest('base64')
    if (actual !== plugin.integrity) {
      problems.push(`本地随包插件 tarball 与 manifest.integrity 不一致：${plugin.name}（vendor/${plugin.tarball}）`)
    }
  }
  return problems
}

/**
 * 纯 Node 读 tarball 元信息（scripts/tar-utils.mjs），不依赖 python / 外部 tar，
 * 支持任意单根目录前缀或根级文件。返回 { version, hasIndex, hasPatch, hasFakeLlm, indexSha }。
 */
export function inspectPluginTarball(tarballPath) {
  try {
    const entries = readTarGzEntries(readFileSync(tarballPath))
    const { prefix, manifestEntry } = findTarPackageRoot(entries)
    const pkg = JSON.parse(manifestEntry.data.toString('utf8'))
    const indexEntry = findEntryUnderPrefix(entries, prefix, 'lib/index.js')
    const patchEntry = findEntryUnderPrefix(entries, prefix, 'cordis.patch.yml')
    const fakePrefix = prefix === '' ? 'lib/fake-llm' : `${prefix}/lib/fake-llm`
    const hasFakeLlm = entries.some((entry) => {
      if (entry.type !== '0') return false
      let clean = entry.path.replace(/\\/g, '/')
      while (clean.startsWith('./')) clean = clean.slice(2)
      return clean.startsWith(fakePrefix)
    })
    return {
      version: pkg.version,
      hasIndex: indexEntry !== undefined,
      hasPatch: patchEntry !== undefined,
      hasFakeLlm,
      indexSha: indexEntry === undefined ? undefined : createHash('sha256').update(indexEntry.data).digest('hex'),
    }
  } catch (error) {
    throw Error(`插件 tarball 读不出来（${tarballPath}）：${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 检查一个出厂包（解压后的便携目录）里本插件的登记与 tarball 是否自洽。
 * 不抛错，返回 problems 数组由调用方决定是 fail-fast 还是累计报告。
 *
 * `root` 是便携包根，`profileManifest` 是该包 `home/profiles/<name>/package.json` 的内容。
 * `profileDir` 可显式传入（`verify-portable --profile` 支持自定义 profile 名）。
 */
export function checkPluginRegistration({ root, pluginName, version, profileManifest, profileDir: explicitProfileDir }) {
  const problems = []
  const tarballName = pluginTarballName(pluginName, version)
  const tarballPath = join(root, 'vendor', tarballName)
  const expected = pluginFileSpec(pluginName, version)
  const registered = profileManifest?.dependencies?.[pluginName]
  const profileDir = explicitProfileDir ?? join(root, 'home', 'profiles', 'desktop')

  if (!existsSync(tarballPath)) {
    problems.push(`出厂包缺少插件 tarball：vendor/${tarballName}`)
    return { tarballName, tarballPath, expected, info: undefined, problems }
  }
  if (registered !== expected) {
    problems.push(`本插件登记必须是 ${expected}（实际：${String(registered)}）`)
    return { tarballName, tarballPath, expected, info: undefined, problems }
  }
  // 「字符串相等」不够：期望值与写入方用的是同一个字面量，一起写错会一起通过。
  // 再按 Node 的 path 语义解析一次，必须正好落在包内这份 tgz 上。
  const resolved = resolve(profileDir, registered.slice('file:'.length))
  if (resolved !== resolve(tarballPath)) {
    problems.push(`登记的相对路径没指到包内 tarball：解析为 ${resolved}，实际应为 ${resolve(tarballPath)}`)
  }

  let info
  try {
    info = inspectPluginTarball(tarballPath)
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error))
    return { tarballName, tarballPath, expected, info: undefined, problems }
  }
  if (info.version !== version) problems.push(`tarball 内版本是 ${String(info.version)}，与发布版本 ${version} 不一致`)
  if (!info.hasIndex || !info.hasPatch) {
    problems.push('tarball 缺 lib/index.js 或 cordis.patch.yml（残包：装上去会缺 ptc patch）')
  }
  if (info.hasFakeLlm) problems.push('tarball 含 fake-llm 测试模块')

  // 两条独立生成路径（插件 ZIP → node_modules / tarball）必须同源：残包或分叉的后果是
  // 用户第一次 install_bundle 就把本来正常的插件覆盖成另一份代码。
  const shippedIndex = join(profileDir, 'node_modules', pluginName, 'lib', 'index.js')
  if (existsSync(shippedIndex) && info.hasIndex) {
    const sha = createHash('sha256').update(readFileSync(shippedIndex)).digest('hex')
    if (sha !== info.indexSha) {
      problems.push('tarball 与出厂 node_modules 的 lib/index.js 不一致（两条生成路径已分叉，重装会换掉插件代码）')
    }
  }

  return { tarballName, tarballPath, expected, info, problems }
}
