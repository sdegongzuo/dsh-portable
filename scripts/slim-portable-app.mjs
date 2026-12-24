#!/usr/bin/env node
/**
 * 便携包 app 瘦身：移除随包 primary runtime 载荷、旧布局 pnpm 与多余语言包。
 *
 * 便携版改为直接使用系统 node / python / pnpm 后，不再需要
 * `resources/runtime/primary-runtime/dependencies/`（约 256–269 MB）。
 * 同时清理历史上游残留的 `resources/runtime/pnpm/` 与 Chromium 非中英文语言包。
 *
 * 安全口径：
 * - 只在**暂存副本**上运行（package-release-portable 与 package-desktop-portable 都是
 *   拷贝完 app 之后、zip 之前调用），输入 app 不动。
 * - 白名单语言包必须全部存在，缺一个就中止：Electron 找不到 en-US 会回退到内置默认，
 *   找不到 zh-CN 则中文用户界面变英文，这是可见的行为回退，不能静默发生。
 * - 运行时载荷不存在时按「无可清理」正常退出。
 */
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const allowed = ['--app']
function required(args, flag) {
  const index = args.indexOf(flag)
  if (index < 0 || !args[index + 1] || args[index + 1].startsWith('--')) throw Error(`缺少 ${flag} 的值`)
  if (args.lastIndexOf(flag) !== index) throw Error(`参数重复：${flag}`)
  return args[index + 1]
}

/** 保留的语言包：en-US 是 Electron 的回退基准，zh-CN 是默认用户语言。 */
const KEEP_LOCALES = ['zh-CN.pak', 'en-US.pak']
/** 便携包不再随包携带的 primary runtime 载荷（相对 app 目录）。 */
const PRIMARY_RUNTIME = join('resources', 'runtime', 'primary-runtime')
/** 旧布局残留的一份 pnpm（相对 app 目录）。 */
const LEGACY_PNPM = join('resources', 'runtime', 'pnpm')

function dirSize(dir) {
  let total = 0
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name)
      const info = statSync(full)
      if (info.isDirectory()) walk(full)
      else total += info.size
    }
  }
  walk(dir)
  return total
}

function slimLocales(app, excluded) {
  const dir = join(app, 'locales')
  if (!existsSync(dir)) return { removed: 0, bytes: 0, missing: [] }
  const missing = KEEP_LOCALES.filter(name => !existsSync(join(dir, name)))
  if (missing.length > 0) {
    throw Error(`locales 缺少保留语言包：${missing.join(', ')} —— 白名单不齐全就中止，不做静默行为回退`)
  }
  let removed = 0
  let bytes = 0
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.pak') || KEEP_LOCALES.includes(name)) continue
    const full = join(dir, name)
    if (!statSync(full).isFile()) continue
    bytes += statSync(full).size
    if (excluded) excluded.add(full)
    else rmSync(full)
    removed += 1
  }
  return { removed, bytes, missing: [] }
}

function removeRuntimeTree(app, rel, reason, excluded) {
  const dir = join(app, rel)
  if (!existsSync(dir)) return { removed: false, reason: '不存在', bytes: 0 }
  const stats = statSync(dir)
  const bytes = stats.isDirectory() ? dirSize(dir) : stats.size
  if (excluded) excluded.add(dir)
  else rmSync(dir, { recursive: true, force: true })
  return { removed: true, reason, bytes }
}

/**
 * 对一个 app 目录执行瘦身。导出供单测与打包脚本共用；CLI 只是薄壳。
 * @returns {{ locales: { removed: number, bytes: number }, runtimePayload: { removed: boolean, reason: string, bytes: number }, legacyPnpm: { removed: boolean, reason: string, bytes: number } }}
 */
export function slimApp(app) {
  if (!existsSync(app) || !statSync(app).isDirectory()) throw Error(`app 目录不存在：${app}`)
  return {
    locales: slimLocales(app),
    runtimePayload: removeRuntimeTree(app, PRIMARY_RUNTIME, '随包 primary runtime 载荷已移除（改用系统 node/python/pnpm）'),
    legacyPnpm: removeRuntimeTree(app, LEGACY_PNPM, '旧布局 pnpm 已移除（改用系统 pnpm）'),
  }
}

/** 只读核验复制排除项；返回 cpSync 过滤器，不删除、覆盖或移动输入文件。 */
export function planSlimAppCopy(app) {
  if (!existsSync(app) || !statSync(app).isDirectory()) throw Error(`app 目录不存在：${app}`)
  const excluded = new Set()
  const locales = slimLocales(app, excluded)
  const runtimePayload = removeRuntimeTree(app, PRIMARY_RUNTIME, '随包 primary runtime 载荷已移除', excluded)
  const legacyPnpm = removeRuntimeTree(app, LEGACY_PNPM, '旧布局 pnpm 已移除', excluded)
  return {
    excluded: [...excluded].map(path => relative(app, path)),
    skippedBytes: locales.bytes + runtimePayload.bytes + legacyPnpm.bytes,
    filter: path => ![...excluded].some(exclude => path === exclude || path.startsWith(exclude + sep)),
  }
}

function main() {
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length; i += 2) if (!allowed.includes(args[i])) throw Error(`未知参数：${args[i]}`)
  const app = required(args, '--app')
  const result = slimApp(app)
  const savedMB = (result.locales.bytes + result.runtimePayload.bytes + result.legacyPnpm.bytes) / 1048576
  console.log(JSON.stringify({
    app,
    locales: { kept: KEEP_LOCALES, removed: result.locales.removed, removedMB: Number((result.locales.bytes / 1048576).toFixed(1)) },
    runtimePayload: { removed: result.runtimePayload.removed, reason: result.runtimePayload.reason, removedMB: Number((result.runtimePayload.bytes / 1048576).toFixed(1)) },
    legacyPnpm: { removed: result.legacyPnpm.removed, reason: result.legacyPnpm.reason, removedMB: Number((result.legacyPnpm.bytes / 1048576).toFixed(1)) },
    savedMB: Number(savedMB.toFixed(1)),
  }))
}

/** CLI 入口带直跑守卫：打包脚本直接 `import { slimApp }` 复用逻辑，不再开子进程。 */
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    main()
  } catch (error) {
    console.error(`slim-portable-app: ${error.message}`)
    process.exitCode = 1
  }
}