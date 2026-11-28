import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => path.join(os.tmpdir(), 'ms365-fake-userdata') },
}))

const { resolveDataHome } = await import('../src/main/data-home')

const tmpDirs: string[] = []

function mkTmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(d)
  return d
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  delete process.env.MS365AGENT_HOME
})

describe('resolveDataHome', () => {
  it('优先使用 --data-dir 参数', () => {
    const dir = mkTmp('m365-arg-')
    const r = resolveDataHome([`--data-dir=${dir}`], path.join(dir, 'exe'))
    expect(r.source).toBe('arg')
    expect(r.dir).toBe(path.resolve(dir))
  })

  it('其次使用 MS365AGENT_HOME', () => {
    const dir = mkTmp('m365-env-')
    process.env.MS365AGENT_HOME = dir
    const r = resolveDataHome([], path.join(dir, 'exe'))
    expect(r.source).toBe('env')
    expect(r.dir).toBe(path.resolve(dir))
  })

  it('便携标记存在时落在 exe 同级 data', () => {
    const exeDir = mkTmp('m365-portable-')
    fs.writeFileSync(path.join(exeDir, 'portable.marker'), '')
    const r = resolveDataHome([], exeDir)
    expect(r.source).toBe('portable')
    expect(r.dir).toBe(path.join(exeDir, 'data'))
  })

  it('参数指向不可写路径时继续往下找', () => {
    const base = mkTmp('m365-bad-')
    const file = path.join(base, 'not-a-dir')
    fs.writeFileSync(file, 'x')
    // 以「文件」当父目录，mkdir 必然失败
    const r = resolveDataHome([`--data-dir=${path.join(file, 'sub')}`], mkTmp('m365-exe-'))
    expect(['arg', 'env']).not.toContain(r.source)
  })
})
