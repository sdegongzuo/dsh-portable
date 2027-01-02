/**
 * 桌面本体补丁根因修复守卫测试（遥测作用域、browserHost 精简目录与脚本校验、
 * PTC retiredOwners 释放追踪、tool-pwsh 共享提权 schema、pnpm 不经 cmd.exe 调用）。
 *
 * 与 bundle-patch.test.ts 的分工：这里尽量执行补丁里的真实函数体（transpile + vm / 真实子进程），
 * 并对 retiredOwners 做源码变异反向验证，防止「断言只看字符串、改坏逻辑照样绿」。
 */
import { spawnSync } from 'node:child_process'
import * as nodeFs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import * as nodeOs from 'node:os'
import { tmpdir } from 'node:os'
import * as nodePath from 'node:path'
import { basename, delimiter, dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'

const patch = readFileSync(new URL('../docs/harness-desktop-build.patch', import.meta.url), 'utf8')

function patchSection(file: string): string {
  const header = `diff --git a/${file} b/${file}`
  const start = patch.indexOf(header)
  if (start < 0) throw new Error(`补丁缺少文件段：${file}`)
  const end = patch.indexOf('\ndiff --git ', start + header.length)
  return patch.slice(start, end < 0 ? undefined : end)
}

function addedLines(section: string): string {
  return section.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1)).join('\n')
}

function runTsInVm(source: string, requireImpl: (name: string) => unknown, extraGlobals: Record<string, unknown> = {}) {
  const script = transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 } }).outputText
  const exportsObj: Record<string, any> = {}
  runInNewContext(script, { exports: exportsObj, module: { exports: exportsObj }, require: requireImpl, ...extraGlobals })
  return exportsObj
}

function expectThrowsMatch(fn: () => unknown, pattern: RegExp): void {
  let caught: unknown
  let threw = false
  try { fn() } catch (error) { threw = true; caught = error }
  expect(threw, `预期抛出匹配 ${String(pattern)} 的错误，但正常返回了`).toBe(true)
  const message = caught !== null && typeof caught === 'object' && 'message' in caught ? String((caught as { message: unknown }).message) : String(caught)
  expect(message).toMatch(pattern)
}

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }) } catch { /* 尽力清理 */ }
  }
})

describe('根因 1：cordis.patch.yml 遥测作用域与右侧栏注释', () => {
  const EXPECTED_DISABLED = `ctx.get('profileContext')?.name === 'desktop' || (ctx.get('profileContext')?.name !== 'web' || !ctx.get('profileContext')?.runtimeVersion)`

  it('desktop-product-telemetry 与 product-analytics 只在 desktop 与非 runtime web 关闭，web 有 runtimeVersion 保持开启', () => {
    const section = patchSection('packages/bundle/web-app/cordis.patch.yml')
    // 每个 id 块内只取新增 disabled 属性行，避免跨块匹配到其它 desktop 停用行。
    const blockDisabled = (id: string): string => {
      const start = section.indexOf(`id: ${id}`)
      expect(start, `缺少 ${id} 行`).toBeGreaterThan(0)
      const block = addedLines(section.slice(start, start + 700))
      const disabledLines = block.split('\n').filter(line => line.trim().startsWith('disabled:'))
      expect(disabledLines, `${id} 必须恰有一个新增 disabled 覆盖`).toHaveLength(1)
      return disabledLines[0]!.trim().replace(/^disabled:\s*/u, '')
    }
    expect(blockDisabled('desktop-product-telemetry')).toBe(`!!js "${EXPECTED_DISABLED}"`)
    expect(blockDisabled('product-analytics')).toBe(`!!js "${EXPECTED_DISABLED}"`)
    const telemetryExprs = [EXPECTED_DISABLED, EXPECTED_DISABLED]

    const truthTable: Array<{ profile: Record<string, unknown>; expected: boolean }> = [
      { profile: { name: 'desktop', runtimeVersion: '1.0.0' }, expected: true },
      { profile: { name: 'desktop' }, expected: true },
      { profile: { name: 'web', runtimeVersion: '1.0.0' }, expected: false },
      { profile: { name: 'web', runtimeVersion: '' }, expected: true },
      { profile: { name: 'headless', runtimeVersion: '1.0.0' }, expected: true },
    ]
    for (const { profile, expected } of truthTable) {
      const value = runInNewContext(telemetryExprs[0]!, { ctx: { get: (key: string) => key === 'profileContext' ? profile : undefined } })
      expect(value, `profile=${JSON.stringify(profile)}`).toBe(expected)
    }
    // 反向鉴别：上游原式对 desktop 为 false（开启），本修复对 desktop 为 true（关闭），两者不可混淆。
    const upstream = "ctx.get('profileContext')?.name !== 'desktop' && (ctx.get('profileContext')?.name !== 'web' || !ctx.get('profileContext')?.runtimeVersion)"
    const desktop = { name: 'desktop', runtimeVersion: '1.0.0' }
    expect(runInNewContext(upstream, { ctx: { get: () => desktop } })).toBe(false)
    expect(runInNewContext(telemetryExprs[0]!, { ctx: { get: () => desktop } })).toBe(true)
  })

  it('ui-sidebar-browser 恒 true 但注释说明非 desktop 上游本就停用', () => {
    const section = patchSection('packages/bundle/web-app/cordis.patch.yml')
    const idx = section.indexOf('id: ui-sidebar-browser')
    const block = section.slice(idx, idx + 300)
    expect(block).toContain('disabled: true')
    expect(block).toContain('非 desktop 上游默认即停用')
  })
})

describe('根因 2：browserHost 精简目录与 DSH_BROWSER_ELECTRON_HOST 校验', () => {
  const portableSource = addedLines(patchSection('apps/desktop/src/portable-data.ts'))
  const portable = runTsInVm(portableSource, (name: string) => {
    if (name === './paths.ts') return { resolvePortableDshHome: (exe: string) => join(dirname(dirname(exe)), 'home') }
    if (name === 'node:fs') return nodeFs
    if (name === 'node:os') return nodeOs
    if (name === 'node:path') return nodePath
    throw new Error('unexpected import ' + name)
  }, { process })

  it('真实文件系统下 browserHost 只建 temp 与 browser 日志目录，不建主应用目录', () => {
    const root = makeTemp('pd-guard-bh-')
    mkdirSync(join(root, 'home'), { recursive: true })
    mkdirSync(join(root, 'app'), { recursive: true })
    const exe = join(root, 'app', 'desktop.exe')
    const setPaths: Record<string, string> = {}
    const env: NodeJS.ProcessEnv = { DSH_BROWSER_ELECTRON_HOST: join(root, 'host.cjs') }
    portable['configurePortableData']({
      setPath: (k: string, v: string) => { setPaths[k] = v },
      setAppLogsPath: (v: string) => { setPaths['logs'] = v },
      commandLine: { appendSwitch: (k: string, v: string) => { setPaths[k] = v } },
    }, exe, env)
    expect(Object.keys(setPaths).sort()).toEqual(['log-file', 'logs', 'temp'])
    expect(existsSync(join(root, 'data/temp'))).toBe(true)
    expect(existsSync(join(root, 'data/logs/browser'))).toBe(true)
    for (const sub of ['data/documents', 'data/browser', 'data/app-data', 'data/crash-dumps', 'data/update-journals', 'home/.agents']) {
      expect(existsSync(join(root, sub)), `browserHost 不应创建 ${sub}`).toBe(false)
    }
    expect(env).not.toHaveProperty('DSH_PORTABLE_DOCUMENTS_DIR')
    expect(env).not.toHaveProperty('DSH_BROWSER_USER_DATA_DIR')
  })

  it('resolveBrowserHostScript 放行合法宿主，拒绝越界/非 .cjs/相对/目录/junction 逃逸', () => {
    const container = makeTemp('pd-guard-script-')
    const pkg = join(container, 'pkg')
    const exe = join(pkg, 'app', 'DeepSeek Harness.exe')
    const fakeTmp = join(container, 'fake-tmp')
    mkdirSync(fakeTmp, { recursive: true })
    mkdirSync(dirname(exe), { recursive: true })
    const writeScript = (p: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, 'module.exports={}'); return p }
    const resolveScript = portable['resolveBrowserHostScript']

    expect(resolveScript(undefined, exe, {}, fakeTmp)).toBeUndefined()
    expect(resolveScript('', exe, {}, fakeTmp)).toBeUndefined()
    const pkgHost = writeScript(join(pkg, 'home', 'profiles', 'desktop', 'node_modules', 'dsh-webops-plugin', 'lib', 'browser-electron', 'host.cjs'))
    expect(resolveScript(pkgHost, exe, {}, fakeTmp)).toBe(realpathSync(pkgHost))
    const tmpCopy = writeScript(join(fakeTmp, 'probe-x', 'node_modules', 'dsh-webops-plugin', 'lib', 'browser-electron', 'host.cjs'))
    expect(resolveScript(tmpCopy, exe, {}, fakeTmp)).toBe(realpathSync(tmpCopy))
    const custom = writeScript(join(pkg, 'home', 'my-probe.cjs'))
    expect(resolveScript(custom, exe, { DSH_HOME: join(pkg, 'home') }, fakeTmp)).toBe(realpathSync(custom))

    const outsideDir = join(container, 'outside')
    const outsideCjs = writeScript(join(outsideDir, 'evil.cjs'))
    expectThrowsMatch(() => resolveScript(outsideCjs, exe, {}, fakeTmp), /允许范围/u)
    // 放宽 fakeTmp 到整个 container 后同一文件被放行 —— 反向证明上面的拒绝确实由 root 边界判定产生。
    expect(resolveScript(outsideCjs, exe, {}, container)).toBe(realpathSync(outsideCjs))

    expectThrowsMatch(() => resolveScript('host.cjs', exe, {}, fakeTmp), /绝对路径/u)
    expectThrowsMatch(() => resolveScript(pkgHost + ' ', exe, {}, fakeTmp), /首尾空白/u)
    expectThrowsMatch(() => resolveScript(join(pkg, 'app', 'missing.cjs'), exe, {}, fakeTmp), /不存在/u)
    mkdirSync(join(pkg, 'app', 'host.cjs'), { recursive: true })
    expectThrowsMatch(() => resolveScript(join(pkg, 'app', 'host.cjs'), exe, {}, fakeTmp), /普通文件/u)
    const mjs = writeScript(join(pkg, 'app', 'host.mjs'))
    expectThrowsMatch(() => resolveScript(mjs, exe, {}, fakeTmp), /允许范围/u)

    symlinkSync(outsideDir, join(pkg, 'app', 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    expectThrowsMatch(() => resolveScript(join(pkg, 'app', 'linked', 'evil.cjs'), exe, {}, fakeTmp), /允许范围/u)
  })
})

describe('根因 3 与 4：PTC retiredOwners 追踪与 run_code 契约', () => {
  const ptcSection = patchSection('packages/core/tool-registry-ptc/src/ptc.ts')
  const ptcAdded = addedLines(ptcSection)

  function loadReleaseHelper(transform?: (code: string) => string) {
    const start = ptcAdded.indexOf('function releaseRetainedOwners(')
    expect(start).toBeGreaterThan(0)
    const tailMarker = 'return Promise.all(tasks).then(() => undefined)'
    const end = ptcAdded.indexOf(tailMarker, start) + tailMarker.length + '\n}'.length
    const rawBlock = ptcAdded.slice(start, end)
    const block = transform ? transform(rawBlock) : rawBlock
    const box = runTsInVm(block + '\nexport const __helper = releaseRetainedOwners', () => { throw new Error('no require') }, { errorMessage: (e: unknown) => (e as Error)?.message ?? String(e) })
    return box['__helper'] as (runtime: unknown, state: unknown, toolName: string, logger: unknown, extra?: readonly object[]) => Promise<void>
  }

  function scenario(releaseFn: ReturnType<typeof loadReleaseHelper>) {
    const current = { name: 'current' }, oldA = { name: 'oldA' }, oldB = { name: 'oldB' }
    const state = { owner: current, retiredOwners: [oldA, oldB], ownerReleases: new Map<object, Promise<void>>() }
    const calls: object[] = []
    const warnings: string[] = []
    let blockB = true
    const runtime = {
      release: async (owner: object) => {
        calls.push(owner)
        await new Promise(resolve => setTimeout(resolve, 15))
        if (owner === oldB && blockB) throw new Error('runner still alive')
      },
    }
    const logger = { warn: (m: string) => { warnings.push(m) } }
    return { current, oldA, oldB, state, calls, warnings, logger, runtime, unblockB: () => { blockB = false } }
  }

  it('dispose/释放时并发重试当前 owner 与 retiredOwners：单个失败不阻塞其余、去重并发、成功后移除', async () => {
    const releaseFn = loadReleaseHelper()
    const s = scenario(releaseFn)
    await Promise.all([
      releaseFn(s.runtime, s.state, 'run_code', s.logger),
      releaseFn(s.runtime, s.state, 'run_code', s.logger),
    ])
    expect(s.calls.filter(o => o === s.current)).toHaveLength(1)
    expect(s.calls.filter(o => o === s.oldA)).toHaveLength(1)
    expect(s.calls.filter(o => o === s.oldB)).toHaveLength(1)
    expect(s.state.retiredOwners).toEqual([s.oldB])
    expect(s.warnings).toHaveLength(1)

    s.unblockB()
    await releaseFn(s.runtime, s.state, 'run_code', s.logger)
    expect(s.calls.filter(o => o === s.oldB)).toHaveLength(2)
    expect(s.state.retiredOwners).toEqual([])
  })

  it('反向变异验证：删掉 ...state.retiredOwners 的变异体测不出旧 owner，会被上面的行为断言判死', async () => {
    const mutant = loadReleaseHelper(code => code.replace('...state.retiredOwners', ''))
    const s = scenario(mutant)
    await releaseFnSettled(mutant, s)
    expect(s.calls).not.toContain(s.oldB)
    expect(s.calls).not.toContain(s.oldA)
  })

  async function releaseFnSettled(fn: ReturnType<typeof loadReleaseHelper>, s: ReturnType<typeof scenario>) {
    await fn(s.runtime, s.state, 'run_code', s.logger)
  }

  it('接线完整：retiredOwners 初始化/入栈、effect disposer 与 workspace-root/change 均走 releaseRetainedOwners', () => {
    expect(ptcAdded).toContain('retiredOwners: []')
    expect(ptcAdded).toContain('retainedState.retiredOwners.push(failedOwner)')
    expect(ptcAdded).toContain("retainedAgent.ctx.effect(() => () => releaseRetainedOwners(runtime, state, toolName, logger), 'PTC retained environment')")
    expect(ptcAdded).toContain('calls.reset(session.id, () => releaseRetainedOwners(runtime, state, toolName, logger))')
    expect(ptcAdded).toContain('releaseRetainedOwners(runtime, retainedState, toolName, logger, [stateOwner])')
    expect(ptcAdded).not.toContain('retainedAgent.ctx.effect(() => () => runtime.release(state.owner)')
  })

  it('run_code description 静态可选执行、模型侧必填且 presentCall 回退语义注释真实一致', () => {
    expect(ptcAdded).toContain('Execution accepts an omitted label (static spec has no `required`); the model-facing parameters getter still requires it.')
    expect(ptcAdded).toContain('title: args.description ?? toolName')
    const staticDesc = ptcAdded.slice(ptcAdded.indexOf('description: {', ptcAdded.indexOf('parameters: {')), ptcAdded.indexOf('...RUN_CODE_CONTROLS'))
    expect(staticDesc).not.toContain('required: true')
    const ptcSpecAdded = addedLines(patchSection('packages/core/tool-registry-ptc/tests/ptc.spec.ts'))
    expect(ptcSpecAdded).toContain('even though the model-facing schema requires it.')
    expect(ptcSpecAdded).toContain("'invalid arguments: missing required property \"code\"'")
  })

  it('run-code.spec.ts 断言 dispose 重试旧失败 owner 且不被其失败打断', () => {
    const specAdded = addedLines(patchSection('packages/core/tool-registry-ptc/tests/run-code.spec.ts'))
    expect(specAdded).toContain('await expect(agentContext.fiber.dispose()).resolves.toBeUndefined()')
    expect(specAdded).toContain('expect(release.mock.calls.filter(([owner]) => owner === agent).length).toBeGreaterThanOrEqual(2)')
  })
})

describe('根因 4：tool-pwsh 复用共享 ESCALATION_SCHEMA_FIELDS', () => {
  it('展开共享常量而非手写漂移字段，保留 command 原定义与 description 模型必填契约', () => {
    const section = patchSection('packages/shell/tool-pwsh/src/index.ts')
    const added = addedLines(section)
    // 恢复上游 ESCALATION_SCHEMA_FIELDS.command 后，import 与展开行与上游原文一致（hunk 里作为上下文行保留），
    // 而补丁新增行里绝不能再出现手写的 sandbox_permissions 字段或 sandboxPermissionsDescription。
    expect(section).toContain('...escalationModes.length > 0 ? ESCALATION_SCHEMA_FIELDS.command : {},')
    expect(section).not.toContain('sandboxPermissionsDescription')
    expect(added).not.toContain('sandbox_permissions: {')
    expect(added).not.toContain('needs wider access, in the user’s language')
    expect(section).toContain("command: { type: 'string', required: true, description: 'The PowerShell command to execute.' }")
    // 模型侧 required 数组仍由上游行尾展开给出（补丁未改动），与 tools.spec.ts 的上下文断言一致。
    expect(added).not.toContain('required: [')
    const specSection = patchSection('packages/shell/tool-pwsh/tests/tools.spec.ts')
    expect(specSection).toContain("expect(schema.parameters).toHaveProperty('required', ['description', 'command'])")
  })
})

describe('根因 5：prepare-dsh 与 prepare-runtime 不经 cmd.exe 调 pnpm', () => {
  for (const script of ['prepare-dsh.ts', 'prepare-runtime.ts']) {
    it(`${script} 移除 cmd.exe / quoteWindowsArgument，改用 resolvePnpmCommand 数组 argv`, () => {
      const added = addedLines(patchSection(`apps/desktop/scripts/${script}`))
      expect(added).not.toContain('quoteWindowsArgument')
      expect(added).not.toContain('ComSpec')
      expect(added).not.toContain("'/d', '/s', '/c'")
      expect(added).toContain('resolvePnpmCommand()')
      expect(added).toContain('pnpmCommand.file, [...pnpmCommand.prefixArgs')
      if (script === 'prepare-dsh.ts') {
        expect(added).toContain('spawn(pnpmCommand.file,')
        // release-age-override.mjs 与 local-harness-build.ps1 的外部文本契约保持不变。
        expect(patch).toContain("runPnpm(['install', '--lockfile-only'])")
        expect(patch).toContain("runPnpm(['install', '--prod', '--frozen-lockfile', '--trust-lockfile'])")
      } else {
        expect(added).toContain("execFileSync(pnpmCommand.file, [...pnpmCommand.prefixArgs, '--version']")
      }
    })
  }

  function loadPnpmResolver(script: string) {
    const added = addedLines(patchSection(`apps/desktop/scripts/${script}`))
    const start = added.indexOf('interface PnpmCommand {')
    expect(start).toBeGreaterThan(0)
    const endMarker = script === 'prepare-dsh.ts' ? 'function pnpmEnvironment(' : '/** 其他工具优先系统 pnpm'
    const end = added.indexOf(endMarker, start)
    expect(end).toBeGreaterThan(start)
    const block = added.slice(start, end) + '\nexport const __resolvePnpmCommand = resolvePnpmCommand'
    const box = runTsInVm(block, (name) => {
      if (name === 'node:fs') return nodeFs
      if (name === 'node:path') return nodePath
      throw new Error('unexpected import ' + name)
    }, { process, console, basename, delimiter, dirname, join, existsSync, readFileSync })
    return box['__resolvePnpmCommand'] as (env: NodeJS.ProcessEnv, platform?: NodeJS.Platform) => { file: string; prefixArgs: string[] }
  }

  for (const script of ['prepare-dsh.ts', 'prepare-runtime.ts']) {
    it(`${script} resolvePnpmCommand 真实子进程验证：%VAR% 不被展开、& 与空格路径安全、缺失时 fail-loud`, () => {
      const resolvePnpm = loadPnpmResolver(script)
      const dir = join(makeTemp('pnpm-guard-'), 'dir with %MARK% & spaces')
      const entryRel = join('.tools', 'my pnpm dir', '11.1.2', 'node_modules', 'pnpm', 'bin')
      mkdirSync(join(dir, entryRel), { recursive: true })
      const mjs = join(dir, entryRel, 'pnpm.mjs')
      writeFileSync(mjs, 'console.log(JSON.stringify(process.argv.slice(2)))\n')
      writeFileSync(join(dir, 'pnpm.cmd'), '@ECHO off\r\nnode "%~dp0\\' + entryRel.replace(/\//g, '\\') + '\\pnpm.mjs" %*\r\n')

      const cmd = resolvePnpm({ PATH: dir, npm_execpath: undefined, MARK: 'EXPANDED' }, 'win32')
      expect(cmd.file).toBe(process.execPath)
      expect(cmd.prefixArgs).toEqual([mjs])
      // 用解析出的 node + pnpm 入口真起子进程：参数里的 %MARK% 必须原样保留，a&b 不被当命令分隔符。
      const child = spawnSync(cmd.file, [...cmd.prefixArgs, '--config.x=%MARK%', 'a&b'], {
        encoding: 'utf8', env: { ...process.env, MARK: 'EXPANDED' }, timeout: 30_000,
      })
      expect(child.status, String(child.stderr)).toBe(0)
      expect(JSON.parse(child.stdout.trim())).toEqual(['--config.x=%MARK%', 'a&b'])

      // npm_execpath 直接命中 pnpm.cjs / pnpm.mjs，非 win32 直接走 PATH pnpm（execvp 无 shell）。
      const cjs = join(dir, 'pnpm.cjs')
      writeFileSync(cjs, '')
      expect(resolvePnpm({ npm_execpath: cjs, PATH: '' }, 'win32').prefixArgs).toEqual([cjs])
      expect(resolvePnpm({ PATH: '' }, 'linux')).toEqual({ file: 'pnpm', prefixArgs: [] })
      expectThrowsMatch(() => resolvePnpm({ PATH: '' }, 'win32'), /不经 cmd\.exe/u)
    })
  }
})