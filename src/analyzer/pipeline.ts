import fs from 'node:fs'
import path from 'node:path'
import type {
  AnalysisMode,
  AsrProvider,
  CollectedMediaItem,
  CurationResult,
  EmbeddingProvider,
  EntityRecord,
  LlmVisionProvider,
  TimestampedKeyframe,
  VideoKbConfig,
  VideoRecord,
  VisualFrameNote,
} from '../shared/types.ts'
import { fail } from '../shared/errors.ts'
import type { AutoCurator } from './auto-curator.ts'
import { formatVisualTimeline } from './llm-provider.ts'
import type { IMediaDownloader } from '../collector/media-downloader.ts'
import type { MarkdownSync } from '../storage/markdown-sync.ts'
import type { VideoKbRepository } from '../storage/repository.ts'
import type { RetentionApplyResult, RetentionManager } from '../storage/retention.ts'
import {
  extractGithubReposFromText,
  normalizeGithubRepo,
  type IGitHubEnricher,
} from './github-enricher.ts'
import type { WebKnowledgeEnricher } from './web-enricher.ts'

export interface PipelineRunResult {
  video: VideoRecord
  entities: EntityRecord[]
  markdownFiles: string[]
  retention: RetentionApplyResult
  curation?: CurationResult
}

export class AnalysisPipeline {
  private readonly config: VideoKbConfig
  private readonly repo: VideoKbRepository
  private readonly downloader: IMediaDownloader
  private readonly asr: AsrProvider
  private readonly llm: LlmVisionProvider
  private readonly visionLlm: LlmVisionProvider
  private readonly embedding: EmbeddingProvider
  private readonly github: IGitHubEnricher
  private readonly webEnricher?: WebKnowledgeEnricher
  private readonly mdSync: MarkdownSync
  private readonly retention: RetentionManager
  private readonly autoCurator?: AutoCurator

  constructor(deps: {
    config: VideoKbConfig
    repo: VideoKbRepository
    downloader: IMediaDownloader
    asr: AsrProvider
    llm: LlmVisionProvider
    visionLlm?: LlmVisionProvider
    embedding: EmbeddingProvider
    github: IGitHubEnricher
    webEnricher?: WebKnowledgeEnricher
    mdSync: MarkdownSync
    retention: RetentionManager
    autoCurator?: AutoCurator
  }) {
    this.config = deps.config
    this.repo = deps.repo
    this.downloader = deps.downloader
    this.asr = deps.asr
    this.llm = deps.llm
    this.visionLlm = deps.visionLlm ?? deps.llm
    this.embedding = deps.embedding
    this.github = deps.github
    this.webEnricher = deps.webEnricher
    this.mdSync = deps.mdSync
    this.retention = deps.retention
    this.autoCurator = deps.autoCurator
  }

  async processCollectedItem(
    item: CollectedMediaItem,
    options?: {
      keepVideo?: boolean
      prebuiltTranscript?: string
      analysisMode?: AnalysisMode
      visualMaxKeyframes?: number
      customPrompt?: string
      analyzeImages?: boolean
      forceVerify?: boolean
      skipAutoDistill?: boolean
    },
  ): Promise<PipelineRunResult> {
    const account = this.repo.upsertAccount({
      platform: item.platform,
      externalId: item.accountExternalId || item.accountName,
      name: item.accountName,
      profileUrl: item.accountProfileUrl ?? '',
    })

    const isWebArticle = item.platform === 'xiaohongshu' || item.platform === 'zhihu' || item.platform === 'web'
    const requestedMode: AnalysisMode = item.platform === 'image'
      ? 'visual-only'
      : (options?.analysisMode ?? 'audio-visual')
    let effectiveMode: AnalysisMode = requestedMode === 'visual-only' ? 'visual-only' : 'audio-visual'
    const visualCap = options?.visualMaxKeyframes ?? this.config.media.visualMaxKeyframes ?? 24

    let transcript = options?.prebuiltTranscript ?? item.prebuiltTranscript ?? ''
    let asrSegments: Array<{ start: number; end: number; text: string }> = []
    let keyframes = item.keyframes ?? []
    let timestampedKeyframes: TimestampedKeyframe[] = []
    let tempAudioPath: string | null = null
    const hasVideoFile = Boolean(item.localVideoPath && fs.existsSync(item.localVideoPath))
    const workDir = path.join(this.config.mediaRoot, 'frames', `${item.platform}-${item.externalVideoId}`)

    // 网页/小红书/知乎：正文较短（如小红书纯图干货）或用户勾选看图时，对本地化配图自动启用视觉模型识图并融合正文
    const shouldInspectWebImages = isWebArticle
      && keyframes.length > 0
      && (
        options?.analyzeImages === true
        || requestedMode === 'visual-only'
        || transcript.replace(/\s+/g, '').length < 220
      )
    if (shouldInspectWebImages) {
      effectiveMode = 'visual-only'
    }

    // 1. Audio / subtitle stage (skipped completely in visual-only mode)
    if (requestedMode !== 'visual-only') {
      if (!transcript && item.platform === 'bilibili' && item.sourceUrl && typeof this.downloader.extractSubtitles === 'function') {
        const subs = await this.downloader.extractSubtitles(item.sourceUrl, workDir)
        if (subs.length > 0) {
          asrSegments = subs
          transcript = subs.map(s => s.text).join(' ')
        }
      }

      if (hasVideoFile && !transcript) {
        let shouldRunAsr = true
        if (requestedMode === 'auto' && typeof this.downloader.hasAudioStream === 'function') {
          const hasAudio = await this.downloader.hasAudioStream(item.localVideoPath!)
          if (!hasAudio) {
            shouldRunAsr = false
            effectiveMode = 'visual-only'
          }
        }
        if (shouldRunAsr) {
          tempAudioPath = path.join(workDir, 'audio.wav')
          try {
            await this.downloader.extractAudio(item.localVideoPath!, tempAudioPath)
            if (typeof this.asr.transcribeWithSegments === 'function') {
              const segRes = await this.asr.transcribeWithSegments(tempAudioPath)
              transcript = segRes.text
              asrSegments = segRes.segments
            } else {
              transcript = await this.asr.transcribe(tempAudioPath)
            }
          } catch {
            transcript = transcript || ''
          }
        }
      }

      // In 'auto' mode, upgrade silent / BGM-only videos to deep visual-only analysis
      if (requestedMode === 'auto' && effectiveMode !== 'visual-only') {
        const cleanLen = transcript.replace(/\s+/g, '').length
        const durMin = Math.max(1, (item.durationSec || 60) / 60)
        if (cleanLen < 30 || (item.durationSec > 60 && cleanLen / durMin < 15)) {
          effectiveMode = 'visual-only'
        }
      }
    }

    // 2. Keyframe extraction stage
    if (hasVideoFile) {
      if (effectiveMode === 'visual-only') {
        if (typeof this.downloader.extractSmartVisualKeyframes === 'function') {
          timestampedKeyframes = await this.downloader.extractSmartVisualKeyframes(
            item.localVideoPath!,
            workDir,
            { maxFrames: visualCap },
          )
          keyframes = timestampedKeyframes.map(k => k.path)
        } else if (keyframes.length === 0) {
          keyframes = await this.downloader.extractKeyframes(item.localVideoPath!, workDir, visualCap)
          timestampedKeyframes = keyframes.map((p, i) => ({ path: p, timestampSec: i * 5 }))
        }
      } else if (keyframes.length === 0) {
        try {
          const maxFrames = this.config.media.maxKeyframes
          if (asrSegments.length > 0 && typeof this.downloader.extractKeyframesAtTimestamps === 'function') {
            const cueRe = /github|开源|安装|配置|设置|代码|终端|命令|架构|原理|对比|步骤|演示|效果|总结|避坑|模型|框架|芯片|算力|第[一二三四五六七八九十\d]|重点|核心|工具/i
            const pickedTs: number[] = []
            for (const seg of asrSegments) {
              if (cueRe.test(seg.text)) {
                const mid = (seg.start + seg.end) / 2
                if (pickedTs.every(t => Math.abs(t - mid) >= 3)) {
                  pickedTs.push(mid)
                }
              }
              if (pickedTs.length >= maxFrames) break
            }
            if (pickedTs.length < Math.min(maxFrames, asrSegments.length)) {
              const step = Math.max(1, Math.floor(asrSegments.length / maxFrames))
              for (let i = 0; i < asrSegments.length && pickedTs.length < maxFrames; i += step) {
                const mid = (asrSegments[i]!.start + asrSegments[i]!.end) / 2
                if (pickedTs.every(t => Math.abs(t - mid) >= 3)) pickedTs.push(mid)
              }
            }
            if (pickedTs.length > 0) {
              keyframes = await this.downloader.extractKeyframesAtTimestamps(item.localVideoPath!, workDir, pickedTs)
            }
          }
          if (keyframes.length === 0) {
            keyframes = await this.downloader.extractKeyframes(item.localVideoPath!, workDir, maxFrames)
          }
        } catch {
          keyframes = []
        }
      }
    } else if (effectiveMode === 'visual-only' && keyframes.length > 0) {
      timestampedKeyframes = keyframes.map((p, i) => ({ path: p, timestampSec: i * 10 }))
    }

    if (tempAudioPath && fs.existsSync(tempAudioPath)) {
      try { fs.unlinkSync(tempAudioPath) } catch { /* ignore */ }
    }

    // 3. Stage 1 (Map): batched Vision LLM frame reading for visual-only mode or image-rich web/XHS notes
    if (effectiveMode === 'visual-only') {
      if (timestampedKeyframes.length === 0) {
        if (!isWebArticle) {
          fail(
            'MEDIA_PROCESS_FAILED',
            '原视频文件已清理且没有可用关键帧，无法执行纯画面分析。请重新采集/上传视频，或在收藏时勾选「永久保留原视频」。',
          )
        }
      } else if (typeof this.visionLlm.analyzeVisualFramesBatch !== 'function') {
        if (!isWebArticle || !transcript.trim()) {
          fail(
            'VISION_MODEL_REQUIRED',
            '当前视觉模型不支持看图分析，请在「⚙ 配置 → 选 AI 模型」中为「视觉看图模型」选择多模态模型（如 Gemini、GPT-4o、Qwen-VL）。',
          )
        }
      } else {
        try {
          const batchSize = 5
          const totalBatches = Math.ceil(timestampedKeyframes.length / batchSize)
          const allFrameNotes: VisualFrameNote[] = []
          for (let b = 0; b < totalBatches; b++) {
            const batchFrames = timestampedKeyframes.slice(b * batchSize, (b + 1) * batchSize)
            const notes = await this.visionLlm.analyzeVisualFramesBatch({
              title: item.title,
              description: item.description,
              frames: batchFrames,
              batchIndex: b,
              totalBatches,
              customPrompt: options?.customPrompt,
            })
            allFrameNotes.push(...notes)
          }
          const visualTimeline = formatVisualTimeline(allFrameNotes)
          if (visualTimeline) {
            transcript = isWebArticle && transcript.trim()
              ? `${transcript.trim()}\n\n---\n【配图视觉识别提取内容】\n${visualTimeline}`
              : visualTimeline
          }
        } catch (err) {
          // 网页/小红书如果本身已有文字正文，视觉识图异常时优雅降级保留正文；纯图模式则抛出错误
          if (!isWebArticle || !transcript.trim()) throw err
        }
      }
    }

    const categories = this.repo.listCategories()
    const analysis = await this.llm.analyzeVideo({
      platform: item.platform,
      title: item.title,
      description: item.description,
      pinnedComments: item.pinnedComments,
      transcript,
      keyframes,
      categories,
      durationSec: item.durationSec,
      customPrompt: options?.customPrompt,
    })

    const finalTranscript = analysis.cleanedTranscript?.trim() || transcript
    const pickChapterKeyframe = (startSec: number, idx: number, total: number): string | undefined => {
      if (timestampedKeyframes.length > 0) {
        let best = timestampedKeyframes[0]!
        let bestDiff = Math.abs(best.timestampSec - startSec)
        for (const kf of timestampedKeyframes) {
          const d = Math.abs(kf.timestampSec - startSec)
          if (d < bestDiff) {
            best = kf
            bestDiff = d
          }
        }
        return best.path
      }
      if (keyframes.length === 0) return undefined
      if (total <= 1) return keyframes[0]
      const spreadIdx = Math.min(
        keyframes.length - 1,
        Math.round((idx * (keyframes.length - 1)) / (total - 1)),
      )
      return keyframes[spreadIdx] ?? keyframes[0]
    }

    const rawChapters = analysis.chapters ?? []
    const chapters = rawChapters.map((ch, idx) => {
      const startSec = Number(ch.startSec ?? idx * 30)
      return {
        title: ch.title || `第 ${idx + 1} 节`,
        startSec,
        endSec: Number(ch.endSec ?? (idx + 1) * 30),
        summary: ch.summary || '',
        bullets: Array.isArray(ch.bullets) ? ch.bullets.map(String).filter(Boolean) : [],
        keyframePath: ch.keyframePath || pickChapterKeyframe(startSec, idx, rawChapters.length),
      }
    })

    // Dynamically create new knowledge category if LLM/heuristic proposed one not yet in DB
    let resolvedCategoryId = analysis.categoryId || 'other'
    if (!this.repo.getCategoryById(resolvedCategoryId)) {
      const createdCat = this.repo.upsertCategory({
        id: resolvedCategoryId,
        name: analysis.categoryName?.trim() || resolvedCategoryId,
        description: `根据视频内容自动创建的知识领域`,
      })
      resolvedCategoryId = createdCat.id
    }

    const looksLikeFilenameTitle = (raw: string): boolean => {
      const t = raw.trim()
      if (!t) return true
      return /^(?:\d{10,}|wx_|img[_-]|screenshot|screen[\s_-]?shot|wechatimg|mmexport|photo_|image_|pasted|图文知识笔记|图片笔记)/i.test(t)
        || /\.(?:png|jpe?g|webp|gif|mp4|mov|mkv)$/i.test(t)
    }

    const aiTitle = analysis.title?.trim()
    const chapterFallbackTitle = chapters[0]?.title?.trim()
      ? chapters[0].title.replace(/^第\s*\d+\s*节[：:\s·-]*/u, '').trim()
      : ''
    const summaryFallbackTitle = (analysis.summary || '')
      .split(/[。！？\n]/)[0]?.trim().slice(0, 32) || ''

    const finalTitle = (item.platform === 'image' || looksLikeFilenameTitle(item.title))
      ? (aiTitle || chapterFallbackTitle || summaryFallbackTitle || item.title)
      : item.title

    const video = this.repo.upsertVideo({
      platform: item.platform,
      externalVideoId: item.externalVideoId,
      accountId: account.id,
      categoryId: resolvedCategoryId,
      title: finalTitle,
      description: item.description,
      pinnedComments: item.pinnedComments,
      sourceUrl: item.sourceUrl,
      publishedAt: item.publishedAt,
      durationSec: item.durationSec,
      captureMode: item.captureMode,
      analysisMode: effectiveMode,
      transcript: finalTranscript,
      summary: analysis.summary,
      keyPoints: analysis.keyPoints,
      chapters,
      keyframes,
      localVideoPath: item.localVideoPath,
      keepVideo: options?.keepVideo ?? false,
      status: 'analyzed',
      qualityScore: analysis.qualityScore,
      valueTier: analysis.valueTier,
      curationNote: analysis.curationNote,
      applicableScenarios: analysis.applicableScenarios,
      actionableSteps: analysis.actionableSteps,
      pitfalls: analysis.pitfalls,
      extractedArtifacts: analysis.extractedArtifacts,
    })

    // Connect video to its knowledge category in the graph so every video is part of the knowledge graph
    this.repo.upsertEdge({
      sourceType: 'video',
      sourceId: video.id,
      relation: 'RELATED',
      targetType: 'category',
      targetId: resolvedCategoryId,
      aspect: '所属领域',
    })

    // Auto-join an EXISTING topic only if its name matches; never spam-create random 1-video topics
    if (analysis.topicName && analysis.topicName.trim()) {
      const targetName = analysis.topicName.trim().toLowerCase()
      const matched = this.repo.listTopics().find(t => t.name.trim().toLowerCase() === targetName)
      if (matched) {
        this.repo.addVideoToTopic(matched.id, video.id)
      }
    }

    this.repo.replaceVideoTags(video.id, analysis.tags)

    // Merge LLM mentions + regex fallback GitHub repos
    const mentionMap = new Map<string, {
      kind: 'github_repo' | 'resource_link' | 'topic'
      name: string
      url: string
      repoFullName: string | null
      aspect: string
      partOrder: number | null
      note: string
    }>()

    for (const m of analysis.mentions) {
      const normalizedRepo = m.repoFullName
        ? normalizeGithubRepo(m.repoFullName)
        : (m.url ? normalizeGithubRepo(m.url) : null)
      const key = normalizedRepo ? `github:${normalizedRepo}` : `${m.kind}:${m.name.toLowerCase()}`
      mentionMap.set(key, {
        kind: normalizedRepo ? 'github_repo' : m.kind,
        name: normalizedRepo ?? m.name,
        url: normalizedRepo ? `https://github.com/${normalizedRepo}` : (m.url ?? ''),
        repoFullName: normalizedRepo,
        aspect: m.aspect || '综合讲解',
        partOrder: m.partOrder ?? null,
        note: m.note || '',
      })
    }

    const fallbackRepos = extractGithubReposFromText(
      `${item.title}\n${item.description}\n${item.pinnedComments}\n${transcript}`,
    )
    for (const repoName of fallbackRepos) {
      const key = `github:${repoName}`
      if (!mentionMap.has(key)) {
        mentionMap.set(key, {
          kind: 'github_repo',
          name: repoName,
          url: `https://github.com/${repoName}`,
          repoFullName: repoName,
          aspect: '视频提及',
          partOrder: null,
          note: `从视频文本/评论中自动识别仓库 ${repoName}`,
        })
      }
    }

    const normalizeTerm = (raw: string): string =>
      raw.replace(/\s+/g, ' ').replace(/^[\s#·•\-—:：]+|[\s，。；、,.;:：]+$/g, '').trim()

    const savedEntities: EntityRecord[] = []
    const entityByName = new Map<string, EntityRecord>()

    for (const m of mentionMap.values()) {
      let enriched = null
      if (m.repoFullName) {
        enriched = await this.github.fetchRepoInfo(m.repoFullName)
      }
      const cleanName = enriched?.fullName ?? normalizeTerm(m.name)
      if (!cleanName) continue
      const entity = this.repo.upsertEntity({
        kind: m.kind,
        name: cleanName,
        canonicalUrl: enriched?.htmlUrl ?? m.url,
        repoFullName: enriched?.fullName ?? m.repoFullName,
        description: enriched?.description ?? '',
        language: enriched?.language ?? '',
        stars: enriched?.stars ?? null,
        topics: enriched?.topics ?? [],
        enrichedAt: enriched ? new Date().toISOString() : null,
      })
      savedEntities.push(entity)
      entityByName.set(entity.name.toLowerCase(), entity)
      entityByName.set(m.name.trim().toLowerCase(), entity)
      if (entity.repoFullName) entityByName.set(entity.repoFullName.toLowerCase(), entity)

      this.repo.upsertEdge({
        sourceType: 'video',
        sourceId: video.id,
        relation: 'COVERS',
        targetType: 'entity',
        targetId: entity.id,
        aspect: m.aspect,
        partOrder: m.partOrder,
        note: m.note,
      })
    }

    for (const rel of analysis.entityRelations) {
      const fromKey = normalizeTerm(rel.from).toLowerCase()
      const toClean = normalizeTerm(rel.to)
      const toKey = toClean.toLowerCase()
      const fromEnt = entityByName.get(fromKey)
      let toEnt = entityByName.get(toKey)
      // 图书情报学上位词（BT）：当存在 SUBTOPIC_OF 关系但上位父概念尚未建节点时，自动创建规范上位词节点
      if (fromEnt && !toEnt && rel.relation === 'SUBTOPIC_OF' && toClean.length >= 2 && toClean.length <= 24) {
        toEnt = this.repo.upsertEntity({
          kind: 'topic',
          name: toClean,
          description: '上位主题概念（知识森林父节点）',
        })
        savedEntities.push(toEnt)
        entityByName.set(toKey, toEnt)
      }
      if (fromEnt && toEnt && fromEnt.id !== toEnt.id) {
        this.repo.upsertEdge({
          sourceType: 'entity',
          sourceId: fromEnt.id,
          relation: rel.relation,
          targetType: 'entity',
          targetId: toEnt.id,
          note: rel.note,
        })
      }
    }

    // Active GitHub & web search enrichment (auto-discovers repos, docs, apps & websites)
    if (this.webEnricher) {
      try {
        const enrichedOut = await this.webEnricher.enrich({
          title: video.title,
          summary: video.summary,
          transcript: video.transcript,
          tags: analysis.tags,
          mentionNames: savedEntities.map(e => e.name),
          existingRepoFullNames: savedEntities.map(e => e.repoFullName).filter((x): x is string => Boolean(x)),
        })
        for (const repoInfo of enrichedOut.discoveredRepos) {
          const entity = this.repo.upsertEntity({
            kind: 'github_repo',
            name: repoInfo.fullName,
            canonicalUrl: repoInfo.htmlUrl || `https://github.com/${repoInfo.fullName}`,
            repoFullName: repoInfo.fullName,
            description: repoInfo.description,
            language: repoInfo.language,
            stars: repoInfo.stars,
            topics: repoInfo.topics,
            enrichedAt: new Date().toISOString(),
          })
          if (!savedEntities.some(e => e.id === entity.id)) {
            savedEntities.push(entity)
          }
          this.repo.upsertEdge({
            sourceType: 'video',
            sourceId: video.id,
            relation: 'RELATED',
            targetType: 'entity',
            targetId: entity.id,
            aspect: '联网推荐开源项目',
            note: repoInfo.description || `与视频相关的开源仓库 ${repoInfo.fullName}`,
          })
        }
        if (enrichedOut.enrichments.length > 0) {
          this.repo.updateVideoEnrichments(video.id, enrichedOut.enrichments)
        }
      } catch {
        /* enrichment is best-effort and never blocks main note persistence */
      }
    }

    // Generate embedding for hybrid semantic search (including structured scenarios/steps/pitfalls/artifacts)
    const freshVideo = this.repo.getVideoById(video.id) ?? video
    const docForEmbedding = [
      freshVideo.title,
      freshVideo.summary,
      freshVideo.keyPoints.join(' '),
      (freshVideo.applicableScenarios ?? []).join(' '),
      (freshVideo.actionableSteps ?? []).join(' '),
      (freshVideo.pitfalls ?? []).join(' '),
      (freshVideo.extractedArtifacts ?? []).map(a => `${a.label} ${a.content}`).join(' '),
      (freshVideo.tags ?? []).join(' '),
      savedEntities.map(e => `${e.name} ${e.description}`).join(' '),
      freshVideo.transcript.slice(0, 2000),
    ].join('\n')

    const vec = await this.embedding.embed(docForEmbedding)
    this.repo.dbWrap.upsertVideoEmbedding(video.id, this.embedding.name, vec)

    // Run automated quality curation, semantic deduplication & anti-pollution routing
    let curation: CurationResult | undefined
    if (this.autoCurator) {
      curation = await this.autoCurator.evaluateAndRoute(freshVideo, vec, {
        forceVerify: options?.forceVerify,
        skipAutoDistill: options?.skipAutoDistill,
      })
    }

    // Sync Obsidian Markdown notes, mark related Evergreen Wikis dirty, & apply video file retention
    if (!curation || curation.libraryStatus === 'verified') {
      this.repo.markEvergreenWikisDirtyForVideo(video.id)
    }
    const retention = this.retention.applyPolicy(video.id)
    const { writtenFiles } = this.mdSync.syncForVideo(video.id)

    return {
      video: this.repo.getVideoById(video.id)!,
      entities: savedEntities,
      markdownFiles: writtenFiles,
      retention,
      curation,
    }
  }
}
