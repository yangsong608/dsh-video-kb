import crypto from 'node:crypto'
import path from 'node:path'
import { fail } from '../shared/errors.ts'
import type { CaptureMode, CollectedMediaItem, CollectRequest, VideoKbConfig } from '../shared/types.ts'
import type { IAndroidDriver } from './android-driver.ts'
import { parseShareInput, resolveShortShareUrl, type IMediaDownloader } from './media-downloader.ts'
import { detectPlatformFromUrl, isWebArticlePlatform, WebArticleCollector } from './web-collector.ts'

export class VideoCollector {
  private readonly config: VideoKbConfig
  private readonly android: IAndroidDriver
  private readonly downloader: IMediaDownloader
  private readonly webCollector: WebArticleCollector

  constructor(
    config: VideoKbConfig,
    android: IAndroidDriver,
    downloader: IMediaDownloader,
    webCollector?: WebArticleCollector,
  ) {
    this.config = config
    this.android = android
    this.downloader = downloader
    this.webCollector = webCollector ?? new WebArticleCollector(config)
  }

  async collect(req: CollectRequest): Promise<CollectedMediaItem[]> {
    // 自动识别小红书 / 知乎 / 微信公众号 / 任意互联网网址，走三级级联网页解析器
    const resolvedPlatform = req.url ? detectPlatformFromUrl(req.url, req.platform) : req.platform
    if (isWebArticlePlatform(resolvedPlatform)) {
      return this.webCollector.collect({ ...req, platform: resolvedPlatform })
    }

    const mode: CaptureMode = req.mode ?? this.config.defaultCaptureMode
    const limit = Math.min(Math.max(req.limit ?? 5, 1), 50)
    const recordDurationSec = req.recordDurationSec ?? this.config.android.defaultRecordSec

    if (mode === 'direct-url') {
      if (!req.url) {
        fail('INVALID_INPUT', 'direct-url 模式必须提供 url 或分享口令')
      }
      const parsed = parseShareInput(req.url, req.platform)
      const dl = await this.downloader.downloadVideo({
        platform: parsed.platform,
        url: parsed.url,
        outputDir: path.join(this.config.mediaRoot, parsed.platform),
      })
      return [{
        ...dl,
        captureMode: 'direct-url',
        usedFallbackScrcpy: false,
      }]
    }

    if (mode === 'scrcpy-only') {
      const parsed = req.url ? await resolveShortShareUrl(parseShareInput(req.url, req.platform)) : null
      const externalVideoId = parsed?.externalVideoId
        ?? `rec-${crypto.createHash('sha1').update(`${req.platform}:${req.accountName ?? ''}:${Date.now()}`).digest('hex').slice(0, 10)}`
      const outPath = path.join(this.config.mediaRoot, req.platform, `${externalVideoId}.mp4`)
      const rec = await this.android.recordVideoWithScrcpy({
        platform: req.platform,
        outputPath: outPath,
        durationSec: recordDurationSec,
        openUrl: parsed?.url,
        autoStopOnLoop: req.autoStopOnLoop,
      })
      const finalAccount = req.accountName || parsed?.accountHint || '安卓录屏账号'
      return [{
        platform: parsed?.platform ?? req.platform,
        externalVideoId,
        accountExternalId: `name-${finalAccount}`,
        accountName: finalAccount,
        title: parsed?.titleHint || `${finalAccount} 录屏视频`,
        description: '',
        pinnedComments: '',
        sourceUrl: parsed?.url ?? `android://${req.platform}/${externalVideoId}`,
        publishedAt: new Date().toISOString().slice(0, 10),
        durationSec: rec.durationSec,
        captureMode: 'scrcpy-only',
        usedFallbackScrcpy: false,
        localVideoPath: rec.localVideoPath,
      }]
    }

    // hybrid mode:
    // 1. Obtain target URLs (directly provided OR via Android ADB share capture)
    const targets: Array<{ url: string; accountName?: string; titleHint?: string }> = []
    if (req.url) {
      const parsed = await resolveShortShareUrl(parseShareInput(req.url, req.platform))
      targets.push({
        url: parsed.url,
        accountName: req.accountName || parsed.accountHint || undefined,
        titleHint: parsed.titleHint,
      })
    } else if (req.accountName) {
      const shares = await this.android.collectShareLinks({
        platform: req.platform,
        accountName: req.accountName,
        limit,
      })
      for (const s of shares.slice(0, limit)) {
        targets.push({ url: s.url, accountName: s.accountName, titleHint: s.titleHint })
      }
    } else {
      fail('INVALID_INPUT', 'hybrid 模式需至少提供 accountName 或 url')
    }

    const items: CollectedMediaItem[] = []
    for (const t of targets) {
      const parsed = await resolveShortShareUrl(parseShareInput(t.url, req.platform))
      const resolvedAccount = t.accountName || parsed.accountHint || '未知博主'
      try {
        const dl = await this.downloader.downloadVideo({
          platform: parsed.platform,
          url: parsed.url,
          outputDir: path.join(this.config.mediaRoot, parsed.platform),
        })
        items.push({
          ...dl,
          accountName: dl.accountName === '未知博主' && resolvedAccount !== '未知博主' ? resolvedAccount : dl.accountName,
          captureMode: 'hybrid',
          usedFallbackScrcpy: false,
        })
      } catch {
        // Automatic fallback to scrcpy audio+video recording on Android device
        const outPath = path.join(this.config.mediaRoot, parsed.platform, `${parsed.externalVideoId}-scrcpy.mp4`)
        const rec = await this.android.recordVideoWithScrcpy({
          platform: parsed.platform,
          outputPath: outPath,
          durationSec: recordDurationSec,
          openUrl: parsed.url,
          autoStopOnLoop: req.autoStopOnLoop,
        })
        items.push({
          platform: parsed.platform,
          externalVideoId: parsed.externalVideoId,
          accountExternalId: resolvedAccount !== '未知博主' ? `name-${resolvedAccount}` : 'android-fallback',
          accountName: resolvedAccount,
          title: t.titleHint || parsed.titleHint || parsed.externalVideoId,
          description: '',
          pinnedComments: '',
          sourceUrl: parsed.url,
          publishedAt: new Date().toISOString().slice(0, 10),
          durationSec: rec.durationSec,
          captureMode: 'hybrid',
          usedFallbackScrcpy: true,
          localVideoPath: rec.localVideoPath,
        })
      }
    }
    return items
  }
}
