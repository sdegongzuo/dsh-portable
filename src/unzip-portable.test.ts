/**
 * 解压门禁：CRC（testzip）和写盘后的前 32 字节 NUL 是两道检查。
 * 字节数对上不能代替其中任何一道。`--only-prefix` 只判决本次写出的文件。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../scripts/unzip-portable.py', import.meta.url))
const roots: string[] = []

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'unzip-portable-'))
  roots.push(dir)
  return dir
}

function python(code: string, args: string[]) {
  const result = spawnSync('python', ['-c', code, ...args], { encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `python exit ${String(result.status)}`)
  }
}

function unzip(zip: string, dir: string, extra: string[] = []) {
  return spawnSync('python', [script, '--zip', zip, '--dir', dir, ...extra], { encoding: 'utf8' })
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('unzip-portable', () => {
  it('CRC 损坏的 zip 在写出之前失败，并点名 testzip', () => {
    const root = scratch()
    const zip = join(root, 'bad.zip')
    python(
      [
        'import sys, zipfile',
        'path = sys.argv[1]',
        'with zipfile.ZipFile(path, "w") as z:',
        '    z.writestr("ok.txt", b"hello", compress_type=zipfile.ZIP_STORED)',
        'data = bytearray(open(path, "rb").read())',
        'at = data.find(b"hello")',
        'if at < 0: raise SystemExit("stored payload missing")',
        'data[at] ^= 0xFF',
        'open(path, "wb").write(data)',
      ].join('\n'),
      [zip],
    )
    const result = unzip(zip, join(root, 'out'))
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
    expect(result.status, 'CRC 坏的 zip 不得当成功').toBe(4)
    expect(output, '解压必须先 testzip，不能只看字节数').toContain('testzip 失败')
    expect(existsSync(join(root, 'out', 'ok.txt')), 'CRC 失败不得先把坏文件写出').toBe(false)
  })

  it('前 32 字节全是 NUL 的文件解压后失败', () => {
    const root = scratch()
    const zip = join(root, 'nul.zip')
    python(
      [
        'import sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1], "w") as z:',
        '    z.writestr("zero.bin", b"\\x00" * 32)',
      ].join('\n'),
      [zip],
    )
    const result = unzip(zip, join(root, 'out'))
    expect(result.status, '前 32 字节全 NUL 的解压产物必须失败').toBe(3)
    expect(`${result.stdout ?? ''}`).toContain('NUL 污染 1 个')
  })

  it('only-prefix 不把未解出的 NUL 文件算进本次自检', () => {
    const root = scratch()
    const zip = join(root, 'mix.zip')
    python(
      [
        'import sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1], "w") as z:',
        '    z.writestr("app/ok.txt", b"hello")',
        '    z.writestr("home/zero.bin", b"\\x00" * 32)',
      ].join('\n'),
      [zip],
    )
    const prefixed = unzip(zip, join(root, 'prefixed'), ['--only-prefix', 'app/'])
    expect(prefixed.status, '只解 app/ 时，未写出的 home NUL 不能判本次失败').toBe(0)
    const whole = unzip(zip, join(root, 'whole'))
    expect(whole.status, '整包解压仍要抓住 home 里的 NUL').toBe(3)
  })
})
