/**
 * 把 vendor/plugins/manifest.json 里登记的第三方插件与其运行时依赖物化为
 * profile node_modules 下的**真实文件**（symlink 会被桌面端校验直接拒）。
 *
 * 设计要点：
 *  · tarball 一律先按 manifest.integrity 做 sha512 校验再解包 —— vendor 里的 tgz
 *    被篡改/截断时在这里爆，而不是打包出一份带着坏插件的 zip。npm 官方包的 integrity
 *    与 registry dist.integrity 逐字节一致；带 sourceCommit 的源码构建条目是本地 npm pack
 *    产物自算值，只与仓库里那一份 tgz 自洽，不能跨机重建后来比对。
 *  · 解包是纯 Node（scripts/tar-utils.mjs：zlib + 512 字节 tar 头解析），不依赖 python
 *    或外部 tar；symlink/hardlink 条目直接报错拒绝，不 warn 跳过留下半物化目录。
 *  · 运行时依赖（如 dsh-context 的 zod）按 npm 的嵌套规则落在
 *    node_modules/<插件>/node_modules/<依赖>/ —— profile 顶层 node_modules
 *    只出现「登记过的插件」，语义与「dependencies = 插件注册表」一致。
 *
 * 用法：
 *   node scripts/materialize-vendored-plugins.mjs --profile-dir <profile 目录>
 *   node scripts/materialize-vendored-plugins.mjs --check   # 只校验 vendor 完整性，不写盘
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { extractTarGz as extractTarball } from './tar-utils.mjs'
import { applySidebarCordis42Compatibility, applySidebarHostCompatibility, SIDEBAR_CORDIS42_PATCH, SIDEBAR_COMPATIBILITY_PATCH } from './sidebar-host-compatibility.mjs'
import { applyCodingOAuthLibraryCompatibility, applyCodingOAuthPatchCompatibility, CODING_OAUTH_LIBRARY_COMPAT, CODING_OAUTH_PATCH_COMPAT } from './coding-oauth-patch-compat.mjs'
import { applySidebarSurfaceMigration, SIDEBAR_SURFACE_MIGRATION } from './sidebar-surface-migration.mjs'
import { applyWorkbuddyContext300k, WORKBUDDY_CONTEXT_300K_PATCH } from './workbuddy-context-300k.mjs'
import { materializeVendoredRuntime, readVendoredRuntimeLock } from './vendored-runtime-lock.mjs'

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..')
const VENDOR_DIR = join(ROOT, 'vendor', 'plugins')

/* ---------- 参数 ---------- */

const args = process.argv.slice(2)
function readArg(name) {
  const index = args.indexOf(`--${name}`)
  return index !== -1 ? args[index + 1] : undefined
}
const profileDirArg = readArg('profile-dir')
const checkOnly = args.includes('--check')

/* ---------- 校验与解包 ---------- */

function verifyTarball(tarball, expectedIntegrity) {
  const body = readFileSync(tarball)
  const actual = 'sha512-' + createHash('sha512').update(body).digest('base64')
  if (actual !== expectedIntegrity) {
    throw new Error(`sha512 不匹配：${tarball}\n  期望 ${expectedIntegrity}\n  实际 ${actual}`
      + '\n  vendor 里的 tgz 与 manifest 登记不一致 —— 换包必须连校验值一起换。')
  }
  return body
}


/* ---------- 主流程 ---------- */

const manifestPath = join(VENDOR_DIR, 'manifest.json')
if (!existsSync(manifestPath)) throw new Error(`缺少 ${manifestPath} —— vendor 目录不完整`)
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const lockedRuntimes = new Map()

// 先整体校验（哪怕只物化一个插件，所有 tgz 的完整性都过一遍 —— 便宜，且坏得早好过坏得晚）
for (const item of [...manifest.plugins, ...manifest.dependencies]) {
  const tarball = join(VENDOR_DIR, item.tarball)
  if (!existsSync(tarball)) throw new Error(`vendor 缺 tarball：${tarball}`)
  verifyTarball(tarball, item.integrity)
}
for (const plugin of manifest.plugins) {
  if (plugin.runtimeLock) lockedRuntimes.set(plugin.name, readVendoredRuntimeLock(VENDOR_DIR, plugin.runtimeLock, verifyTarball))
}
console.log(`vendor 完整性校验通过（${manifest.plugins.length} 插件 + ${manifest.dependencies.length} 依赖）`)
if (checkOnly) process.exit(0)

if (profileDirArg === undefined) {
  console.error('用法: node scripts/materialize-vendored-plugins.mjs --profile-dir <profile 目录> | --check')
  process.exit(1)
}
const nodeModulesDir = join(resolve(profileDirArg), 'node_modules')
mkdirSync(nodeModulesDir, { recursive: true })

for (const plugin of manifest.plugins) {
  const pluginDir = join(nodeModulesDir, plugin.name)
  if (existsSync(pluginDir)) {
    throw new Error(`${pluginDir} 已存在 —— 物化脚本只负责从零铺；已装目录交给增量更新流程处理，不静默覆盖。`)
  }
  const meta = extractTarball(verifyTarball(join(VENDOR_DIR, plugin.tarball), plugin.integrity), pluginDir)
  if (meta?.name !== plugin.name || meta?.version !== plugin.version) {
    throw new Error(`tarball 身份对不上：期望 ${plugin.name}@${plugin.version}，实际 ${meta?.name}@${meta?.version}`)
  }
  // client 标记必须与包内实际 client half 一致：`dsh.client` 声明 + `exports["./client"]`。
  // 纯后端插件（如 dsh-llm-xai-oauth）两者皆无，必须标 client:false —— 否则发布门禁
  // verify-release-portable 会误以为它该出现在客户端加载图里（2026-11-19 v0.2.28 两次
  // CI 失败即为此）。这条把「填错标记」在物化阶段就挡住，不等到 CI 真宿主验证才暴露。
  const hasClient = meta?.dsh?.client !== undefined && meta?.exports?.['./client'] !== undefined
  if (plugin.client !== undefined && plugin.client !== hasClient) {
    throw new Error(`client 标记与包内容不符：${plugin.name} 的 manifest.client=${plugin.client}，但包内 `
      + `dsh.client=${meta?.dsh?.client !== undefined} / exports["./client"]=${meta?.exports?.['./client'] !== undefined}`)
  }
  console.log(`+ node_modules/${plugin.name}@${plugin.version}`)
  const locked = lockedRuntimes.get(plugin.name)
  if (locked) {
    materializeVendoredRuntime(pluginDir, locked, extractTarball)
    console.log(`+ ${plugin.name} 隔离运行时（${locked.length} 个固定依赖，不执行安装脚本）`)
  }

  if (plugin.hostCompatibility !== undefined) {
    if (plugin.hostCompatibility === SIDEBAR_COMPATIBILITY_PATCH) {
      const receipt = applySidebarHostCompatibility(pluginDir)
      console.log(`+ ${plugin.name} 宿主兼容：${receipt.patch ?? '已适配'}`)
    } else if (plugin.hostCompatibility === SIDEBAR_CORDIS42_PATCH) {
      const receipt = applySidebarCordis42Compatibility(pluginDir)
      console.log(receipt.unchanged === true
        ? `+ ${plugin.name} 宿主兼容：上游已兼容 connection 栅栏，无需改动`
        : `+ ${plugin.name} 宿主兼容：栅栏改判 requestRejection 存在性（${receipt.patch}）`)
    } else {
      throw new Error(`未知宿主兼容补丁：${plugin.hostCompatibility}`)
    }
  }

  if (plugin.patchCompatibility !== undefined) {
    if (plugin.patchCompatibility !== CODING_OAUTH_PATCH_COMPAT) {
      throw new Error(`未知 patch 兼容补丁：${plugin.patchCompatibility}`)
    }
    const receipt = applyCodingOAuthPatchCompatibility(pluginDir)
    console.log(receipt.unchanged === true
      ? `+ ${plugin.name} 出厂补丁：上游已不写默认模型，无需改动`
      : `+ ${plugin.name} 出厂补丁：剥除预设默认模型（${receipt.patch}）`)
  }

  if (plugin.surfaceCompatibility !== undefined) {
    if (plugin.surfaceCompatibility !== SIDEBAR_SURFACE_MIGRATION) {
      throw new Error(`未知 surface 迁移补丁：${plugin.surfaceCompatibility}`)
    }
    const receipt = applySidebarSurfaceMigration(pluginDir)
    console.log(receipt.unchanged === true
      ? `+ ${plugin.name} surface 迁移：上游已自行适配，无需改动`
      : `+ ${plugin.name} surface 迁移：./surface 子路径改根导入（${receipt.surfacePatch}）`)
  }

  if (plugin.libraryCompatibility !== undefined) {
    if (plugin.libraryCompatibility !== CODING_OAUTH_LIBRARY_COMPAT) {
      throw new Error(`未知 bundle 兼容补丁：${plugin.libraryCompatibility}`)
    }
    const receipt = applyCodingOAuthLibraryCompatibility(pluginDir)
    console.log(receipt.unchanged === true
      ? `+ ${plugin.name} 出厂补丁：上游已兼容 dsh-llm 导出，无需改动`
      : `+ ${plugin.name} 出厂补丁：内联 assertUsableApiKey（${receipt.libraryPatch}）`)
  }

  if (plugin.uiCompatibility !== undefined) {
    if (plugin.uiCompatibility !== WORKBUDDY_CONTEXT_300K_PATCH) {
      throw new Error(`未知 UI 补丁：${plugin.uiCompatibility}`)
    }
    const receipt = applyWorkbuddyContext300k(pluginDir)
    console.log(receipt.unchanged === true
      ? `+ ${plugin.name} UI 补丁：已打过，无需改动`
      : `+ ${plugin.name} UI 补丁：上下文预算加 300K 档并设为默认（${receipt.uiPatch}）`)
  }

  // 该插件声明的运行时依赖，按 npm 嵌套规则落到插件自己的 node_modules 下
  for (const depName of plugin.runtimeDependencies ?? []) {
    const dep = manifest.dependencies.find(item => item.name === depName)
    if (dep === undefined) throw new Error(`manifest.dependencies 缺 ${depName}（${plugin.name} 声明依赖它）`)
    const depDir = join(pluginDir, 'node_modules', dep.name)
    const depMeta = extractTarball(verifyTarball(join(VENDOR_DIR, dep.tarball), dep.integrity), depDir)
    if (depMeta?.name !== dep.name || depMeta?.version !== dep.version) {
      throw new Error(`依赖 tarball 身份对不上：期望 ${dep.name}@${dep.version}，实际 ${depMeta?.name}@${depMeta?.version}`)
    }
    console.log(`+ node_modules/${plugin.name}/node_modules/${dep.name}@${dep.version}`)
  }
}
