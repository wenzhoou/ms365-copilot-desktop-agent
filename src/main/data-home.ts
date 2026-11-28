import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'

export type DataHomeSource = 'arg' | 'env' | 'portable' | 'public' | 'userdata'

export interface DataHome {
  /** 数据根目录（绝对路径） */
  dir: string
  /** 该目录是怎么选出来的，UI 上要显示，方便排查 */
  source: DataHomeSource
}

const PUBLIC_HOME = 'C:\\Users\\Public\\Ms365DesktopAgent'

/** 目录能不能写：创建 + 落一个探针文件再删掉 */
export function isWritable(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const probe = path.join(dir, '.write-probe')
    fs.writeFileSync(probe, 'ok')
    fs.rmSync(probe, { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 数据根解析顺序（与计划一致）：
 *   1. --data-dir=<path>
 *   2. MS365AGENT_HOME
 *   3. <exe 同级>\portable.marker 存在 → <exe 同级>\data（绿色版）
 *   4. C:\Users\Public\Ms365DesktopAgent（ASCII 路径，不需要管理员；中文/日文用户名也安全）
 *   5. Electron 默认 userData
 */
export function resolveDataHome(
  argv: string[] = process.argv,
  exeDir: string = path.dirname(process.execPath),
): DataHome {
  const argVal = argv.find((a) => a.startsWith('--data-dir='))?.slice('--data-dir='.length)
  if (argVal && isWritable(argVal)) return { dir: path.resolve(argVal), source: 'arg' }

  const envVal = process.env.MS365AGENT_HOME
  if (envVal && isWritable(envVal)) return { dir: path.resolve(envVal), source: 'env' }

  if (fs.existsSync(path.join(exeDir, 'portable.marker'))) {
    const portable = path.join(exeDir, 'data')
    if (isWritable(portable)) return { dir: portable, source: 'portable' }
  }

  if (process.platform === 'win32' && isWritable(PUBLIC_HOME)) {
    return { dir: PUBLIC_HOME, source: 'public' }
  }

  const fallback = path.join(app.getPath('userData'))
  fs.mkdirSync(fallback, { recursive: true })
  return { dir: fallback, source: 'userdata' }
}

/** Edge 的独立 profile 目录（登录态就存在这里，换机不可迁移） */
export function edgeProfileDir(dataHome: DataHome): string {
  return path.join(dataHome.dir, 'edge-profile')
}
