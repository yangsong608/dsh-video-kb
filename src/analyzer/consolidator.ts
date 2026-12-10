import type { DshLlmServiceLike, DshModelSelection } from './llm-provider.ts'
import type {
  ConsolidationApplyInput,
  ConsolidationApplyResult,
  ConsolidationHierarchySuggestion,
  ConsolidationMergeSuggestion,
  ConsolidationPlan,
  ConsolidationPruneSuggestion,
} from '../shared/types.ts'
import type { MarkdownSync } from '../storage/markdown-sync.ts'
import type { VideoKbRepository } from '../storage/repository.ts'

const NOISE_GENERIC_WORDS = new Set([
  '干货', '教程', '实战', '方法', '总结', '技巧', '工具', '项目', '资源', '推荐',
  '视频', '笔记', '内容', '知识', '学习', '开发', '技术', '应用', '系统', '平台',
  'demo', 'test', 'tutorial', 'guide', 'tips',
])

function canonicalKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s\-_·•/\\.,，。：:()（）【】[\]]+/g, '')
    .trim()
}

function cleanTerm(name: string): string {
  return name.replace(/\s+/g, ' ').trim()
}

export class KnowledgeConsolidator {
  private readonly repo: VideoKbRepository
  private readonly getMdSync?: () => MarkdownSync
  private readonly getDshLlm?: () => DshLlmServiceLike | undefined
  private readonly getModelSelection?: () => DshModelSelection | null | undefined

  constructor(deps: {
    repo: VideoKbRepository
    getMdSync?: () => MarkdownSync
    getDshLlm?: () => DshLlmServiceLike | undefined
    getModelSelection?: () => DshModelSelection | null | undefined
  }) {
    this.repo = deps.repo
    this.getMdSync = deps.getMdSync
    this.getDshLlm = deps.getDshLlm
    this.getModelSelection = deps.getModelSelection
  }

  /**
   * 扫描全库实体与图谱边，结合规则层与可选 DSH AI 语义层产出可预览确认的巩固建议清单。
   */
  async scanPlan(options?: { useAi?: boolean }): Promise<ConsolidationPlan> {
    const entities = this.repo.listEntities({ limit: 500 })
    const byId = new Map(entities.map(e => [e.id, e]))
    const parentSet = new Set<string>()
    for (const e of entities) {
      if (e.parentEntityId) parentSet.add(e.parentEntityId)
    }

    const merges: ConsolidationMergeSuggestion[] = []
    const mergePairKeys = new Set<string>()
    const mergedSourceIds = new Set<string>()

    // 1. 规则层：规范化碰撞检测（去空格/连字符/大小写后相同）
    const byCanon = new Map<string, typeof entities>()
    for (const e of entities) {
      const ck = canonicalKey(e.name)
      if (!ck) continue
      const arr = byCanon.get(ck) ?? []
      arr.push(e)
      byCanon.set(ck, arr)
    }
    for (const group of byCanon.values()) {
      if (group.length < 2) continue
      // Prefer github_repo > higher videoCount > cleaner/shorter name
      const sorted = [...group].sort((a, b) => {
        if (a.kind === 'github_repo' && b.kind !== 'github_repo') return -1
        if (b.kind === 'github_repo' && a.kind !== 'github_repo') return 1
        if (b.videoCount !== a.videoCount) return b.videoCount - a.videoCount
        return a.name.length - b.name.length
      })
      const target = sorted[0]!
      for (let i = 1; i < sorted.length; i++) {
        const src = sorted[i]!
        const pk = `${src.id}->${target.id}`
        if (mergePairKeys.has(pk)) continue
        mergePairKeys.add(pk)
        mergedSourceIds.add(src.id)
        merges.push({
          id: `merge:${pk}`,
          sourceEntityId: src.id,
          sourceName: src.name,
          targetEntityId: target.id,
          targetName: target.name,
          reason: '名称规范化后完全一致（仅大小写/空格/标点差异）',
          confidence: 'high',
          sourceVideoCount: src.videoCount,
          targetVideoCount: target.videoCount,
        })
      }
    }

    // 2. 规则层：词根/前缀包含上下位关系检测（如 "昇腾 NPU 生态" -> "昇腾 NPU" -> "昇腾"）
    const hierarchies: ConsolidationHierarchySuggestion[] = []
    const hierKeys = new Set<string>()
    const topics = entities.filter(e => e.kind === 'topic' && !mergedSourceIds.has(e.id))
    for (const e of topics) {
      if (e.parentEntityId) continue
      const low = cleanTerm(e.name).toLowerCase()
      const canonLow = canonicalKey(e.name)
      let bestParent: (typeof topics)[number] | null = null
      let bestLen = 0
      for (const cand of topics) {
        if (cand.id === e.id) continue
        const cLow = cleanTerm(cand.name).toLowerCase()
        const cCanon = canonicalKey(cand.name)
        if (cCanon.length < 2 || cCanon.length >= canonLow.length) continue
        const isPrefix = low.startsWith(cLow) || canonLow.startsWith(cCanon)
        const isCjkContain = /[\u4e00-\u9fa5]/.test(cCanon) && (low.includes(cLow) || canonLow.includes(cCanon))
        const escaped = cLow.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const isWordContain = !isCjkContain && new RegExp(`(^|[\\s\\-_/])${escaped}([\\s\\-_/]|$)`).test(low)
        if ((isPrefix || isCjkContain || isWordContain) && cCanon.length > bestLen) {
          bestParent = cand
          bestLen = cCanon.length
        }
      }
      if (bestParent) {
        const hk = `${e.id}->${bestParent.id}`
        if (!hierKeys.has(hk)) {
          hierKeys.add(hk)
          hierarchies.push({
            id: `hier:${hk}`,
            childEntityId: e.id,
            childName: e.name,
            parentEntityId: bestParent.id,
            parentName: bestParent.name,
            reason: `「${e.name}」为「${bestParent.name}」的细分下位主题（词根包含）`,
            confidence: 'high',
          })
        }
      }
    }

    // 3. 规则层：孤立低质噪点词识别（默认让用户在前端决定是否勾选清理）
    const prunes: ConsolidationPruneSuggestion[] = []
    for (const e of topics) {
      if (parentSet.has(e.id)) continue
      const trimmed = cleanTerm(e.name)
      const isGeneric = NOISE_GENERIC_WORDS.has(trimmed.toLowerCase())
      const isTooLong = trimmed.length > 20 && e.videoCount <= 1
      const isOrphanZero = e.videoCount === 0
      if (isOrphanZero || isGeneric || isTooLong) {
        prunes.push({
          id: `prune:${e.id}`,
          entityId: e.id,
          name: e.name,
          videoCount: e.videoCount,
          reason: isOrphanZero
            ? '未关联任何笔记的孤立节点'
            : isGeneric
              ? '过于泛化的通用词，不适合作为独立知识图谱节点'
              : '名称过长且仅出现 1 次的碎片短语',
        })
      }
    }

    // 4. 可选 AI 语义巩固层（识别跨语种同义词如 Ascend->昇腾，以及语义上下位如 CANN->昇腾）
    let usedAi = false
    if (options?.useAi !== false && topics.length >= 3) {
      const aiResult = await this.runAiConsolidationScan(topics.slice(0, 120)).catch(() => null)
      if (aiResult) {
        usedAi = true
        const topicByName = new Map(topics.map(t => [cleanTerm(t.name).toLowerCase(), t]))
        for (const m of aiResult.merges) {
          const src = topicByName.get(cleanTerm(m.source).toLowerCase())
          const dst = topicByName.get(cleanTerm(m.target).toLowerCase())
          if (!src || !dst || src.id === dst.id) continue
          const pk = `${src.id}->${dst.id}`
          const revPk = `${dst.id}->${src.id}`
          if (mergePairKeys.has(pk) || mergePairKeys.has(revPk)) continue
          mergePairKeys.add(pk)
          merges.push({
            id: `merge:${pk}`,
            sourceEntityId: src.id,
            sourceName: src.name,
            targetEntityId: dst.id,
            targetName: dst.name,
            reason: m.reason || 'AI 语义识别为同义概念',
            confidence: 'medium',
            sourceVideoCount: src.videoCount,
            targetVideoCount: dst.videoCount,
          })
        }
        for (const h of aiResult.hierarchies) {
          const child = topicByName.get(cleanTerm(h.child).toLowerCase())
          const parentClean = cleanTerm(h.parent)
          if (!child || !parentClean || child.parentEntityId) continue
          if (cleanTerm(child.name).toLowerCase() === parentClean.toLowerCase()) continue
          const existingParent = topicByName.get(parentClean.toLowerCase()) ?? byId.get(`topic:${parentClean.toLowerCase()}`)
          const targetKey = existingParent ? existingParent.id : `new:${parentClean.toLowerCase()}`
          const hk = `${child.id}->${targetKey}`
          if (hierKeys.has(hk)) continue
          hierKeys.add(hk)
          hierarchies.push({
            id: `hier:${hk}`,
            childEntityId: child.id,
            childName: child.name,
            ...(existingParent ? { parentEntityId: existingParent.id } : {}),
            parentName: existingParent ? existingParent.name : parentClean,
            reason: h.reason || 'AI 按图书情报学叙词表推断的上下位关系（BT/NT）',
            confidence: 'medium',
          })
        }
      }
    }

    return {
      scannedAt: new Date().toISOString(),
      totalEntities: entities.length,
      merges,
      hierarchies,
      prunes,
      usedAi,
    }
  }

  /**
   * 按用户勾选的预览方案执行事务化实体合并、补建 SUBTOPIC_OF 边与噪点清理。
   */
  applyPlan(input: ConsolidationApplyInput): ConsolidationApplyResult {
    let mergedCount = 0
    let hierarchyAddedCount = 0
    let prunedCount = 0
    const affectedVideos = new Set<string>()
    const mergedRedirect = new Map<string, string>()

    const resolveRedirect = (id: string): string => {
      let cur = id
      const seen = new Set<string>()
      while (mergedRedirect.has(cur) && !seen.has(cur)) {
        seen.add(cur)
        cur = mergedRedirect.get(cur)!
      }
      return cur
    }

    for (const m of input.merges ?? []) {
      const srcId = resolveRedirect(m.sourceEntityId)
      const dstId = resolveRedirect(m.targetEntityId)
      if (srcId === dstId) continue
      const res = this.repo.mergeEntities(srcId, dstId)
      if (res.merged) {
        mergedCount++
        mergedRedirect.set(srcId, dstId)
        for (const vid of res.affectedVideoIds) affectedVideos.add(vid)
      }
    }

    for (const h of input.hierarchies ?? []) {
      const childId = resolveRedirect(h.childEntityId)
      const childEnt = this.repo.getEntityById(childId)
      if (!childEnt) continue
      let parentId = h.parentEntityId ? resolveRedirect(h.parentEntityId) : ''
      if (!parentId || !this.repo.getEntityById(parentId)) {
        const cleanParent = cleanTerm(h.parentName)
        if (!cleanParent || cleanParent.toLowerCase() === cleanTerm(childEnt.name).toLowerCase()) continue
        const parentEnt = this.repo.upsertEntity({
          kind: 'topic',
          name: cleanParent,
          description: '上位规范主题（知识森林父节点）',
        })
        parentId = parentEnt.id
      }
      if (childId === parentId) continue
      // Prevent creating a cycle
      const ancestorsOfParent = this.repo.getEntityAncestorIds(parentId)
      if (ancestorsOfParent.includes(childId)) continue
      this.repo.upsertEdge({
        sourceType: 'entity',
        sourceId: childId,
        relation: 'SUBTOPIC_OF',
        targetType: 'entity',
        targetId: parentId,
        note: h.reason || '知识巩固建立上下位关系',
      })
      hierarchyAddedCount++
    }

    for (const rawId of input.pruneEntityIds ?? []) {
      const eid = resolveRedirect(rawId)
      if (this.repo.deleteEntity(eid)) {
        prunedCount++
      }
    }

    const mdSync = this.getMdSync?.()
    if (mdSync) {
      for (const vid of affectedVideos) {
        try { mdSync.syncForVideo(vid) } catch { /* ignore */ }
      }
    }

    return {
      mergedCount,
      hierarchyAddedCount,
      prunedCount,
      affectedVideoIds: [...affectedVideos],
    }
  }

  private async runAiConsolidationScan(
    topics: Array<{ id: string; name: string; videoCount: number; categoryName: string | null }>,
  ): Promise<{
    merges: Array<{ source: string; target: string; reason: string }>
    hierarchies: Array<{ child: string; parent: string; reason: string }>
  } | null> {
    const llm = this.getDshLlm?.()
    if (!llm || typeof llm.prepareCall !== 'function') return null

    let selector = this.getModelSelection?.() ?? null
    if (!selector?.provider || !selector?.model) {
      if (typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
        const providers = llm.listProviders()
        for (const p of providers) {
          const models = await llm.listModels(p.id)
          if (models[0]?.id) {
            selector = { provider: p.id, model: models[0].id }
            break
          }
        }
      }
    }
    if (!selector?.provider || !selector?.model) return null

    const system = [
      '你是图书情报学（ISO 25964 叙词表）与知识图谱专家。',
      '请分析提供的知识点列表，识别：',
      '1. merges：确凿的同义词/中英文别名（如 "Ascend" -> "昇腾"、"LLM" -> "大语言模型"），不要把上下位关系误判为同义词；',
      '2. hierarchies：清晰的上下位等级关系（child 下位词 NT -> parent 上位词 BT，如 "CANN" -> "昇腾"、"GGUF" -> "大语言模型"）。',
      '只返回严格 JSON：{"merges":[{"source":"旧词","target":"规范词","reason":"简短原因"}],"hierarchies":[{"child":"子知识点","parent":"上位父概念","reason":"简短原因"}]}',
    ].join('\n')

    const user = `当前知识库主题词列表（共 ${topics.length} 个）：\n` +
      topics.map(t => `- ${t.name}（领域：${t.categoryName || '未分类'}，关联 ${t.videoCount} 篇）`).join('\n')

    const call = await llm.prepareCall(selector)
    let text = ''
    for await (const chunk of call.stream({
      ...call.config,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    })) {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (chunk.type === 'finish' && chunk.reason?.kind === 'error') return null
    }
    const stripped = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
    const start = stripped.indexOf('{')
    const end = stripped.lastIndexOf('}')
    if (start === -1 || end <= start) return null
    const parsed = JSON.parse(stripped.slice(start, end + 1)) as {
      merges?: Array<{ source?: string; target?: string; reason?: string }>
      hierarchies?: Array<{ child?: string; parent?: string; reason?: string }>
    }
    return {
      merges: (parsed.merges ?? [])
        .filter(m => typeof m.source === 'string' && typeof m.target === 'string')
        .map(m => ({ source: m.source!, target: m.target!, reason: String(m.reason ?? '') })),
      hierarchies: (parsed.hierarchies ?? [])
        .filter(h => typeof h.child === 'string' && typeof h.parent === 'string')
        .map(h => ({ child: h.child!, parent: h.parent!, reason: String(h.reason ?? '') })),
    }
  }
}
