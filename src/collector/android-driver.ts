import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildChildProcessEnv, resolveBinaryPath } from '../shared/env.ts'
import { fail } from '../shared/errors.ts'
import type { Platform, VideoKbConfig } from '../shared/types.ts'

const execFileAsync = promisify(execFile)

export interface AndroidDeviceInfo {
  serial: string
  state: string
  model?: string
}

export interface AndroidShareCapture {
  platform: Platform
  shareText: string
  url: string
  accountName: string
  titleHint: string
}

export type CleanPlaybackMode = 'fullscreen' | 'clear-screen' | 'none'

/**
 * 从 uiautomator dump XML 中查找 text 或 content-desc 匹配目标正则的节点中心坐标。
 */
export function findUiNodeCenter(
  xml: string,
  pattern: RegExp,
): { x: number; y: number; label: string } | null {
  const nodes = xml.match(/<node\b[^>]+>/g)
  if (!nodes) return null
  for (const node of nodes) {
    const text = node.match(/\btext="([^"]*)"/)?.[1]?.trim() ?? ''
    const desc = node.match(/\bcontent-desc="([^"]*)"/)?.[1]?.trim() ?? ''
    const matchedLabel = (text && pattern.test(text))
      ? text
      : (desc && pattern.test(desc))
        ? desc
        : ''
    if (!matchedLabel) continue
    const b = node.match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
    if (!b) continue
    const x1 = Number(b[1])
    const y1 = Number(b[2])
    const x2 = Number(b[3])
    const y2 = Number(b[4])
    if (x2 <= x1 || y2 <= y1) continue
    return {
      x: Math.round((x1 + x2) / 2),
      y: Math.round((y1 + y2) / 2),
      label: matchedLabel,
    }
  }
  return null
}

/**
 * 从 uiautomator dump XML 中查找播放器进度条（SeekBar）的边界坐标，用于清屏后把播放进度归零到 00:00。
 */
export function findSeekBarBounds(
  xml: string,
): { x1: number; y1: number; x2: number; y2: number; cy: number } | null {
  const nodes = xml.match(/<node\b[^>]+>/g)
  if (!nodes) return null
  for (const node of nodes) {
    const cls = node.match(/\bclass="([^"]*)"/)?.[1] ?? ''
    const desc = node.match(/\bcontent-desc="([^"]*)"/)?.[1] ?? ''
    const isSeek = /SeekBar/i.test(cls) || /进度条|播放进度/.test(desc)
    if (!isSeek) continue
    const b = node.match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
    if (!b) continue
    const x1 = Number(b[1])
    const y1 = Number(b[2])
    const x2 = Number(b[3])
    const y2 = Number(b[4])
    if (x2 - x1 < 180 || y2 <= y1) continue
    return { x1, y1, x2, y2, cy: Math.round((y1 + y2) / 2) }
  }
  return null
}

export interface IAndroidDriver {
  listDevices(): Promise<AndroidDeviceInfo[]>
  collectShareLinks(input: {
    platform: Platform
    accountName: string
    limit: number
  }): Promise<AndroidShareCapture[]>
  recordVideoWithScrcpy(input: {
    platform: Platform
    outputPath: string
    durationSec: number
    openUrl?: string
    autoStopOnLoop?: boolean
    /** 开播后是否自动尝试进入全屏观看（横屏）或清屏播放（竖屏），默认 true */
    cleanPlayback?: boolean
  }): Promise<{
    localVideoPath: string
    durationSec: number
    stoppedByLoop?: boolean
    playbackMode?: CleanPlaybackMode
  }>
}

const APP_PACKAGES: Partial<Record<Platform, { pkg: string; activity?: string }>> = {
  douyin: { pkg: 'com.ss.android.ugc.aweme' },
  bilibili: { pkg: 'tv.danmaku.bili' },
}

export class AdbScrcpyAndroidDriver implements IAndroidDriver {
  private readonly adbPath: string
  private readonly scrcpyPath: string
  private readonly deviceSerial?: string

  constructor(config: VideoKbConfig['android']) {
    this.adbPath = resolveBinaryPath(config.adbPath)
    this.scrcpyPath = resolveBinaryPath(config.scrcpyPath)
    this.deviceSerial = config.deviceSerial
  }

  private adbArgs(args: string[]): string[] {
    return this.deviceSerial ? ['-s', this.deviceSerial, ...args] : args
  }

  async listDevices(): Promise<AndroidDeviceInfo[]> {
    try {
      const { stdout } = await execFileAsync(this.adbPath, ['devices', '-l'], { timeout: 8000, env: buildChildProcessEnv() })
      const lines = stdout.split(/\r?\n/).slice(1)
      const devices: AndroidDeviceInfo[] = []
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        const parts = trimmed.split(/\s+/)
        const serial = parts[0]
        const state = parts[1]
        if (!serial || !state) continue
        const modelMatch = trimmed.match(/model:(\S+)/)
        devices.push({ serial, state, model: modelMatch?.[1] })
      }
      return devices
    } catch {
      return []
    }
  }

  async ensureOnlineDevice(): Promise<AndroidDeviceInfo> {
    const devices = await this.listDevices()
    const online = devices.find(d => d.state === 'device' && (!this.deviceSerial || d.serial === this.deviceSerial))
    if (!online) {
      let adbInstalled = false
      try {
        await execFileAsync(this.adbPath, ['version'], { timeout: 4000, env: buildChildProcessEnv() })
        adbInstalled = true
      } catch {
        adbInstalled = false
      }
      if (adbInstalled) {
        fail('ANDROID_DEVICE_UNAVAILABLE', 'adb 已安装，但当前未检测到已连接的安卓手机（请用数据线连接手机并开启「USB 调试」且点击允许调试；如果只是采集 B 站或上传本地视频，不需要连接手机）')
      }
      fail('ANDROID_DEVICE_UNAVAILABLE', '未检测到 adb 工具（请先执行 brew install android-platform-tools scrcpy，并用数据线连接开启 USB 调试的安卓手机）')
    }
    return online
  }

  async openApp(platform: Platform): Promise<void> {
    await this.ensureOnlineDevice()
    const pkg = APP_PACKAGES[platform]?.pkg
    if (!pkg) fail('INVALID_INPUT', `平台 ${platform} 不支持在安卓设备上直接拉起`)
    await execFileAsync(this.adbPath, this.adbArgs(['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1']), {
      timeout: 10000,
      env: buildChildProcessEnv(),
    })
  }

  async wakeScreen(): Promise<void> {
    await execFileAsync(
      this.adbPath,
      this.adbArgs(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']),
      { timeout: 5000, env: buildChildProcessEnv() },
    ).catch(() => undefined)
  }

  async openUrlOnDevice(url: string, platform?: Platform): Promise<void> {
    await this.ensureOnlineDevice()
    await this.wakeScreen()

    // Prefer native app deep-link scheme to open directly inside Douyin / Bilibili instead of system browser
    let targetUri = url
    let pkg: string | undefined
    const dyId = url.match(/douyin\.com\/(?:video|note)\/(\d+)/i)?.[1] ?? url.match(/modal_id=(\d+)/i)?.[1]
    const bvId = url.match(/(BV[0-9A-Za-z]+)/)?.[1]
    if (dyId) {
      targetUri = `snssdk1128://aweme/detail/${dyId}`
      pkg = APP_PACKAGES.douyin?.pkg
    } else if (bvId) {
      targetUri = `bilibili://video/${bvId}`
      pkg = APP_PACKAGES.bilibili?.pkg
    } else if (platform && /^snssdk1128:|^bilibili:/i.test(url)) {
      pkg = APP_PACKAGES[platform]?.pkg
    }

    const args = ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', targetUri]
    if (pkg) args.push('-p', pkg)
    await execFileAsync(this.adbPath, this.adbArgs(args), { timeout: 10000, env: buildChildProcessEnv() })
  }

  async readClipboard(): Promise<string> {
    await this.ensureOnlineDevice()
    const { stdout } = await execFileAsync(
      this.adbPath,
      this.adbArgs(['shell', 'cmd', 'clipboard', 'get-text']),
      { timeout: 5000, env: buildChildProcessEnv() },
    ).catch(() => ({ stdout: '' }))
    return stdout.trim()
  }

  async collectShareLinks(input: {
    platform: Platform
    accountName: string
    limit: number
  }): Promise<AndroidShareCapture[]> {
    await this.openApp(input.platform)
    // Open platform search URI when supported; fall back to reading clipboard share link(s)
    const encoded = encodeURIComponent(input.accountName)
    const searchUri = input.platform === 'bilibili'
      ? `bilibili://search?keyword=${encoded}`
      : `snssdk1128://search?keyword=${encoded}`
    await this.openUrlOnDevice(searchUri).catch(() => undefined)

    const limit = Math.min(Math.max(input.limit || 1, 1), 50)
    let clip = await this.readClipboard()
    // Brief single retry if user/device clipboard lags right after intent switch
    if (!/https?:\/\/[^\s"'<>]+/.test(clip)) {
      await new Promise(resolve => setTimeout(resolve, 600))
      clip = await this.readClipboard()
    }

    const rawMatches = clip.match(/https?:\/\/[^\s"'<>]+/g) ?? []
    const uniqueUrls = [...new Set(rawMatches.map(u => u.replace(/[.,;!?，。；！？)]+$/, '')))]
    if (uniqueUrls.length === 0) {
      fail(
        'COLLECT_FAILED',
        `已在安卓设备打开 ${input.platform} 搜索「${input.accountName}」，但剪贴板未检测到分享链接；请在手机上点击「分享→复制链接」或改用 direct-url/scrcpy-only 模式`,
      )
    }
    return uniqueUrls.slice(0, limit).map(url => ({
      platform: input.platform,
      shareText: clip,
      url,
      accountName: input.accountName,
      titleHint: clip.replace(url, '').replace(/\s+/g, ' ').trim().slice(0, 80) || input.accountName,
    }))
  }

  private async captureCenterFingerprint(): Promise<Buffer | null> {
    try {
      // Capture raw PNG from phone and downsample center 60%x40% region (excluding status bar/likes) to 16x16 grayscale
      const { stdout: pngBuf } = await execFileAsync(
        this.adbPath,
        this.adbArgs(['exec-out', 'screencap', '-p']),
        { timeout: 5000, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, env: buildChildProcessEnv() },
      )
      if (!pngBuf || pngBuf.length < 100) return null
      return await new Promise<Buffer | null>((resolve) => {
        const ff = spawn(
          'ffmpeg',
          [
            '-loglevel', 'error',
            '-f', 'png_pipe', '-i', 'pipe:0',
            '-vf', 'crop=iw*0.6:ih*0.4:iw*0.2:ih*0.3,scale=16:16,format=gray',
            '-f', 'rawvideo', 'pipe:1',
          ],
          { env: buildChildProcessEnv() },
        )
        const chunks: Buffer[] = []
        ff.stdout.on('data', (c: Buffer) => chunks.push(c))
        ff.on('error', () => resolve(null))
        ff.on('close', () => {
          const out = Buffer.concat(chunks)
          resolve(out.length === 256 ? out : null)
        })
        ff.stdin.end(pngBuf)
      })
    } catch {
      return null
    }
  }

  private fingerprintDiff(a: Buffer, b: Buffer): number {
    const len = Math.min(a.length, b.length)
    if (len === 0) return 255
    let sum = 0
    for (let i = 0; i < len; i++) sum += Math.abs(a[i]! - b[i]!)
    return sum / len
  }

  private async getScreenSize(): Promise<{ width: number; height: number }> {
    try {
      const { stdout } = await execFileAsync(
        this.adbPath,
        this.adbArgs(['shell', 'wm', 'size']),
        { timeout: 4000, env: buildChildProcessEnv() },
      )
      const m = stdout.match(/(\d+)\s*x\s*(\d+)/i)
      if (m) {
        return { width: Number(m[1]), height: Number(m[2]) }
      }
    } catch { /* fallback */ }
    return { width: 1080, height: 2400 }
  }

  private async dumpUiXml(): Promise<string | null> {
    const remotePath = '/sdcard/vkb_ui_dump.xml'
    try {
      await execFileAsync(
        this.adbPath,
        this.adbArgs(['shell', 'uiautomator', 'dump', remotePath]),
        { timeout: 6000, env: buildChildProcessEnv() },
      )
      const { stdout } = await execFileAsync(
        this.adbPath,
        this.adbArgs(['shell', 'cat', remotePath]),
        { timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: buildChildProcessEnv() },
      )
      void execFileAsync(
        this.adbPath,
        this.adbArgs(['shell', 'rm', '-f', remotePath]),
        { timeout: 3000, env: buildChildProcessEnv() },
      ).catch(() => undefined)
      return stdout
    } catch {
      return null
    }
  }

  /**
   * 尝试在手机播放页自动进入「全屏观看」（横屏视频优先）或「清屏播放」（竖屏抖音），
   * 以移除点赞/评论/底部文案遮挡，提高关键帧截图清晰度与视觉模型识字率。
   * 所有异常均静默降级，绝不影响正常录屏流程。
   */
  async tryEnableCleanPlayback(platform: Platform): Promise<CleanPlaybackMode> {
    if (platform !== 'douyin' && platform !== 'bilibili') return 'none'
    try {
      const initialXml = await this.dumpUiXml()
      if (initialXml) {
        // 1. 优先检测横屏视频的「全屏观看 / 全屏播放」按钮
        const fsNode = findUiNodeCenter(initialXml, /^(?:全屏观看|全屏播放|进入全屏)$/)
        if (fsNode) {
          await execFileAsync(
            this.adbPath,
            this.adbArgs(['shell', 'input', 'tap', String(fsNode.x), String(fsNode.y)]),
            { timeout: 4000, env: buildChildProcessEnv() },
          )
          await new Promise(resolve => setTimeout(resolve, 600))
          return 'fullscreen'
        }
      }

      // 2. 竖屏抖音：长按屏幕中上安全空白区呼出菜单，精准点击「清屏播放」
      if (platform === 'douyin') {
        const { width, height } = await this.getScreenSize()
        const pressX = Math.round(width * 0.5)
        const pressY = Math.round(height * 0.4)
        await execFileAsync(
          this.adbPath,
          this.adbArgs(['shell', 'input', 'swipe', String(pressX), String(pressY), String(pressX), String(pressY), '700']),
          { timeout: 5000, env: buildChildProcessEnv() },
        )
        await new Promise(resolve => setTimeout(resolve, 700))

        const menuXml = await this.dumpUiXml()
        const clearNode = menuXml ? findUiNodeCenter(menuXml, /清屏播放|清屏模式|纯净模式/) : null
        if (clearNode) {
          await execFileAsync(
            this.adbPath,
            this.adbArgs(['shell', 'input', 'tap', String(clearNode.x), String(clearNode.y)]),
            { timeout: 4000, env: buildChildProcessEnv() },
          )
          await new Promise(resolve => setTimeout(resolve, 500))
          return 'clear-screen'
        }

        // 未找到清屏按钮（可能已在清屏状态或弹出了其他菜单）→ 按一次返回键关闭弹窗
        await execFileAsync(
          this.adbPath,
          this.adbArgs(['shell', 'input', 'keyevent', 'KEYCODE_BACK']),
          { timeout: 4000, env: buildChildProcessEnv() },
        ).catch(() => undefined)
        await new Promise(resolve => setTimeout(resolve, 300))
      }
    } catch {
      // 任何 UI 探测失败都静默忽略，保障正常录屏
    }
    return 'none'
  }

  /**
   * 进入全屏/清屏播放后，由于页面加载与点击菜单耗时约 5-8 秒，视频开头可能已播过一段。
   * 在启动 scrcpy 录屏前尝试把播放器进度归零到 00:00，确保视频开头与清屏期间画面完整收录：
   * 1. 优先通过 uiautomator 定位 SeekBar，轻点最左端（x1 + 4）；
   * 2. 若在抖音清屏模式下 SeekBar 被隐藏，沿屏幕底部进度条热区左滑归零（不退出清屏）。
   */
  async trySeekToStart(platform: Platform, playbackMode: CleanPlaybackMode): Promise<boolean> {
    if (platform !== 'douyin' && platform !== 'bilibili') return false
    try {
      const xml = await this.dumpUiXml()
      const bar = xml ? findSeekBarBounds(xml) : null
      if (bar) {
        await execFileAsync(
          this.adbPath,
          this.adbArgs(['shell', 'input', 'tap', String(bar.x1 + 4), String(bar.cy)]),
          { timeout: 4000, env: buildChildProcessEnv() },
        )
        await new Promise(resolve => setTimeout(resolve, 260))
        return true
      }

      if (platform === 'douyin') {
        const { width, height } = await this.getScreenSize()
        const barY = playbackMode === 'fullscreen'
          ? Math.round(height * 0.91)
          : Math.round(height * 0.965)
        const startX = Math.round(width * 0.36)
        const endX = Math.max(8, Math.round(width * 0.02))
        await execFileAsync(
          this.adbPath,
          this.adbArgs(['shell', 'input', 'swipe', String(startX), String(barY), String(endX), String(barY), '220']),
          { timeout: 4000, env: buildChildProcessEnv() },
        )
        await new Promise(resolve => setTimeout(resolve, 260))
        return true
      }
    } catch {
      // 归零失败不影响后续正常录屏
    }
    return false
  }

  /**
   * 采集完成后停止手机上的视频与音频播放：
   * 发送媒体暂停键并退回手机桌面，让抖音/B站进入后台彻底停止循环播放与外放声音，
   * 不锁屏以免影响后续连续排队采集任务。
   */
  async stopPlaybackOnDevice(): Promise<void> {
    try {
      await execFileAsync(
        this.adbPath,
        this.adbArgs(['shell', 'input', 'keyevent', 'KEYCODE_MEDIA_PAUSE']),
        { timeout: 4000, env: buildChildProcessEnv() },
      ).catch(() => undefined)
      await execFileAsync(
        this.adbPath,
        this.adbArgs(['shell', 'input', 'keyevent', 'KEYCODE_HOME']),
        { timeout: 4000, env: buildChildProcessEnv() },
      ).catch(() => undefined)
    } catch {
      // 静默忽略，绝不影响采集结果
    }
  }

  async recordVideoWithScrcpy(input: {
    platform: Platform
    outputPath: string
    durationSec: number
    openUrl?: string
    autoStopOnLoop?: boolean
    cleanPlayback?: boolean
  }): Promise<{
    localVideoPath: string
    durationSec: number
    stoppedByLoop?: boolean
    playbackMode?: CleanPlaybackMode
  }> {
    await this.ensureOnlineDevice()
    fs.mkdirSync(path.dirname(input.outputPath), { recursive: true })
    if (input.openUrl) {
      await this.openUrlOnDevice(input.openUrl, input.platform).catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, 2500))
    } else {
      await this.openApp(input.platform).catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, 1500))
    }

    const playbackMode: CleanPlaybackMode = input.cleanPlayback !== false
      ? await this.tryEnableCleanPlayback(input.platform)
      : 'none'

    // 清屏/全屏操作耗时约 5-8 秒，启动 scrcpy 录屏前将进度条拉回 00:00，避免漏录开头
    await this.trySeekToStart(input.platform, playbackMode)

    const sec = Math.min(Math.max(input.durationSec, 3), 3600)
    const args: string[] = [
      ...(this.deviceSerial ? ['--serial', this.deviceSerial] : []),
      '--no-window',
      '--no-playback',
      '--audio-source=output',
      `--time-limit=${sec}`,
      `--record=${input.outputPath}`,
    ]

    const autoLoop = input.autoStopOnLoop !== false && sec >= 15
    const startedAt = Date.now()
    let stoppedByLoop = false

    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(this.scrcpyPath, args, { env: buildChildProcessEnv() })
        let stderr = ''
        let settled = false
        let loopTimer: ReturnType<typeof setInterval> | null = null

        const cleanup = () => {
          if (loopTimer) { clearInterval(loopTimer); loopTimer = null }
        }

        const killTimer = setTimeout(() => {
          if (!settled) {
            child.kill('SIGINT')
          }
        }, (sec + 30) * 1000)

        child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8') })
        child.on('error', (err) => {
          if (settled) return
          settled = true
          clearTimeout(killTimer)
          cleanup()
          reject(err)
        })
        child.on('close', (code) => {
          if (settled) return
          settled = true
          clearTimeout(killTimer)
          cleanup()
          if (stoppedByLoop || code === 0 || (fs.existsSync(input.outputPath) && fs.statSync(input.outputPath).size > 10_000)) {
            resolve()
          } else {
            reject(new Error(stderr.trim() || `scrcpy exited with code ${code}`))
          }
        })

        // Loop + static-end detection:
        // 1. Capture opening reference fingerprint at t=2s (catches short videos & clean 00:00 start)
        // 2. On loop match (2 consecutive hits after t=10s), wait 1.2s tail buffer before SIGINT so ending is never clipped
        // 3. On static end screen (5 consecutive static frames after t=15s, e.g. non-looping Bilibili), stop early cleanly
        if (autoLoop) {
          let refFp: Buffer | null = null
          let prevFp: Buffer | null = null
          let consecutiveLoopHits = 0
          let consecutiveStaticHits = 0
          let checking = false

          setTimeout(() => {
            if (!settled) void this.captureCenterFingerprint().then(fp => { refFp = fp; prevFp = fp })
          }, 2000)

          loopTimer = setInterval(async () => {
            if (settled || checking || !refFp) return
            const elapsedSec = (Date.now() - startedAt) / 1000
            if (elapsedSec < 10) return
            checking = true
            try {
              const cur = await this.captureCenterFingerprint()
              if (cur && refFp) {
                const loopDiff = this.fingerprintDiff(refFp, cur)
                if (loopDiff < 12) {
                  consecutiveLoopHits++
                  if (consecutiveLoopHits >= 2) {
                    stoppedByLoop = true
                    cleanup()
                    setTimeout(() => { if (!settled) child.kill('SIGINT') }, 1200)
                    return
                  }
                } else {
                  consecutiveLoopHits = 0
                }

                if (prevFp && elapsedSec >= 15) {
                  const frameDiff = this.fingerprintDiff(prevFp, cur)
                  if (frameDiff < 2.2) {
                    consecutiveStaticHits++
                    if (consecutiveStaticHits >= 5) {
                      stoppedByLoop = true
                      cleanup()
                      child.kill('SIGINT')
                      return
                    }
                  } else {
                    consecutiveStaticHits = 0
                  }
                }
                prevFp = cur
              }
            } finally {
              checking = false
            }
          }, 2500)
        }
      })

      const actualSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000))
      return {
        localVideoPath: input.outputPath,
        durationSec: Math.min(actualSec, sec),
        stoppedByLoop,
        playbackMode,
      }
    } catch (cause) {
      fail('RECORD_FAILED', `scrcpy 录屏失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      await this.stopPlaybackOnDevice()
    }
  }
}
