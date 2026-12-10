import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildChildProcessEnv, resolveBinaryPath } from '../shared/env.ts'
import { fail } from '../shared/errors.ts'
import type { AsrSegment, Platform, TimestampedKeyframe, VideoKbConfig } from '../shared/types.ts'

const execFileAsync = promisify(execFile)

export interface ParsedShareLink {
  platform: Platform
  url: string
  externalVideoId: string
  titleHint: string
  accountHint: string
}

export interface DownloadedVideoMetadata {
  platform: Platform
  externalVideoId: string
  accountExternalId: string
  accountName: string
  accountProfileUrl: string
  title: string
  description: string
  pinnedComments: string
  sourceUrl: string
  publishedAt: string
  durationSec: number
  localVideoPath: string
}

export interface IMediaDownloader {
  downloadVideo(input: {
    platform: Platform
    url: string
    outputDir: string
  }): Promise<DownloadedVideoMetadata>
  extractAudio(videoPath: string, outputAudioPath: string): Promise<string>
  extractKeyframes(videoPath: string, outputDir: string, maxFrames: number): Promise<string[]>
  extractKeyframesAtTimestamps?(videoPath: string, outputDir: string, timestampsSec: number[]): Promise<string[]>
  extractSmartVisualKeyframes?(
    videoPath: string,
    outputDir: string,
    options?: { maxFrames?: number; sceneThreshold?: number },
  ): Promise<TimestampedKeyframe[]>
  hasAudioStream?(videoPath: string): Promise<boolean>
  extractSubtitles?(url: string, outputDir: string): Promise<AsrSegment[]>
}

export function parseShowinfoTimestamps(stderr: string): number[] {
  const result: number[] = []
  const re = /pts_time:\s*(\d+(?:\.\d+)?)/g
  for (const m of stderr.matchAll(re)) {
    const val = Number.parseFloat(m[1] ?? '')
    if (Number.isFinite(val)) {
      result.push(Math.round(val * 100) / 100)
    }
  }
  return result
}

export function planGapFillTimestamps(
  existingSec: number[],
  durationSec: number,
  maxFrames: number,
): number[] {
  const dur = Math.max(durationSec, 1)
  const cap = Math.max(1, maxFrames)
  const sorted = [...new Set(existingSec.filter(t => Number.isFinite(t) && t >= 0 && t < dur))]
    .sort((a, b) => a - b)

  if (sorted.length === 0) {
    const count = Math.min(cap, Math.max(3, Math.ceil(dur / 8)))
    const step = dur / count
    const fills: number[] = []
    for (let i = 0; i < count; i++) {
      const ts = Math.round((i * step + Math.min(1, step * 0.25)) * 10) / 10
      if (ts < dur) fills.push(ts)
    }
    return fills
  }

  const maxGap = Math.max(8, dur / cap)
  const anchors = [0, ...sorted, dur]
  const fills: number[] = []
  for (let i = 0; i < anchors.length - 1; i++) {
    const a = anchors[i]!
    const b = anchors[i + 1]!
    const gap = b - a
    if (gap > maxGap * 1.2) {
      const subdivisions = Math.max(1, Math.floor(gap / maxGap))
      const step = gap / (subdivisions + 1)
      for (let k = 1; k <= subdivisions; k++) {
        const ts = Math.round((a + step * k) * 10) / 10
        if (ts > 0.2 && ts < dur - 0.2) fills.push(ts)
      }
    }
  }
  return fills
}

export function deduplicateFrameFingerprints<T>(
  items: Array<{ item: T; fingerprint: Uint8Array }>,
  madThreshold = 6,
): T[] {
  const kept: Array<{ item: T; fingerprint: Uint8Array }> = []
  for (const entry of items) {
    const prev = kept[kept.length - 1]
    if (!prev || prev.fingerprint.length === 0 || entry.fingerprint.length === 0) {
      kept.push(entry)
      continue
    }
    const len = Math.min(prev.fingerprint.length, entry.fingerprint.length)
    let diffSum = 0
    for (let i = 0; i < len; i++) {
      diffSum += Math.abs(prev.fingerprint[i]! - entry.fingerprint[i]!)
    }
    const mad = diffSum / len
    if (mad >= madThreshold) {
      kept.push(entry)
    }
  }
  return kept.map(k => k.item)
}

export function parseSrtToSegments(srt: string): AsrSegment[] {
  const blocks = srt.replace(/\r\n/g, '\n').split(/\n{2,}/)
  const segments: AsrSegment[] = []
  const toSec = (ts: string): number => {
    const m = ts.trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/)
    if (!m) return 0
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000
  }
  for (const block of blocks) {
    const lines = block.trim().split('\n')
    const timeLineIdx = lines.findIndex(l => l.includes('-->'))
    if (timeLineIdx === -1) continue
    const [startRaw, endRaw] = lines[timeLineIdx]!.split('-->')
    const text = lines.slice(timeLineIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim()
    if (!text) continue
    segments.push({ start: toSec(startRaw ?? ''), end: toSec(endRaw ?? ''), text })
  }
  return segments
}

export function parseShareInput(raw: string, fallbackPlatform?: Platform): ParsedShareLink {
  const urlMatch = raw.match(/https?:\/\/[^\s"'<>]+/)
  const url = urlMatch ? urlMatch[0].replace(/[.,;!?，。；！？)]+$/, '') : ''
  if (!url) {
    fail('INVALID_INPUT', `无法从输入中解析出有效视频链接：${raw.slice(0, 80)}`)
  }

  let platform: Platform = fallbackPlatform ?? 'douyin'
  if (/bilibili\.com|b23\.tv/i.test(url)) {
    platform = 'bilibili'
  } else if (/douyin\.com|iesdouyin\.com/i.test(url)) {
    platform = 'douyin'
  }

  let externalVideoId = ''
  if (platform === 'bilibili') {
    const bv = url.match(/(BV[0-9A-Za-z]+)/)
    const av = url.match(/av(\d+)/i)
    externalVideoId = bv?.[1] ?? (av ? `av${av[1]}` : '')
  } else {
    const dy = url.match(/video\/(\d+)/) ?? url.match(/modal_id=(\d+)/)
    externalVideoId = dy?.[1] ?? ''
  }
  if (!externalVideoId) {
    externalVideoId = crypto.createHash('sha1').update(url).digest('hex').slice(0, 12)
  }

  let accountHint = ''
  const dyAuthorMatch = raw.match(/【([^【】]{1,40}?)的作品】/)
  if (dyAuthorMatch?.[1]) {
    accountHint = dyAuthorMatch[1].trim()
  }

  let titleHint = raw
    .replace(url, ' ')
    .replace(/^\s*\d+(?:\.\d+)?\s*复制打开抖音[，,\s]*(?:看看)?/u, '')
    .replace(/【[^【】]{1,40}?的作品】/u, '')
    // Strip Douyin share trailing gibberish tokens in any order (e.g. ufO:/ :9pm 04/05 R@X.ZZ)
    .replace(/\b[A-Za-z]{2,6}:\/\b/g, ' ')
    .replace(/\b[A-Za-z0-9]@[A-Za-z0-9._-]{2,8}\b/g, ' ')
    .replace(/(?:^|\s):\d{1,2}[ap]m\b/gi, ' ')
    .replace(/\b\d{2}\/\d{2}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)

  if (!titleHint) {
    titleHint = raw.replace(url, '').replace(/\s+/g, ' ').trim().slice(0, 120)
  }

  return { platform, url, externalVideoId, titleHint, accountHint }
}

export async function resolveShortShareUrl(parsed: ParsedShareLink): Promise<ParsedShareLink> {
  if (!/v\.douyin\.com|b23\.tv/i.test(parsed.url)) return parsed
  try {
    const resp = await fetch(parsed.url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
      signal: AbortSignal.timeout(6000),
    })
    const finalUrl = resp.url
    if (finalUrl && finalUrl !== parsed.url) {
      const reparsed = parseShareInput(finalUrl, parsed.platform)
      return {
        ...parsed,
        url: finalUrl,
        externalVideoId: reparsed.externalVideoId || parsed.externalVideoId,
      }
    }
  } catch {
    /* network offline or blocked; keep original short URL */
  }
  return parsed
}

export class YtDlpFfmpegMediaDownloader implements IMediaDownloader {
  private readonly ytDlpPath: string
  private readonly ffmpegPath: string

  constructor(config: VideoKbConfig['media']) {
    this.ytDlpPath = resolveBinaryPath(config.ytDlpPath)
    this.ffmpegPath = resolveBinaryPath(config.ffmpegPath)
  }

  async downloadVideo(input: {
    platform: Platform
    url: string
    outputDir: string
  }): Promise<DownloadedVideoMetadata> {
    fs.mkdirSync(input.outputDir, { recursive: true })
    const parsed = parseShareInput(input.url, input.platform)
    const outTemplate = path.join(input.outputDir, `${parsed.platform}-${parsed.externalVideoId}.%(ext)s`)

    try {
      const { stdout } = await execFileAsync(
        this.ytDlpPath,
        [
          '--no-playlist',
          '--write-info-json',
          '--print-json',
          '-f', 'mp4/bestvideo+bestaudio/best',
          '--merge-output-format', 'mp4',
          '-o', outTemplate,
          parsed.url,
        ],
        { timeout: 1_200_000, maxBuffer: 16 * 1024 * 1024, env: buildChildProcessEnv() },
      )

      const lastJsonLine = stdout.trim().split(/\r?\n/).reverse().find(l => l.trim().startsWith('{'))
      const info = lastJsonLine ? JSON.parse(lastJsonLine) as Record<string, unknown> : {}
      const localVideoPath = String(info._filename ?? path.join(input.outputDir, `${parsed.platform}-${parsed.externalVideoId}.mp4`))
      const uploadDate = typeof info.upload_date === 'string' && info.upload_date.length === 8
        ? `${info.upload_date.slice(0, 4)}-${info.upload_date.slice(4, 6)}-${info.upload_date.slice(6, 8)}`
        : new Date().toISOString().slice(0, 10)

      return {
        platform: parsed.platform,
        externalVideoId: String(info.id ?? parsed.externalVideoId),
        accountExternalId: String(info.uploader_id ?? info.channel_id ?? 'unknown'),
        accountName: String(info.uploader ?? info.channel ?? '未知博主'),
        accountProfileUrl: String(info.uploader_url ?? info.channel_url ?? ''),
        title: String(info.title ?? parsed.titleHint ?? parsed.externalVideoId),
        description: String(info.description ?? ''),
        pinnedComments: '',
        sourceUrl: String(info.webpage_url ?? parsed.url),
        publishedAt: uploadDate,
        durationSec: Number(info.duration ?? 0),
        localVideoPath,
      }
    } catch (cause) {
      fail('DOWNLOAD_FAILED', `yt-dlp 下载失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  async extractAudio(videoPath: string, outputAudioPath: string): Promise<string> {
    fs.mkdirSync(path.dirname(outputAudioPath), { recursive: true })
    try {
      await execFileAsync(
        this.ffmpegPath,
        ['-y', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', outputAudioPath],
        { timeout: 600_000, env: buildChildProcessEnv() },
      )
      return outputAudioPath
    } catch (cause) {
      fail('MEDIA_PROCESS_FAILED', `ffmpeg 抽音轨失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  async extractKeyframes(videoPath: string, outputDir: string, maxFrames: number): Promise<string[]> {
    fs.mkdirSync(outputDir, { recursive: true })
    const count = Math.min(Math.max(maxFrames, 1), 24)
    const pattern = path.join(outputDir, 'frame-%02d.jpg')

    // Probe total duration so long videos (up to 1 hour) sample keyframes evenly across the full timeline
    let intervalSec = 5
    try {
      const ffprobeBin = this.ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')
      const { stdout } = await execFileAsync(
        ffprobeBin,
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', videoPath],
        { timeout: 15_000, env: buildChildProcessEnv() },
      )
      const dur = Number.parseFloat(stdout.trim())
      if (Number.isFinite(dur) && dur > count * 5) {
        intervalSec = Math.max(5, Math.floor(dur / count))
      }
    } catch {
      /* fallback to default 5s interval */
    }

    try {
      await execFileAsync(
        this.ffmpegPath,
        ['-y', '-i', videoPath, '-vf', `fps=1/${intervalSec},scale=1280:-1`, '-frames:v', String(count), pattern],
        { timeout: 600_000, env: buildChildProcessEnv() },
      )
      return fs.readdirSync(outputDir)
        .filter(f => f.startsWith('frame-') && f.endsWith('.jpg'))
        .sort()
        .map(f => path.join(outputDir, f))
    } catch (cause) {
      fail('MEDIA_PROCESS_FAILED', `ffmpeg 抽关键帧失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }

  async extractKeyframesAtTimestamps(videoPath: string, outputDir: string, timestampsSec: number[]): Promise<string[]> {
    fs.mkdirSync(outputDir, { recursive: true })
    const uniqueTs = [...new Set(timestampsSec.map(t => Math.max(0, Math.round(t * 10) / 10)))].sort((a, b) => a - b).slice(0, 24)
    const saved: string[] = []
    for (let i = 0; i < uniqueTs.length; i++) {
      const ts = uniqueTs[i]!
      const outFile = path.join(outputDir, `frame-${String(i + 1).padStart(2, '0')}.jpg`)
      try {
        await execFileAsync(
          this.ffmpegPath,
          ['-y', '-ss', String(ts), '-i', videoPath, '-frames:v', '1', '-vf', 'scale=1280:-1', '-q:v', '3', outFile],
          { timeout: 60_000, env: buildChildProcessEnv() },
        )
        if (fs.existsSync(outFile) && fs.statSync(outFile).size > 0) {
          saved.push(outFile)
        }
      } catch {
        /* ignore single timestamp seek error */
      }
    }
    return saved
  }

  async extractSubtitles(url: string, outputDir: string): Promise<AsrSegment[]> {
    fs.mkdirSync(outputDir, { recursive: true })
    const outTpl = path.join(outputDir, 'sub.%(ext)s')
    try {
      await execFileAsync(
        this.ytDlpPath,
        [
          '--no-playlist',
          '--skip-download',
          '--write-subs',
          '--write-auto-subs',
          '--sub-lang', 'zh-Hans,zh-CN,zh,ai-zh,en',
          '--convert-subs', 'srt',
          '-o', outTpl,
          url,
        ],
        { timeout: 45_000, env: buildChildProcessEnv() },
      )
      return fs.readdirSync(outputDir)
        .filter(f => f.startsWith('sub.') && f.endsWith('.srt'))
        .sort()[0]
      ? (() => {
          const srtFile = fs.readdirSync(outputDir)
            .filter(f => f.startsWith('sub.') && f.endsWith('.srt'))
            .sort()[0]!
          const full = path.join(outputDir, srtFile)
          const content = fs.readFileSync(full, 'utf8')
          try { fs.unlinkSync(full) } catch { /* ignore */ }
          return parseSrtToSegments(content)
        })()
      : []
    } catch {
      return []
    }
  }

  async hasAudioStream(videoPath: string): Promise<boolean> {
    try {
      const ffprobeBin = this.ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')
      const { stdout } = await execFileAsync(
        ffprobeBin,
        ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', videoPath],
        { timeout: 15_000, env: buildChildProcessEnv() },
      )
      return stdout.trim().length > 0
    } catch {
      return true
    }
  }

  private async computeImageFingerprint(imagePath: string): Promise<Uint8Array> {
    try {
      const { stdout } = await execFileAsync(
        this.ffmpegPath,
        ['-v', 'error', '-i', imagePath, '-vf', 'scale=16:16,format=gray', '-f', 'rawvideo', 'pipe:1'],
        { timeout: 10_000, encoding: 'buffer', maxBuffer: 1024 * 1024, env: buildChildProcessEnv() },
      )
      return new Uint8Array(stdout as unknown as Buffer)
    } catch {
      return new Uint8Array(0)
    }
  }

  async extractSmartVisualKeyframes(
    videoPath: string,
    outputDir: string,
    options?: { maxFrames?: number; sceneThreshold?: number },
  ): Promise<TimestampedKeyframe[]> {
    fs.mkdirSync(outputDir, { recursive: true })
    const maxFrames = Math.min(Math.max(options?.maxFrames ?? 24, 4), 48)
    const sceneThreshold = options?.sceneThreshold ?? 0.22

    // 1. Probe duration
    let durationSec = 60
    try {
      const ffprobeBin = this.ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')
      const { stdout } = await execFileAsync(
        ffprobeBin,
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', videoPath],
        { timeout: 15_000, env: buildChildProcessEnv() },
      )
      const dur = Number.parseFloat(stdout.trim())
      if (Number.isFinite(dur) && dur > 0) durationSec = dur
    } catch {
      /* keep default duration estimate */
    }

    // 2. Scene-change detection via ffmpeg select + showinfo
    const candidates: TimestampedKeyframe[] = []
    const scenePattern = path.join(outputDir, 'scene-%03d.jpg')
    try {
      const { stderr } = await execFileAsync(
        this.ffmpegPath,
        [
          '-y', '-i', videoPath,
          '-vf', `select='gt(scene,${sceneThreshold})',showinfo,scale=1280:-1`,
          '-vsync', 'vfr',
          '-frames:v', String(Math.min(maxFrames * 2, 64)),
          '-q:v', '3',
          scenePattern,
        ],
        { timeout: 600_000, maxBuffer: 16 * 1024 * 1024, env: buildChildProcessEnv() },
      )
      const sceneTs = parseShowinfoTimestamps(stderr)
      const sceneFiles = fs.readdirSync(outputDir)
        .filter(f => f.startsWith('scene-') && f.endsWith('.jpg'))
        .sort()
      for (let i = 0; i < sceneFiles.length; i++) {
        const ts = sceneTs[i] ?? Math.round(((i + 1) * durationSec) / (sceneFiles.length + 1))
        candidates.push({ path: path.join(outputDir, sceneFiles[i]!), timestampSec: ts })
      }
    } catch {
      /* fall through to gap fill-in */
    }

    // 3. Gap fill-in for static/slow/continuous stretches
    const fillTs = planGapFillTimestamps(
      candidates.map(c => c.timestampSec),
      durationSec,
      maxFrames,
    ).slice(0, maxFrames)
    for (let i = 0; i < fillTs.length; i++) {
      const ts = fillTs[i]!
      const outFile = path.join(outputDir, `fill-${String(i + 1).padStart(3, '0')}.jpg`)
      try {
        await execFileAsync(
          this.ffmpegPath,
          ['-y', '-ss', String(ts), '-i', videoPath, '-frames:v', '1', '-vf', 'scale=1280:-1', '-q:v', '3', outFile],
          { timeout: 60_000, env: buildChildProcessEnv() },
        )
        if (fs.existsSync(outFile) && fs.statSync(outFile).size > 0) {
          candidates.push({ path: outFile, timestampSec: ts })
        }
      } catch {
        /* ignore single seek failure */
      }
    }

    candidates.sort((a, b) => a.timestampSec - b.timestampSec)

    // 4. Perceptual fingerprint deduplication
    const withFp: Array<{ item: TimestampedKeyframe; fingerprint: Uint8Array }> = []
    for (const c of candidates) {
      const fp = await this.computeImageFingerprint(c.path)
      withFp.push({ item: c, fingerprint: fp })
    }
    let deduped = deduplicateFrameFingerprints(withFp, 6)

    // 5. Uniform thinning if above maxFrames (preserving first & last)
    if (deduped.length > maxFrames) {
      const picked: TimestampedKeyframe[] = []
      const step = (deduped.length - 1) / (maxFrames - 1)
      for (let i = 0; i < maxFrames; i++) {
        picked.push(deduped[Math.round(i * step)]!)
      }
      deduped = picked
    }

    // Fallback to standard uniform extraction if somehow empty
    if (deduped.length === 0) {
      const fallbackPaths = await this.extractKeyframes(videoPath, outputDir, Math.min(maxFrames, 12))
      return fallbackPaths.map((p, idx) => ({
        path: p,
        timestampSec: Math.round((idx * durationSec) / Math.max(1, fallbackPaths.length)),
      }))
    }

    return deduped
  }
}
