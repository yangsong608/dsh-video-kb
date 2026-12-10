import type { AutomationSettings, CurationResult, ValueTier, VideoRecord } from '../shared/types.ts'
import type { VideoKbDatabase } from '../storage/database.ts'
import type { MarkdownSync } from '../storage/markdown-sync.ts'
import type { VideoKbRepository } from '../storage/repository.ts'
import type { SkillDistiller } from './skill-distiller.ts'

function tokenizeTitle(s: string): Set<string> {
  const clean = s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const tokens = new Set<string>()
  for (const part of clean.split(/\s+/)) {
    if (part.length >= 2) tokens.add(part)
    if (/[\u4e00-\u9fa5]{2,}/.test(part)) {
      for (let i = 0; i < part.length - 1; i++) {
        tokens.add(part.slice(i, i + 2))
      }
    }
  }
  return tokens
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  const union = a.size + b.size - inter
  return union === 0 ? 0 : inter / union
}

function clampScore(raw: number | undefined, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.round(Math.min(5, Math.max(1, raw)) * 10) / 10
}

function normalizeTier(raw: string | undefined, score: number, video: VideoRecord): ValueTier {
  if (raw === 'L0' || raw === 'L1' || raw === 'L2' || raw === 'L3') return raw
  const hasAction = (video.actionableSteps?.length ?? 0) >= 2 || (video.extractedArtifacts?.length ?? 0) >= 1
  if (hasAction && score >= 3.8) return 'L3'
  if (score <= 2.4) return 'L0'
  if (score >= 3.5) return 'L2'
  return 'L1'
}

export class AutoCurator {
  private readonly db: VideoKbDatabase
  private readonly repo: VideoKbRepository
  private readonly getMdSync: () => MarkdownSync
  private readonly getSettings: () => AutomationSettings
  private readonly getSkillDistiller?: () => SkillDistiller | undefined

  constructor(deps: {
    db: VideoKbDatabase
    repo: VideoKbRepository
    getMdSync: () => MarkdownSync
    getSettings: () => AutomationSettings
    getSkillDistiller?: () => SkillDistiller | undefined
  }) {
    this.db = deps.db
    this.repo = deps.repo
    this.getMdSync = deps.getMdSync
    this.getSettings = deps.getSettings
    this.getSkillDistiller = deps.getSkillDistiller
  }

  /**
   * 复合语义查重 + 质量评估 + 零人工自动分流（正式库 / 自动合并增量 / 隔离区 / 自动蒸馏 L3 Skill）。
   */
  async evaluateAndRoute(
    video: VideoRecord,
    embeddingVec: Float32Array | null,
    options?: { forceVerify?: boolean; skipAutoDistill?: boolean },
  ): Promise<CurationResult> {
    const settings = this.getSettings()
    const qualityScore = clampScore(video.qualityScore, this.estimateHeuristicScore(video))
    const valueTier = normalizeTier(video.valueTier, qualityScore, video)
    const baseNote = video.curationNote?.trim() || this.defaultCurationNote(qualityScore, valueTier)

    // 1. 复合查重：仅与现有 verified 正式库笔记比对
    const verifiedOthers = this.repo.listVideos({ libraryStatus: 'verified', limit: 2000 })
      .filter(v => v.id !== video.id)

    const curEntityIds = new Set(this.repo.getEntitiesForVideo(video.id).map(e => e.entity.id))
    const curTitleTokens = tokenizeTitle(video.title)

    const vecSimMap = new Map<string, number>()
    if (embeddingVec && verifiedOthers.length > 0) {
      const candidateIds = new Set(verifiedOthers.map(v => v.id))
      for (const hit of this.db.searchByVector(embeddingVec, 12, candidateIds)) {
        vecSimMap.set(hit.videoId, hit.similarity)
      }
    }

    let bestMatch: VideoRecord | null = null
    let bestComposite = 0
    let bestSharedEntities = 0

    for (const cand of verifiedOthers) {
      const vecSim = vecSimMap.get(cand.id) ?? 0
      const candEntities = new Set(this.repo.getEntitiesForVideo(cand.id).map(e => e.entity.id))
      let shared = 0
      for (const eid of curEntityIds) if (candEntities.has(eid)) shared++
      const entJaccard = jaccard(curEntityIds, candEntities)
      const titleJaccard = jaccard(curTitleTokens, tokenizeTitle(cand.title))
      const composite = 0.55 * vecSim + 0.30 * entJaccard + 0.15 * titleJaccard
      if (composite > bestComposite) {
        bestComposite = composite
        bestMatch = cand
        bestSharedEntities = shared
      }
    }

    // 计算相对最相似老笔记的增量要点数量
    const countNovelPoints = (target: VideoRecord): number => {
      const oldText = `${target.title} ${target.summary} ${(target.keyPoints ?? []).join(' ')} ${(target.actionableSteps ?? []).join(' ')}`.toLowerCase()
      const newItems = [...(video.keyPoints ?? []), ...(video.actionableSteps ?? []), ...(video.pitfalls ?? [])]
      let novel = 0
      for (const item of newItems) {
        const keyChunk = item.trim().slice(0, 14).toLowerCase()
        if (keyChunk.length >= 4 && !oldText.includes(keyChunk)) novel++
      }
      return novel
    }

    // 若用户显式强制收录（手动重分析 / 显式 /skill / 关闭自动治理），直接进正式库
    if (!settings.autoCurateEnabled || options?.forceVerify) {
      this.repo.updateVideoCuration(video.id, {
        libraryStatus: 'verified',
        qualityScore,
        valueTier,
        noveltyStatus: bestComposite >= 0.80 && bestSharedEntities >= 1 ? 'duplicate' : 'new',
        similarVideoId: bestMatch?.id ?? null,
        curationNote: baseNote,
      })
      return {
        libraryStatus: 'verified',
        qualityScore,
        valueTier,
        noveltyStatus: 'new',
        similarVideoId: bestMatch?.id ?? null,
        similarVideoTitle: bestMatch?.title ?? null,
        similarity: Math.round(bestComposite * 100) / 100,
        curationNote: baseNote,
      }
    }

    // 2. 分流规则 A：高相似度重复且无明显新要点 → 自动隔离防污染
    if (bestMatch && bestSharedEntities >= 1 && bestComposite >= 0.80) {
      const novelCount = countNovelPoints(bestMatch)
      if (novelCount < 2) {
        const note = `♻️ 与正式库《${bestMatch.title}》高度重复（相似度 ${Math.round(bestComposite * 100)}%），已自动隔离不污染知识图谱`
        this.repo.updateVideoCuration(video.id, {
          libraryStatus: 'archived',
          qualityScore,
          valueTier,
          noveltyStatus: 'duplicate',
          similarVideoId: bestMatch.id,
          curationNote: note,
        })
        return {
          libraryStatus: 'archived',
          qualityScore,
          valueTier,
          noveltyStatus: 'duplicate',
          similarVideoId: bestMatch.id,
          similarVideoTitle: bestMatch.title,
          similarity: Math.round(bestComposite * 100) / 100,
          curationNote: note,
        }
      }
    }

    // 3. 分流规则 B：中高相似度且共享核心实体 + 含增量新要点 → 自动融合增量进老笔记，新重复项归档
    if (bestMatch && bestSharedEntities >= 1 && bestComposite >= 0.58) {
      const novelCount = countNovelPoints(bestMatch)
      if (novelCount >= 2 && qualityScore > settings.autoArchiveMaxScore) {
        this.repo.mergeIncrementalIntoVideo(bestMatch.id, video)
        try { this.getMdSync().syncForVideo(bestMatch.id) } catch { /* ignore */ }
        const note = `🔄 已将 ${novelCount} 条增量新要点自动融合进正式库《${bestMatch.title}》，本重复条目已归档防膨胀`
        this.repo.updateVideoCuration(video.id, {
          libraryStatus: 'archived',
          qualityScore,
          valueTier,
          noveltyStatus: 'incremental',
          similarVideoId: bestMatch.id,
          curationNote: note,
        })
        return {
          libraryStatus: 'archived',
          qualityScore,
          valueTier,
          noveltyStatus: 'incremental',
          similarVideoId: bestMatch.id,
          similarVideoTitle: bestMatch.title,
          similarity: Math.round(bestComposite * 100) / 100,
          mergedIntoVideoId: bestMatch.id,
          curationNote: note,
        }
      }
    }

    // 4. 分流规则 C：低分或 L0 水货 → 自动隔离防污染
    if (qualityScore <= settings.autoArchiveMaxScore || valueTier === 'L0') {
      const note = `🗑️ AI 评估为低信息密度/水货（${qualityScore}★ · ${valueTier}），已自动隔离不进入星图与问答，随时可在隔离区捞回`
      this.repo.updateVideoCuration(video.id, {
        libraryStatus: 'archived',
        qualityScore,
        valueTier,
        noveltyStatus: 'new',
        similarVideoId: bestMatch?.id ?? null,
        curationNote: note,
      })
      return {
        libraryStatus: 'archived',
        qualityScore,
        valueTier,
        noveltyStatus: 'new',
        similarVideoId: bestMatch?.id ?? null,
        similarVideoTitle: bestMatch?.title ?? null,
        similarity: Math.round(bestComposite * 100) / 100,
        curationNote: note,
      }
    }

    // 5. 分流规则 D：优质新知 → 自动收入正式库；若属于 L3 高分可执行资产，顺手自动蒸馏草稿 Skill
    this.repo.updateVideoCuration(video.id, {
      libraryStatus: 'verified',
      qualityScore,
      valueTier,
      noveltyStatus: 'new',
      similarVideoId: bestMatch?.id ?? null,
      curationNote: baseNote,
    })

    let autoDistilledSkillId: string | null = null
    let autoDistilledSkillName: string | null = null
    if (
      !options?.skipAutoDistill
      && settings.autoDistillL3Skill
      && valueTier === 'L3'
      && qualityScore >= settings.autoDistillMinScore
    ) {
      const distiller = this.getSkillDistiller?.()
      if (distiller) {
        try {
          const skill = await distiller.distill({ videoIds: [video.id] })
          autoDistilledSkillId = skill.id
          autoDistilledSkillName = skill.name
        } catch {
          /* Auto skill distillation failure must never break ingestion */
        }
      }
    }

    return {
      libraryStatus: 'verified',
      qualityScore,
      valueTier,
      noveltyStatus: 'new',
      similarVideoId: bestMatch?.id ?? null,
      similarVideoTitle: bestMatch?.title ?? null,
      similarity: Math.round(bestComposite * 100) / 100,
      autoDistilledSkillId,
      autoDistilledSkillName,
      curationNote: baseNote,
    }
  }

  private estimateHeuristicScore(video: VideoRecord): number {
    let score = 3.0
    if ((video.keyPoints?.length ?? 0) >= 3) score += 0.4
    if ((video.actionableSteps?.length ?? 0) >= 2) score += 0.5
    if ((video.extractedArtifacts?.length ?? 0) >= 1) score += 0.4
    if ((video.pitfalls?.length ?? 0) >= 1) score += 0.3
    if ((video.summary?.length ?? 0) < 35 && (video.keyPoints?.length ?? 0) <= 1) score -= 1.0
    return Math.round(Math.min(5, Math.max(1.5, score)) * 10) / 10
  }

  private defaultCurationNote(score: number, tier: ValueTier): string {
    if (tier === 'L3') return `高实操价值（${score}★），含可执行步骤或命令，适合沉淀为 Agent Skill`
    if (tier === 'L2') return `结构化认知与方法论（${score}★），适合沉淀进正式知识库与常青 Wiki`
    if (tier === 'L1') return `实用工具/资源线索（${score}★），已收录便于后续按需检索`
    return `信息密度偏低或时效性资讯（${score}★）`
  }
}
