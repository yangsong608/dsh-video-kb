import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { MockAsrProvider } from '../src/analyzer/asr-provider.ts'
import { LocalHashEmbeddingProvider } from '../src/analyzer/embedding-provider.ts'
import type { IGitHubEnricher } from '../src/analyzer/github-enricher.ts'
import {
  DshHostLlmProvider,
  formatVisualTimeline,
  HeuristicLlmProvider,
} from '../src/analyzer/llm-provider.ts'
import type { LlmVisionProvider, VisualFrameNote } from '../src/shared/types.ts'
import { AnalysisPipeline } from '../src/analyzer/pipeline.ts'
import { findUiNodeCenter, type IAndroidDriver } from '../src/collector/android-driver.ts'
import { VideoCollector } from '../src/collector/collector.ts'
import {
  deduplicateFrameFingerprints,
  parseShareInput,
  parseShowinfoTimestamps,
  planGapFillTimestamps,
  type IMediaDownloader,
} from '../src/collector/media-downloader.ts'
import { resolveConfig } from '../src/shared/config.ts'
import { VideoKbDatabase } from '../src/storage/database.ts'
import { MarkdownSync } from '../src/storage/markdown-sync.ts'
import { VideoKbRepository } from '../src/storage/repository.ts'
import { RetentionManager } from '../src/storage/retention.ts'

describe('03. Collector Modes (hybrid fallback / scrcpy-only / direct-url) & End-to-End Pipeline', () => {
  it('parses Douyin and Bilibili share strings accurately', () => {
    const dy = parseShareInput('8.92 复制打开抖音，看看【隶先生数智视界】 https://www.douyin.com/video/7456789012345678901 开源工具')
    assert.equal(dy.platform, 'douyin')
    assert.equal(dy.externalVideoId, '7456789012345678901')

    const bili = parseShareInput('【超强AI手机控制】 https://www.bilibili.com/video/BV1Ab4y1E7Zz/')
    assert.equal(bili.platform, 'bilibili')
    assert.equal(bili.externalVideoId, 'BV1Ab4y1E7Zz')
  })

  it('falls back to scrcpy recording automatically in hybrid mode when download fails, and runs full analysis pipeline', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkb-pipe-'))
    const config = resolveConfig({
      dataRoot: tmpDir,
      keepVideoByDefault: false,
      github: { enrichOnline: false, apiBaseUrl: 'https://api.github.com' },
    })
    const db = new VideoKbDatabase(config.dbPath)
    const repo = new VideoKbRepository(db)

    try {
      let scrcpyInvoked = 0
      const fakeAndroid: IAndroidDriver = {
        async listDevices() {
          return [{ serial: 'emulator-5554', state: 'device', model: 'Pixel_8' }]
        },
        async collectShareLinks(input) {
          return [{
            platform: input.platform,
            shareText: '分享视频 https://www.douyin.com/video/777888999',
            url: 'https://www.douyin.com/video/777888999',
            accountName: input.accountName,
            titleHint: 'ESP32 与 DroidRun 手机控制方案实战第1集',
          }]
        },
        async recordVideoWithScrcpy(input) {
          scrcpyInvoked++
          fs.mkdirSync(path.dirname(input.outputPath), { recursive: true })
          fs.writeFileSync(input.outputPath, 'recorded-mp4-bytes')
          return { localVideoPath: input.outputPath, durationSec: input.durationSec }
        },
      }

      const failingDownloader: IMediaDownloader = {
        async downloadVideo() {
          throw new Error('HTTP 403 anti-bot challenge')
        },
        async extractAudio(_videoPath, outputAudioPath) {
          fs.mkdirSync(path.dirname(outputAudioPath), { recursive: true })
          fs.writeFileSync(outputAudioPath, 'fake-wav')
          return outputAudioPath
        },
        async extractKeyframes(_videoPath, outputDir) {
          fs.mkdirSync(outputDir, { recursive: true })
          const f = path.join(outputDir, 'frame-01.jpg')
          fs.writeFileSync(f, 'fake-jpg')
          return [f]
        },
      }

      const collector = new VideoCollector(config, fakeAndroid, failingDownloader)

      // 1. hybrid mode -> download fails -> automatic scrcpy fallback
      const collected = await collector.collect({
        platform: 'douyin',
        mode: 'hybrid',
        accountName: '隶先生数智视界',
        recordDurationSec: 15,
      })
      assert.equal(collected.length, 1)
      assert.equal(collected[0]!.usedFallbackScrcpy, true)
      assert.equal(scrcpyInvoked, 1)

      // 2. scrcpy-only mode
      const recOnly = await collector.collect({
        platform: 'bilibili',
        mode: 'scrcpy-only',
        accountName: '极客UP',
        recordDurationSec: 10,
      })
      assert.equal(recOnly.length, 1)
      assert.equal(recOnly[0]!.captureMode, 'scrcpy-only')
      assert.equal(scrcpyInvoked, 2)

      // 3. Run full analysis pipeline on hybrid fallback item
      const mockGithub: IGitHubEnricher = {
        async fetchRepoInfo(repoFullName) {
          return {
            fullName: repoFullName.toLowerCase(),
            htmlUrl: `https://github.com/${repoFullName.toLowerCase()}`,
            description: 'Enriched repo description',
            language: 'Python',
            stars: 5678,
            topics: ['android', 'agent'],
          }
        },
      }

      const pipeline = new AnalysisPipeline({
        config,
        repo,
        downloader: failingDownloader,
        asr: new MockAsrProvider('今天演示如何在安卓手机使用 https://github.com/droidrun/mobilerun 控制抖音，属于第1集安装教程。'),
        llm: new HeuristicLlmProvider(),
        embedding: new LocalHashEmbeddingProvider(128),
        github: mockGithub,
        mdSync: new MarkdownSync(config.vaultRoot, repo),
        retention: new RetentionManager(repo, false),
      })

      const result = await pipeline.processCollectedItem(collected[0]!)
      assert.equal(result.video.status, 'analyzed')
      assert.equal(result.video.categoryId, 'mobile-automation')
      assert.ok(result.entities.some(e => e.repoFullName === 'droidrun/mobilerun' && e.stars === 5678))
      assert.equal(result.retention.action, 'deleted') // default policy cleans up MP4 after analysis
      assert.ok(result.markdownFiles.length >= 3)
      for (const file of result.markdownFiles) {
        assert.equal(fs.existsSync(file), true)
      }
    } finally {
      db.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('DshHostLlmProvider attaches keyframe image blocks and gracefully retries text-only on vision error', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkb-dsh-llm-'))
    const frameFile = path.join(tmpDir, 'frame-01.jpg')
    fs.writeFileSync(frameFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))

    const seenBlockCounts: number[] = []
    const mockDshLlm = {
      async prepareCall() {
        return {
          config: {},
          async *stream(opts: Record<string, unknown>) {
            const messages = opts.messages as Array<{ content: Array<{ type: string }> }>
            const blocks = messages[0]!.content
            seenBlockCounts.push(blocks.length)
            if (blocks.some(b => b.type === 'image')) {
              yield { type: 'finish', reason: { kind: 'error', failure: { message: 'vision unsupported' } } }
              return
            }
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                summary: '文本降级重试后的精准摘要',
                keyPoints: ['要点A'],
                categoryId: 'ai-agent',
                tags: ['AI Agent'],
                mentions: [],
                entityRelations: [],
              }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    }

    try {
      const provider = new DshHostLlmProvider(mockDshLlm)
      const res = await provider.analyzeVideo({
        platform: 'bilibili',
        title: '测试多模态降级',
        description: '',
        pinnedComments: '',
        transcript: '测试口播内容',
        keyframes: [frameFile],
        categories: [],
      })
      assert.deepEqual(seenBlockCounts, [2, 1])
      assert.equal(res.summary, '文本降级重试后的精准摘要')
      assert.equal(res.categoryId, 'ai-agent')

      // When DSH attachments service is present, images must be saved via saveImage() and passed as { type: 'image', attachment: ref }
      const pngFile = path.join(tmpDir, 'slide.png')
      fs.writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      const savedCalls: Array<{ mediaType: string; name?: string }> = []
      let receivedImageBlock: Record<string, unknown> | undefined
      const mockVisionLlm = {
        async prepareCall() {
          return {
            config: { model: 'deepseek-flash' },
            async *stream(input: { messages: Array<{ content: Array<Record<string, unknown>> }> }) {
              receivedImageBlock = input.messages[0]?.content.find(b => b.type === 'image')
              yield {
                type: 'text-delta',
                text: JSON.stringify([{ timestampSec: 0, screenTitle: '架构图', ocrText: 'DeepSeek Flash', keyTakeaway: '架构' }]),
              }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }
        },
      }
      const mockAttachments = {
        async saveImage(input: { data: Uint8Array; mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; name?: string }) {
          savedCalls.push({ mediaType: input.mediaType, name: input.name })
          return { attachmentId: 'sha256:test-ref-1', mediaType: input.mediaType, bytes: input.data.length, width: 100, height: 100 }
        },
      }
      const visionProvider = new DshHostLlmProvider(mockVisionLlm, () => ({ provider: 'deepseek', model: 'deepseek-flash' }), () => mockAttachments)
      const notes = await visionProvider.analyzeVisualFramesBatch({
        title: '图片测试',
        description: '',
        frames: [{ path: pngFile, timestampSec: 0 }],
        batchIndex: 0,
        totalBatches: 1,
      })
      assert.equal(savedCalls.length, 1)
      assert.equal(savedCalls[0]!.mediaType, 'image/png')
      assert.equal((receivedImageBlock?.attachment as { attachmentId?: string })?.attachmentId, 'sha256:test-ref-1')
      assert.equal(notes[0]?.screenTitle, '架构图')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('smart visual keyframe helpers parse scene timestamps, fill static gaps, and deduplicate near-identical frames', () => {
    const stderr = `
[Parsed_showinfo_1 @ 0x1] n:   0 pts:  1250 pts_time:1.25   pos:1234 fmt:yuv420p
[Parsed_showinfo_1 @ 0x1] n:   1 pts: 14800 pts_time:14.8   pos:5678 fmt:yuv420p
`
    assert.deepEqual(parseShowinfoTimestamps(stderr), [1.25, 14.8])

    // Static video with 0 scene changes must still get evenly spaced fill-in timestamps
    const staticFills = planGapFillTimestamps([], 60, 10)
    assert.ok(staticFills.length >= 6 && staticFills.length <= 10)
    assert.ok(staticFills[0]! >= 0 && staticFills[staticFills.length - 1]! < 60)

    // Large gap between scene changes (1.25s -> 45s) should be filled
    const gapFills = planGapFillTimestamps([1.25, 45], 60, 12)
    assert.ok(gapFills.some(t => t > 10 && t < 35))

    // Perceptual fingerprint deduplication drops near-identical consecutive frames
    const fpA = new Uint8Array(256).fill(40)
    const fpAAlmost = new Uint8Array(256).fill(43)
    const fpB = new Uint8Array(256).fill(180)
    const kept = deduplicateFrameFingerprints([
      { item: 'frame-1', fingerprint: fpA },
      { item: 'frame-2-dup', fingerprint: fpAAlmost },
      { item: 'frame-3-new', fingerprint: fpB },
    ], 6)
    assert.deepEqual(kept, ['frame-1', 'frame-3-new'])

    // Verify uiautomator XML node center parsing for Douyin fullscreen & clear-screen buttons
    const sampleDouyinMenuXml = `
      <hierarchy>
        <node text="不感兴趣" content-desc="" bounds="[208,1606][416,1676]" />
        <node text="清屏播放" content-desc="" bounds="[208,2282][416,2352]" />
        <node text="全屏观看" content-desc="" bounds="[440,1520][820,1600]" />
      </hierarchy>
    `
    assert.deepEqual(findUiNodeCenter(sampleDouyinMenuXml, /清屏播放/), { x: 312, y: 2317, label: '清屏播放' })
    assert.deepEqual(findUiNodeCenter(sampleDouyinMenuXml, /^(?:全屏观看|全屏播放)$/), { x: 630, y: 1560, label: '全屏观看' })
    assert.equal(findUiNodeCenter(sampleDouyinMenuXml, /不存在的按钮/), null)
  })

  it('supports visual-only Map-Reduce batching (skipping ASR), auto-upgrade on BGM-only audio, and VISION_MODEL_REQUIRED error', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkb-visual-pipe-'))
    const config = resolveConfig({ dataRoot: tmpDir })
    const db = new VideoKbDatabase(config.dbPath)
    const repo = new VideoKbRepository(db)

    try {
      const dummyVideo = path.join(tmpDir, 'silent-demo.mp4')
      fs.writeFileSync(dummyVideo, 'fake-mp4')
      const frameFiles: Array<{ path: string; timestampSec: number }> = []
      for (let i = 0; i < 12; i++) {
        const f = path.join(tmpDir, `vf-${i + 1}.jpg`)
        fs.writeFileSync(f, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
        frameFiles.push({ path: f, timestampSec: i * 10 })
      }

      let audioExtracted = 0
      let asrCalled = 0
      const batchSizes: number[] = []

      const mockDownloader: IMediaDownloader = {
        async downloadVideo() { throw new Error('not used') },
        async extractAudio() { audioExtracted += 1; return path.join(tmpDir, 'a.wav') },
        async extractKeyframes() { return frameFiles.slice(0, 4).map(f => f.path) },
        async hasAudioStream() { return true },
        async extractSmartVisualKeyframes() { return frameFiles },
      }

      const countingAsr = {
        name: 'counting-asr',
        async transcribe() { asrCalled += 1; return '嗯' },
      }

      const mockVisionLlm: LlmVisionProvider = {
        name: 'mock-vision',
        async analyzeVideo(input) {
          return new HeuristicLlmProvider().analyzeVideo(input)
        },
        async analyzeVisualFramesBatch(input) {
          batchSizes.push(input.frames.length)
          return input.frames.map((fr, i): VisualFrameNote => ({
            timestampSec: fr.timestampSec,
            screenTitle: `步骤 ${input.batchIndex * 5 + i + 1}`,
            ocrText: `界面文字-${fr.timestampSec}s`,
            codeOrCommands: fr.timestampSec === 10 ? 'docker compose up -d' : '',
            visualAction: '点击保存并运行',
            keyTakeaway: `完成第 ${input.batchIndex * 5 + i + 1} 步配置`,
          }))
        },
      }

      const pipeline = new AnalysisPipeline({
        config,
        repo,
        downloader: mockDownloader,
        asr: countingAsr,
        llm: new HeuristicLlmProvider(),
        visionLlm: mockVisionLlm,
        embedding: new LocalHashEmbeddingProvider(128),
        github: { async fetchRepoInfo() { return null } },
        mdSync: new MarkdownSync(config.vaultRoot, repo),
        retention: new RetentionManager(repo, true),
      })

      // 1. Explicit visual-only mode: skips audio & ASR, batches 12 frames as [5, 5, 2]
      const resVisual = await pipeline.processCollectedItem({
        platform: 'local',
        externalVideoId: 'vis-12-frames',
        accountExternalId: 'local',
        accountName: '本地上传',
        title: 'Docker 部署无声演示',
        description: '',
        pinnedComments: '',
        sourceUrl: '',
        publishedAt: '2026-12-09',
        durationSec: 120,
        captureMode: 'local-upload',
        localVideoPath: dummyVideo,
      }, { keepVideo: true, analysisMode: 'visual-only' })

      assert.equal(audioExtracted, 0)
      assert.equal(asrCalled, 0)
      assert.deepEqual(batchSizes, [5, 5, 2])
      assert.equal(resVisual.video.analysisMode, 'visual-only')
      assert.match(resVisual.video.transcript, /\[00:10\]/)
      assert.match(resVisual.video.transcript, /docker compose up -d/)

      // 2. Auto mode on BGM-only / nearly silent video ("嗯") auto-upgrades to visual-only
      batchSizes.length = 0
      const resAuto = await pipeline.processCollectedItem({
        platform: 'local',
        externalVideoId: 'auto-bgm-only',
        accountExternalId: 'local',
        accountName: '本地上传',
        title: '纯BGM演示视频',
        description: '',
        pinnedComments: '',
        sourceUrl: '',
        publishedAt: '2026-12-09',
        durationSec: 120,
        captureMode: 'local-upload',
        localVideoPath: dummyVideo,
      }, { keepVideo: true, analysisMode: 'auto' })

      assert.equal(asrCalled, 1)
      assert.deepEqual(batchSizes, [5, 5, 2])
      assert.equal(resAuto.video.analysisMode, 'visual-only')

      // 3. Text-only DshHostLlmProvider throws VISION_MODEL_REQUIRED in visual-only mode
      const textOnlyDsh = new DshHostLlmProvider({
        async prepareCall() {
          return {
            config: {},
            async *stream() {
              yield { type: 'finish', reason: { kind: 'error', failure: { message: 'images not supported' } } }
            },
          }
        },
      })
      const failPipe = new AnalysisPipeline({
        config,
        repo,
        downloader: mockDownloader,
        asr: countingAsr,
        llm: new HeuristicLlmProvider(),
        visionLlm: textOnlyDsh,
        embedding: new LocalHashEmbeddingProvider(128),
        github: { async fetchRepoInfo() { return null } },
        mdSync: new MarkdownSync(config.vaultRoot, repo),
        retention: new RetentionManager(repo, true),
      })
      await assert.rejects(
        () => failPipe.processCollectedItem({
          platform: 'local',
          externalVideoId: 'vis-fail',
          accountExternalId: 'local',
          accountName: '本地上传',
          title: '无声测试',
          description: '',
          pinnedComments: '',
          sourceUrl: '',
          publishedAt: '2026-12-09',
          durationSec: 30,
          captureMode: 'local-upload',
          localVideoPath: dummyVideo,
        }, { keepVideo: true, analysisMode: 'visual-only' }),
        (err: unknown) => Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'VISION_MODEL_REQUIRED'),
      )

      // 4. formatVisualTimeline produces readable chronological timeline
      const timeline = formatVisualTimeline([{
        timestampSec: 65,
        screenTitle: '安装完成',
        ocrText: 'Success',
        codeOrCommands: 'pnpm build',
        visualAction: '展示绿标',
        keyTakeaway: '构建成功',
      }])
      assert.match(timeline, /\[01:05\]/)
      assert.match(timeline, /pnpm build/)
    } finally {
      db.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
