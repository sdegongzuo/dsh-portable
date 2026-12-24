/**
 * 便携包瘦身脚本的守卫测试（scripts/slim-portable-app.mjs）。
 *
 * 便携版改为直接使用系统 node / python / pnpm 后，不再携带 `resources/runtime/primary-runtime`
 *（约 256–269 MB），同时清理旧布局 `resources/runtime/pnpm` 与多余 Chromium 语言包。
 * 这里重点守：
 *   1. 运行时载荷和旧布局 pnpm 必须删干净，中英文语言包和其余文件保留；
 *   2. 白名单语言包缺失时中止，不静默回退；
 *   3. 没有运行时载荷时按「无可清理」正常结束。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { slimApp } from '../scripts/slim-portable-app.mjs'

const LEGACY_PNPM = join('resources', 'runtime', 'pnpm')
const PRIMARY_RUNTIME = join('resources', 'runtime', 'primary-runtime')

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'slim-portable-app-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function write(rel: string, content: string) {
  const full = join(root, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content)
}

/** 造一个最小 app 树：locales 全量 + 随包 primary runtime + 旧布局 pnpm。 */
function seedApp() {
  write(join('locales', 'en-US.pak'), 'en-us')
  write(join('locales', 'zh-CN.pak'), 'zh-cn')
  write(join('locales', 'ja.pak'), 'ja')
  write(join('locales', 'de.pak'), 'de')
  for (const rel of ['node/bin/node.exe', 'python/python.exe', 'pnpm/bin/pnpm.mjs']) {
    write(join(PRIMARY_RUNTIME, 'dependencies', rel), `runtime-${rel}`)
  }
  for (const rel of ['dist/pnpm.mjs', 'dist/worker.js', 'package.json']) {
    write(join(LEGACY_PNPM, rel), `pnpm-${rel}`)
  }
}

function exists(rel: string) {
  try {
    statSync(join(root, rel))
    return true
  } catch {
    return false
  }
}

describe('slimApp 语言包', () => {
  it('只保留白名单中英文，其余 pak 删掉', () => {
    seedApp()
    const result = slimApp(root)
    expect(result.locales.removed).toBe(2)
    expect(exists(join('locales', 'en-US.pak'))).toBe(true)
    expect(exists(join('locales', 'zh-CN.pak'))).toBe(true)
    expect(exists(join('locales', 'ja.pak'))).toBe(false)
    expect(exists(join('locales', 'de.pak'))).toBe(false)
  })

  it('白名单语言包缺失时中止，且不动任何文件', () => {
    write(join('locales', 'ja.pak'), 'ja')
    expect(() => slimApp(root)).toThrow(/zh-CN.pak/)
    expect(exists(join('locales', 'ja.pak'))).toBe(true)
  })
})

describe('slimApp 运行时载荷', () => {
  it('删除 primary runtime 和旧布局 pnpm，保留其它文件', () => {
    seedApp()
    const result = slimApp(root)
    expect(result.runtimePayload.removed).toBe(true)
    expect(result.legacyPnpm.removed).toBe(true)
    expect(exists(PRIMARY_RUNTIME)).toBe(false)
    expect(exists(LEGACY_PNPM)).toBe(false)
    expect(exists(join('locales', 'zh-CN.pak'))).toBe(true)
  })

  it('基包没有运行时载荷时按无可清理正常结束', () => {
    write(join('locales', 'en-US.pak'), 'en-us')
    write(join('locales', 'zh-CN.pak'), 'zh-cn')
    const result = slimApp(root)
    expect(result.runtimePayload.removed).toBe(false)
    expect(result.legacyPnpm.removed).toBe(false)
  })
})

describe('slimApp CLI 直跑', () => {
  it('node 直接执行脚本也能瘦身成功（vitest 会给 require 垫片，导入级测试抓不到 CLI 崩溃）', () => {
    seedApp()
    const script = fileURLToPath(new URL('../scripts/slim-portable-app.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [script, '--app', root], { encoding: 'utf8' })
    expect(result.status, `CLI 非零退出：${result.stderr}`).toBe(0)
    const summary = JSON.parse(result.stdout)
    expect(summary.locales.removed).toBe(2)
    expect(summary.runtimePayload.removed).toBe(true)
    expect(summary.legacyPnpm.removed).toBe(true)
    expect(exists(PRIMARY_RUNTIME)).toBe(false)
    expect(exists(LEGACY_PNPM)).toBe(false)
  })
})