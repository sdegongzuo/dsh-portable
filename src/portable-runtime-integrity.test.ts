import { describe, expect, it } from 'vitest'
// @ts-expect-error 独立 Node 脚本没有声明文件。
import { assertRuntimeInventory, CUA_WINDOWS_RUNTIME_LOG, compareRuntimeInventory } from '../scripts/portable-runtime-integrity.mjs'

const shipped = { path: 'node_modules/example/index.js', bytes: 3, sha256: 'abc' }

describe('便携运行时运行期文件豁免', () => {
  it('出厂文件与运行日志共存时通过，并报告已知日志', () => {
    const result = assertRuntimeInventory([shipped], [shipped, { ...shipped, path: CUA_WINDOWS_RUNTIME_LOG }], [CUA_WINDOWS_RUNTIME_LOG])
    expect(result.knownMutable).toEqual([CUA_WINDOWS_RUNTIME_LOG])
    expect(result.unexpected).toEqual([])
  })

  it('不放行其它额外文件，也不忽略缺失或字节变化', () => {
    expect(() => assertRuntimeInventory([shipped], [shipped, { ...shipped, path: 'other.log' }], [CUA_WINDOWS_RUNTIME_LOG])).toThrow('unexpected=other.log')
    expect(() => assertRuntimeInventory([shipped], [], [CUA_WINDOWS_RUNTIME_LOG])).toThrow('missing=node_modules/example/index.js')
    expect(() => assertRuntimeInventory([shipped], [{ ...shipped, bytes: 4 }], [CUA_WINDOWS_RUNTIME_LOG])).toThrow('changed=node_modules/example/index.js')
  })

  it('已知日志路径也不能覆盖出厂文件', () => {
    const path = CUA_WINDOWS_RUNTIME_LOG
    expect(() => assertRuntimeInventory([{ ...shipped, path }], [{ ...shipped, path, bytes: 9 }], [path])).toThrow(`changed=${path}`)
    expect(compareRuntimeInventory([{ ...shipped, path }], [{ ...shipped, path }], [path]).knownMutable).toEqual([])
  })

  it('清单里重复 path 直接抛错，不被 Map 静默覆盖', () => {
    const evil = { ...shipped, sha256: 'evil-sha', bytes: 999 }
    // 反向验证：若 Map 后值覆盖前值，[shipped, evil] 对 [evil] 会漏报 changed 而静默通过
    expect(() => assertRuntimeInventory([shipped, evil], [evil])).toThrow(/duplicate inventory path in expected.*index\.js/u)
    expect(() => compareRuntimeInventory([evil, shipped], [evil])).toThrow(/duplicate inventory path in expected/u)
    expect(() => compareRuntimeInventory([shipped], [shipped, { ...shipped, bytes: 99 }])).toThrow(/duplicate inventory path in actual/u)
  })

  it('带 executable 元数据时权限位变化也算改动（未提供则不强制）', () => {
    const withExec = { ...shipped, executable: false }
    expect(compareRuntimeInventory([withExec], [{ ...shipped, executable: true }]).changed).toEqual([shipped.path])
    expect(compareRuntimeInventory([withExec], [shipped]).changed).toEqual([])
  })
})
