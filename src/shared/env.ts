import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * 在 macOS GUI 宿主（如 DSH 桌面端）下，默认 PATH 常缺少 Homebrew 与 ~/.local/bin。
 * 统一补齐常用路径，避免 adb / scrcpy / ffmpeg / yt-dlp 报 ENOENT。
 */
export function buildChildProcessEnv(): NodeJS.ProcessEnv {
  const extra = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(os.homedir(), '.local', 'bin'),
  ]
  const current = process.env.PATH ?? ''
  const parts = current.split(path.delimiter).filter(Boolean)
  for (const dir of extra) {
    if (!parts.includes(dir)) parts.push(dir)
  }
  return {
    ...process.env,
    PATH: parts.join(path.delimiter),
  }
}

/**
 * 当传入命令名（如 'adb'）而非绝对路径时，优先在 Homebrew / 常见目录解析真实路径，
 * 避免 macOS GUI 进程在某些 Node/Electron 环境下找不到 /opt/homebrew/bin 下的二进制。
 */
export function resolveBinaryPath(cmd: string): string {
  if (!cmd || path.isAbsolute(cmd) || cmd.includes(path.sep)) return cmd
  const dirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(os.homedir(), '.local', 'bin'),
  ]
  for (const dir of dirs) {
    const candidate = path.join(dir, cmd)
    if (fs.existsSync(candidate)) return candidate
  }
  return cmd
}
