/** 便携装配测试。插件 zip 与 tarball 由同级插件仓打出，装配与校验在本仓。 */
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const pluginRoot = fileURLToPath(new URL('../../dsh-webops-plugin/', import.meta.url))
const script = join(pluginRoot, 'scripts/build/package-portable.mjs')
const tarballScript = join(pluginRoot, 'scripts/build/package-plugin-tarball.mjs')
const desktopVersionScript = fileURLToPath(new URL('../scripts/desktop-release-version.mjs', import.meta.url))
const releasePortableScript = fileURLToPath(new URL('../scripts/package-release-portable.mjs', import.meta.url))
const verifyReleaseScript = fileURLToPath(new URL('../scripts/verify-release-portable.mjs', import.meta.url))
const execFileAsync = promisify(execFile)

describe('便携实例的构建接线', () => {
  it('两个出货入口共用桌面启动器，构建补丁包含全局目录隔离', () => {
    for (const file of ['package-desktop-portable.mjs', 'package-release-portable.mjs']) {
      const source = readFileSync(new URL(`../scripts/${file}`, import.meta.url), 'utf8')
      expect(source).toMatch(/writePortableLauncher\((?:stage|STAGE), exe\)/u)
    }
    const patch = readFileSync(new URL('../docs/harness-desktop-build.patch', import.meta.url), 'utf8')
    expect(patch).toContain('configurePortableData(app, process.execPath, process.env)')
    for (const key of ['DSH_AGENTS_HOME', 'DSH_TEMP_DIR', 'DSH_BROWSER_USER_DATA_DIR', 'sessionData', 'crashDumps']) {
      expect(patch).toContain(`${key}:`)
    }
  })
})
const localPaths = await import(new URL('../scripts/local-env.mjs', import.meta.url).href) as {
  buildRoot(): string
}
const registration = await import(new URL('../scripts/plugin-registration.mjs', import.meta.url).href) as {
  pluginFileSpec(pluginName: string, version: string): string
  pluginFileSpecForTarball(tarballName: string): string
  pluginTarballName(pluginName: string, version: string): string
}
const lazyToolsMeta = (await import(new URL('../scripts/lazy-tools-bundle.mjs', import.meta.url).href) as {
  readLazyToolsMeta(): { version: string, tarballName: string, spec: string }
}).readLazyToolsMeta()
const testRoot = join(localPaths.buildRoot(), 'desktop-package-test-evidence')
if (process.platform === 'win32' && !/^D:[\\/]/i.test(testRoot)) {
  throw new Error('保留式打包测试需要将 DSH_DESKTOP_BUILD_ROOT 配置到 D 盘，拒绝向其他盘写入测试文件')
}

function fixture(skipAsset?: string) {
  mkdirSync(testRoot, { recursive: true })
  const root = mkdtempSync(join(testRoot, 'webops-package-keep-'))
  const lib = join(root, 'lib')
  mkdirSync(join(lib, 'browser-electron'), { recursive: true })
  mkdirSync(join(lib, 'fake-llm'), { recursive: true })
  for (const name of ['index.js', 'client.js']) writeFileSync(join(lib, name), `// ${name}\n`)
  for (const name of ['host.cjs', 'child-environment.cjs', 'action-overlay.cjs', 'action-overlay.html', 'tabbar.html', 'tabbar-preload.cjs',
    'browser-history.cjs', 'history-controller.cjs', 'history-panel.html', 'url-suggest.html',
    'video-download-config.cjs', 'video-download-history.cjs', 'video-download-manager.cjs', 'video-download-panel.html', 'video-download-runner.cjs', 'video-download-target.cjs']) {
    if (name === skipAsset) continue
    writeFileSync(join(lib, 'browser-electron', name), `测试资产 ${name}`)
  }
  writeFileSync(join(lib, 'fake-llm', 'index.js'), '测试模型不应出货')
  return { root, lib, stage: join(root, 'stage') }
}

function pack(lib: string, stage: string, out: string) {
  return spawnSync(process.execPath, [script, '0.2.13', '--lib-dir', lib,
    '--stage-root', stage, '--keep-stage', '--out', out], { encoding: 'utf8' })
}

describe('每次发布的完整便携包', () => {
  it('发布门禁实际拒绝错版本、损坏运行时和出厂用户凭据', () => {
    const data = fixture()
    const pkg = JSON.parse(readFileSync(new URL('../../dsh-webops-plugin/package.json', import.meta.url), 'utf8'))
    const runtime = join(data.root, 'app', 'resources', 'dsh')
    mkdirSync(runtime, { recursive: true })
    mkdirSync(join(data.root, 'home'), { recursive: true })
    const manifest = join(data.root, 'release-manifest.json')
    writeFileSync(manifest, JSON.stringify({ pluginVersion: '错误版本', dshVersion: '0.2.1-rc.2' }))
    const bytes = Buffer.from('原始内容')
    writeFileSync(join(runtime, 'entry.js'), '损坏内容')
    writeFileSync(join(runtime, 'desktop-runtime.json'), JSON.stringify({
      platform: 'win32', arch: 'x64', release: { version: '0.2.1-rc.2' },
      files: [{ path: 'entry.js', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }],
    }))
    const run = () => spawnSync(process.execPath, [verifyReleaseScript, '--dir', data.root], { encoding: 'utf8' })
    const version = run()
    expect(version.status).toBe(1)
    expect(version.stderr).toContain('插件版本与发布源码不一致')
    writeFileSync(manifest, JSON.stringify({ pluginVersion: pkg.version, dshVersion: '0.2.1-rc.2' }))
    const corrupt = run()
    expect(corrupt.status).toBe(1)
    expect(corrupt.stderr).toContain('运行时完整性失败')
    writeFileSync(join(runtime, 'entry.js'), bytes)
    writeFileSync(join(data.root, 'home', '.credentials.yaml'), '测试凭据不能进入出厂包')
    const credentials = run()
    expect(credentials.status).toBe(1)
    expect(credentials.stderr).toContain('出厂包含用户数据')
  })

  it('发布门禁拒绝缺少启动器或启动器损坏的解压目录', () => {
    const data = fixture()
    const run = () => spawnSync(process.execPath, [verifyReleaseScript, '--dir', data.root, '--require-launcher'], { encoding: 'utf8' })
    const missing = run()
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('便携包缺少启动器')
    writeFileSync(join(data.root, 'DeepSeek Harness.exe'), '损坏的启动器')
    const corrupt = run()
    expect(corrupt.status).toBe(1)
    expect(corrupt.stderr).toContain('便携启动器不是 Windows 图形程序')
  })
  it('真实组装生产插件和出厂 home，拒绝覆盖与宿主版本不匹配', async () => {
    const data = fixture()
    const pkg = JSON.parse(readFileSync(new URL('../../dsh-webops-plugin/package.json', import.meta.url), 'utf8'))
    const pluginZip = join(data.root, 'current-plugin.zip')
    const packed = spawnSync(process.execPath, [script, pkg.version, '--lib-dir', data.lib,
      '--stage-root', data.stage, '--keep-stage', '--out', pluginZip], { encoding: 'utf8' })
    expect(packed.status, packed.stderr).toBe(0)
    const app = join(data.root, 'app')
    const runtime = join(app, 'resources', 'dsh')
    mkdirSync(runtime, { recursive: true })
    const descriptor = join(runtime, 'desktop-runtime.json')
    const startup = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'lib')
    mkdirSync(startup, { recursive: true })
    writeFileSync(join(startup, 'startup.js'), 'const WEB_STARTUP_SERVICE = "webStartup";\n')
    // 组装脚本会调 vendor-compatibility 求精确版本豁免，而真实现是**动态 import 随包运行的
    // app-boot**（判定与宿主同一份字节）。夹具里的运行时是假的，所以这里放一个「全都满足」的
    // 桩：豁免的判定语义与写入格式由 vendor-compatibility.test.ts 管，是否需要豁免由
    // verify-release-portable 用真 app-boot 在真包上验。这里只保证组装流程跑得通。
    const appBoot = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib')
    mkdirSync(appBoot, { recursive: true })
    writeFileSync(join(appBoot, 'index.js'),
      'export function evaluatePluginCompatibility() { return undefined }\nexport function validatePluginVersionExemption() {}\n')
    // 打包脚本会拿这个版本去比对插件声明的 peerDependencies（package-release-portable.mjs），
    // 所以夹具必须跟 package.json 的 DSH peer 同源；升上游时这两处一起改。
     writeFileSync(descriptor, JSON.stringify({ release: { version: '0.4.1-alpha.2' } }))
    copyFileSync(process.execPath, join(app, 'DeepSeek Harness.exe'))
    writeFileSync(join(app, 'debug.log'), '运行时日志不出货')
    const preservedInputs = ['locales/en-US.pak', 'locales/zh-CN.pak', 'locales/ja.pak',
      'resources/runtime/pnpm/index.js', 'resources/runtime/primary-runtime/dependencies/pnpm/index.js',
      'resources/runtime/primary-runtime/dependencies/python/python.exe']
    for (const path of preservedInputs) {
      mkdirSync(join(app, path, '..'), { recursive: true })
      writeFileSync(join(app, path), '只读输入')
    }
    const out = join(data.root, 'full.zip')
    // 2026-11-19 起组装脚本要求携带插件不可变 tarball（出厂 profile 用它做 file: 登记，
    // 避免 install_bundle 全量解析本地包时对 registry 404）。用同一份 fixture lib 真打一份。
    const sourceTgz = join(data.root, `dsh-webops-plugin-${pkg.version}.tgz`)
    const tarball = spawnSync(process.execPath, [tarballScript, '--lib-dir', data.lib,
      '--version', pkg.version, '--stage-root', data.stage, '--out', sourceTgz], { encoding: 'utf8' })
    expect(tarball.status, tarball.stderr).toBe(0)
    // 完整装配可能超过一分钟，等待子进程时保留测试 worker 的消息循环。
    const run = (target: string) => execFileAsync(process.execPath, [releasePortableScript,
      '--app', app, '--plugin-zip', pluginZip, '--plugin-tgz', sourceTgz, '--version', pkg.version,
      '--stage-root', data.stage, '--out', target], { encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' }, timeout: 165_000 })
    await run(out)
    const inspected = spawnSync('python', ['-c',
      'import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({"bad":z.testzip(),"names":z.namelist(),"manifest":json.loads(z.read("release-manifest.json")),"profile":json.loads(z.read("home/profiles/desktop/package.json")),"patch":z.read("home/profiles/desktop/cordis.patch.yml").decode("utf-8")}))', out], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    expect(inspected.status, inspected.stderr).toBe(0)
    const zip = JSON.parse(inspected.stdout)
    expect(zip.bad).toBeNull()
    expect(zip.names).toContain('DeepSeek Harness.exe')
    expect(zip.names).not.toContain('启动.cmd')
    expect(zip.names).toContain('.env.local.example')
    expect(zip.names).not.toContain('.env.local')
    const extractLauncher = spawnSync('python', ['-c',
      'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extract("DeepSeek Harness.exe",sys.argv[2])', out, data.root], { encoding: 'utf8' })
    expect(extractLauncher.status, extractLauncher.stderr).toBe(0)
    const report = join(data.root, 'launcher-report.json')
    const probe = join(app, 'launch probe.cjs')
    writeFileSync(join(data.root, 'proxy.txt'), 'http://127.0.0.1:7890\n忽略第二行\n')
    writeFileSync(probe, `const fs = require('node:fs')
      const keys = ['DSH_HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'GROK_BUILD_CLIENT_VERSION', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']
      fs.writeFileSync(${JSON.stringify(`${report}.pending`)}, JSON.stringify({
        args: process.argv.slice(2), cwd: process.cwd(), env: Object.fromEntries(keys.map(key => [key, process.env[key]])),
      }))
      fs.renameSync(${JSON.stringify(`${report}.pending`)}, ${JSON.stringify(report)})`)
    const forwardedArgs = ['', '带空格的路径\\', '含有"引号', '反斜杠\\\n']
    const launch = spawnSync(join(data.root, 'DeepSeek Harness.exe'), [probe, ...forwardedArgs], {
      cwd: data.stage, timeout: 15_000, encoding: 'utf8',
      env: { ...process.env, DSH_HOME: data.stage, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--invalid-launch-test-option' },
    })
    expect(launch.status, launch.error?.message ?? launch.stderr).toBe(0)
    await expect.poll(() => existsSync(report), { timeout: 10_000 }).toBe(true)
    expect(JSON.parse(readFileSync(report, 'utf8'))).toEqual({
      args: forwardedArgs,
      cwd: app,
      env: {
        DSH_HOME: join(data.root, 'home'), HTTPS_PROXY: 'http://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost,127.0.0.1,::1,deepseek.com,copilot.tencent.com,tencentbuddy.com,workbuddy.cn,codebuddy.cn',
        GROK_BUILD_CLIENT_VERSION: '1.0.13',
      },
    })
    for (const path of preservedInputs) expect(readFileSync(join(app, path), 'utf8')).toBe('只读输入')
    expect(zip.names).toContain('app/locales/en-US.pak')
    expect(zip.names).toContain('app/locales/zh-CN.pak')
    expect(zip.names).toContain('app/resources/runtime/primary-runtime/dependencies/python/python.exe')
    expect(zip.names).toContain('app/resources/runtime/primary-runtime/dependencies/pnpm/index.js')
    expect(zip.names).not.toContain('app/resources/runtime/pnpm/index.js')
    expect(zip.patch).not.toContain('workspace-dependencies')
    expect(zip.patch).not.toContain('pythonEnvironment')
    expect(zip.names).not.toContain('app/locales/ja.pak')
    expect(zip.names).not.toContain('app/resources/runtime/pnpm/index.js')
     expect(zip.manifest).toEqual({ pluginVersion: pkg.version, dshVersion: '0.4.1-alpha.2' })
    // 出厂默认追加的宿主 bundle（FACTORY_EXPERIMENTAL_BUNDLES，
    // 见 scripts/package-release-portable.mjs）。2026-12-18 起不再预装
    // dsh-coding-subscription-oauth。这里故意硬编码，钉住意外变动。
    expect(zip.profile.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app',
      'dsh-webops-plugin', 'dsh-context', 'dsh-better-sidebar', 'dsh-connect-workbuddy',
      'ds-harness-remote', 'dsh-auto-memory', 'dsh-windows-mcp',
      'meow-memory', '@sdegongzuo/dsh-rtk', 'dsh-elevate-plugin',
      '@deepseek-ai/dsh-experimental-auto-review',
      '@deepseek-ai/dsh-experimental-tool-worktree',
      '@deepseek-ai/dsh-experimental-terminal-bundle',
      '@deepseek-ai/dsh-experimental-session-search',
      '@deepseek-ai/dsh-desktop-host',
      '@deepseek-ai/dsh-client-ui-connectors',
      '@deepseek-ai/dsh-experimental-inspector-profile',
      '@deepseek-ai/dsh-session-auto-resume',
      'dsh-lazy-tools'])
    const vendorManifest = JSON.parse(readFileSync(new URL('../vendor/plugins/manifest.json', import.meta.url), 'utf8'))
    const vendorVersion = (name: string) => vendorManifest.plugins
      .find((plugin: { name: string }) => plugin.name === name).version
    expect(zip.profile.dependencies['dsh-better-sidebar']).toBe(vendorVersion('dsh-better-sidebar'))
    // 本插件必须登记为 file: 相对路径并随包携带不可变 tarball —— 精确版本登记会让
    // install_bundle（profile 里的 pnpm add 全量解析）对未发布的本地包 404（2026-11-19 实测）。
    const tarballName = registration.pluginTarballName('dsh-webops-plugin', pkg.version)
    const spec = registration.pluginFileSpec('dsh-webops-plugin', pkg.version)
    expect(zip.profile.dependencies['dsh-webops-plugin']).toBe(spec)
    expect(zip.names).toContain(`vendor/${tarballName}`)
    // 光比字符串不够（期望值与写入方是同一份字面量，一起写错会一起通过）：按 POSIX 语义
    // 从 profile 目录解析这条相对登记，解析结果必须正好命中 zip 里的那份 tgz —— 层级写错
    //（多一层或少写一个 ..）在这里就会红。
    const resolvedInZip = posix.normalize(posix.join('home/profiles/desktop', spec.slice('file:'.length)))
    expect(resolvedInZip).toBe(`vendor/${tarballName}`)
    expect(zip.names).toContain(resolvedInZip)
    // 版本号取自 lazy-tools 包真实 package.json（经 readLazyToolsMeta），升版后无需改测试硬编码。
    expect(lazyToolsMeta.spec).toBe(registration.pluginFileSpec('dsh-lazy-tools', lazyToolsMeta.version))
    expect(zip.profile.dependencies['dsh-lazy-tools']).toBe(lazyToolsMeta.spec)
    expect(zip.names).toContain(`vendor/${lazyToolsMeta.tarballName}`)
    expect(posix.normalize(posix.join('home/profiles/desktop', lazyToolsMeta.spec.slice('file:'.length)))).toBe(`vendor/${lazyToolsMeta.tarballName}`)
    // 未发布 npm 的随包第三方插件同样走 file: 指向包根 tarball，否则更新其它插件时 pnpm 全量解析会 404。
    for (const name of ['@sdegongzuo/dsh-rtk', 'dsh-elevate-plugin']) {
      const plugin = vendorManifest.plugins.find((item: { name: string }) => item.name === name)
      const localSpec = registration.pluginFileSpecForTarball(plugin.tarball)
      expect(zip.profile.dependencies[name]).toBe(localSpec)
      expect(zip.names).toContain(`vendor/${plugin.tarball}`)
      expect(posix.normalize(posix.join('home/profiles/desktop', localSpec.slice('file:'.length)))).toBe(`vendor/${plugin.tarball}`)
    }
    // dsh-connect-workbuddy 5.43.4 官方包已原生放宽 engines.dsh 与 dsh-* peer 到 <0.5.0-0，
    // 不再需要 5.43.1 的本地重打包，恢复按精确版本登记；300K 上下文补丁仍由物化与实例更新流程套用。
    expect(zip.profile.dependencies['dsh-connect-workbuddy']).toBe(vendorVersion('dsh-connect-workbuddy'))
    expect(zip.names).toContain('home/profiles/desktop/node_modules/dsh-lazy-tools/lib/index.js')
    expect(zip.names).toContain('home/profiles/desktop/node_modules/dsh-lazy-tools/cordis.patch.yml')
    const shipped = spawnSync('python', ['-c',
      'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(z.read("home/profiles/desktop/node_modules/dsh-better-sidebar/lib/index.js").decode())', out], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    expect(shipped.status, shipped.stderr).toBe(0)
    // 0.37.0 注入宿主实际的 connection:authentication 服务，再用 connection.admit 做准入。
    // requestRejection 与 dsh-session/surface 都已从产物里消失，surface 迁移补丁返回
    // unchanged，所以这一层不再落 dsh-host-compatibility.json。
    expect(shipped.stdout).toContain('ctx.inject(["connection:authentication"], (providerCtx) => {')
    expect(shipped.stdout).toContain('const call = connection.admit;')
    expect(shipped.stdout).not.toContain('requestRejection')
    expect(shipped.stdout).not.toContain('@deepseek-ai/dsh-session/surface')
    expect(zip.names).not.toContain('home/profiles/desktop/node_modules/dsh-better-sidebar/dsh-host-compatibility.json')
    // 夹具里所有插件都判满足，所以出厂 profile 不该出现豁免文件 —— 别让「有 exemptions」变成常态。
    expect(zip.names).not.toContain('home/profiles/desktop/compatibility.json')
    for (const name of ['dsh-webops-plugin', 'dsh-context', 'dsh-better-sidebar', 'dsh-connect-workbuddy']) {
      expect(zip.names).toContain(`home/profiles/desktop/node_modules/${name}/package.json`)
    }
    // 新插件沿用 workbuddy-runtime.lock.json 的隔离运行时（pi-ai 及其传递依赖）。
    expect(zip.names).toContain('home/profiles/desktop/node_modules/dsh-connect-workbuddy/node_modules/@earendil-works/pi-ai/package.json')
    expect(zip.names).toContain('home/profiles/desktop/node_modules/dsh-connect-workbuddy/node_modules/openai/package.json')
    // UI 补丁（workbuddy-context-300k-v1）必须真的进包：光有 manifest 登记不算数，
    // 判据是包内 client bundle 里那段 300K 档，以及物化阶段留下的回执。
    // 只验「登记了」会让登记与实际脱节的包一路绿到用户机器上。
    const shippedClient = spawnSync('python', ['-c',
      'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); '
        + 'print(z.read("home/profiles/desktop/node_modules/dsh-connect-workbuddy/lib/client.js").decode())', out], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    expect(shippedClient.status, shippedClient.stderr).toBe(0)
    expect(shippedClient.stdout).toContain('children: "300K"')
    expect(shippedClient.stdout).toContain('model.nativeContextWindow > 3e5 ?')
    // 缺省预算必须已经改成 300K 封顶，而不是仍返回原生窗口。
    expect(shippedClient.stdout).toContain('const fallback = Math.min(nativeContextWindow, 3e5);')
    const shippedReceipt = spawnSync('python', ['-c',
      'import sys,zipfile,json; z=zipfile.ZipFile(sys.argv[1]); '
        + 'print(z.read("home/profiles/desktop/node_modules/dsh-connect-workbuddy/dsh-host-compatibility.json").decode())', out], { encoding: 'utf8' })
    expect(shippedReceipt.status, shippedReceipt.stderr).toBe(0)
    expect(JSON.parse(shippedReceipt.stdout).uiPatch).toBe('workbuddy-context-300k-v1')
    // SDK 含 credential-provider 和 conversations API；用户数据按 home 根目录识别。
    expect(zip.names.some((name: string) => /(?:^|\/)(?:fake-llm|debug\.log)(?:\/|$)/.test(name)
      || /^home\/(?:\.credentials\.yaml|credentials|sessions|storages|conversations)(?:\/|$)/.test(name))).toBe(false)
    const digest = () => createHash('sha256').update(readFileSync(out)).digest('hex')
    const before = digest()
    await expect(run(out)).rejects.toMatchObject({ code: 1 })
    expect(digest()).toBe(before)
    writeFileSync(descriptor, JSON.stringify({ release: { version: '0.2.1-alpha.1' } }))
    await expect(run(join(data.root, 'incompatible.zip'))).rejects.toMatchObject({
      code: 1, stderr: expect.stringContaining('peerDependencies'),
    })
    expect(readdirSync(data.root)).not.toContain('incompatible.zip')
    // 2026-11-19：随包 Grok 插件换成 dsh-coding-subscription-oauth（0.8.8）后本用例从
    // 约 40s 涨到约 74s，越过原 60_000ms。这是真实体量差而非逻辑变慢：旧插件
    // dsh-llm-xai-oauth 是 60KB 级纯后端包，新插件解包后 187 文件 / 10.12 MB（含 136 个
    // lib 与 source map），组装每轮都要解出它、写进 profile 再压缩。故显式放宽，
    // 不靠机器变快碰运气；若将来继续显著变慢，先查是不是又多了一个大插件，
    // 而不是继续加这个数字。
  }, 180_000)
})


describe('桌面包版本', () => {
it('桌面包版本读取实际 DSH 清单，错误预期与缺失版本均拒绝', () => {
    const data = fixture()
    const runtime = join(data.root, 'app', 'resources', 'dsh')
    mkdirSync(runtime, { recursive: true })
    const descriptor = join(runtime, 'desktop-runtime.json')
    writeFileSync(descriptor, JSON.stringify({ release: { version: '0.2.1-alpha.1' } }))
    const run = (expected: string) => spawnSync(process.execPath, [desktopVersionScript,
      '--app', join(data.root, 'app'), '--expected', expected], { encoding: 'utf8' })
    expect(run('0.2.15').status).toBe(1)
    const result = run('0.2.1-alpha.1')
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe('0.2.1-alpha.1')
    writeFileSync(descriptor, JSON.stringify({ release: {} }))
    expect(run('0.2.1-alpha.1').status).toBe(1)
    expect(run('0.2.1-alpha.1').stderr).toContain('拒绝回退到插件版本')
  })
})
