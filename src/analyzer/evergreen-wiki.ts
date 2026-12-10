import type { DshLlmServiceLike, DshModelSelection } from './llm-provider.ts'
import { fail } from '../shared/errors.ts'
import type { EvergreenWikiPerspective, EvergreenWikiRecord, VideoRecord } from '../shared/types.ts'
import type { MarkdownSync } from '../storage/markdown-sync.ts'
import type { VideoKbRepository } from '../storage/repository.ts'

interface WikiSynthesisPayload {
  title: string
  summary: string
  consensusPoints: string[]
  perspectives: EvergreenWikiPerspective[]
  commandsAndTools: string[]
}

export class EvergreenWikiBuilder {
  private readonly repo: VideoKbRepository
  private readonly getMdSync: () => MarkdownSync
  private readonly getDshLlm?: () => DshLlmServiceLike | undefined
  private readonly getModelSelection?: () => DshModelSelection | null | undefined

  constructor(deps: {
    repo: VideoKbRepository
    getMdSync: () => MarkdownSync
    getDshLlm?: () => DshLlmServiceLike | undefined
    getModelSelection?: () => DshModelSelection | null | undefined
  }) {
    this.repo = deps.repo
    this.getMdSync = deps.getMdSync
    this.getDshLlm = deps.getDshLlm
    this.getModelSelection = deps.getModelSelection
  }

  /**
   * 按需生成或增量融合指定核心知识点（含其所有下位子知识点 NT）的常青主题 Wiki，
   * 落库并同步写入 Obsidian `02_Evergreen_Wiki/<主题名>.md`。
   */
  async generateOrUpdate(entityId: string, options?: { force?: boolean }): Promise<EvergreenWikiRecord> {
    const entity = this.repo.getEntityById(entityId)
    if (!entity) fail('NOT_FOUND', `知识点不存在：${entityId}`)

    const treeItems = this.repo.getVideosForEntityTree(entityId)
    const existing = this.repo.getEvergreenWiki(entityId)
    if (existing && !existing.isDirty && !options?.force && treeItems.length === existing.sourceCount) {
      return existing
    }

    const descendantIds = this.repo.getEntityDescendantIds(entityId)
    const subtopicNames = descendantIds
      .filter(id => id !== entityId)
      .map(id => this.repo.getEntityById(id)?.name)
      .filter((n): n is string => Boolean(n))

    const videos = treeItems.map(x => x.video)
    const sourceVideoIds = videos.map(v => v.id)
    const existingIds = new Set(existing?.sourceVideoIds ?? [])
    const newVideos = existing && !options?.force
      ? videos.filter(v => !existingIds.has(v.id))
      : videos

    const fallback = this.buildHeuristicSynthesis(entity.name, subtopicNames, videos)
    const aiData = await this.tryLlmSynthesis({
      entityName: entity.name,
      subtopicNames,
      existingWiki: existing && !options?.force ? existing : null,
      videos: newVideos.length > 0 ? newVideos : videos,
      allVideos: videos,
    }).catch(() => null)

    const synth = aiData ?? fallback
    const markdownBody = this.renderMarkdownBody(entity.name, subtopicNames, synth, videos)

    const saved = this.repo.upsertEvergreenWiki({
      entityId,
      title: synth.title,
      summary: synth.summary,
      consensusPoints: synth.consensusPoints,
      perspectives: synth.perspectives,
      commandsAndTools: synth.commandsAndTools,
      markdownBody,
      sourceVideoIds,
      isDirty: false,
    })

    this.getMdSync().syncEvergreenWiki(entityId)
    return saved
  }

  private buildHeuristicSynthesis(
    entityName: string,
    subtopicNames: string[],
    videos: VideoRecord[],
  ): WikiSynthesisPayload {
    const title = `${entityName} · 常青知识全景`
    const summaryParts = videos.slice(0, 3).map(v => v.summary).filter(Boolean)
    const summary = summaryParts.length > 0
      ? `本常青主题汇总了「${entityName}」${subtopicNames.length ? `（含下位主题：${subtopicNames.slice(0, 6).join('、')}）` : ''}相关的 ${videos.length} 篇知识笔记。${summaryParts.join(' ')}`.slice(0, 360)
      : `围绕「${entityName}」整理聚合的常青知识卡片，共收录 ${videos.length} 篇相关笔记。`

    const consensusPoints: string[] = []
    const seenPts = new Set<string>()
    for (const v of videos) {
      for (const kp of v.keyPoints ?? []) {
        const clean = kp.trim()
        if (clean && !seenPts.has(clean)) {
          seenPts.add(clean)
          consensusPoints.push(clean)
          if (consensusPoints.length >= 8) break
        }
      }
      if (consensusPoints.length >= 8) break
    }

    const perspectives: EvergreenWikiPerspective[] = videos.slice(0, 6).map(v => ({
      angle: `${v.accountName || '博主'} · ${v.title.slice(0, 26)}`,
      detail: v.summary || v.keyPoints[0] || '（暂无摘要）',
      videoIds: [v.id],
    }))

    const commandsAndTools: string[] = []
    const seenTools = new Set<string>()
    for (const v of videos) {
      for (const enr of v.enrichments ?? []) {
        const line = `${enr.name}${enr.stars ? ` (★${enr.stars})` : ''}${enr.url ? ` - ${enr.url}` : ''}`
        if (!seenTools.has(line)) {
          seenTools.add(line)
          commandsAndTools.push(line)
        }
      }
    }

    return {
      title,
      summary,
      consensusPoints: consensusPoints.length > 0 ? consensusPoints : ['待收录更多笔记后自动提炼核心共识'],
      perspectives,
      commandsAndTools: commandsAndTools.slice(0, 12),
    }
  }

  private renderMarkdownBody(
    entityName: string,
    subtopicNames: string[],
    synth: WikiSynthesisPayload,
    videos: VideoRecord[],
  ): string {
    const lines: string[] = [
      `# ${synth.title}`,
      '',
      `> **核心主题**：${entityName}${subtopicNames.length ? ` · **覆盖子知识点（NT）**：${subtopicNames.join(' / ')}` : ''} · **聚合来源**：${videos.length} 篇笔记`,
      '',
      '## 一、主题综述',
      '',
      synth.summary,
      '',
      '## 二、核心共识与方法论',
      '',
      ...synth.consensusPoints.map((p, i) => `${i + 1}. ${p}`),
      '',
    ]

    if (synth.perspectives.length > 0) {
      lines.push('## 三、多视角与方案对比', '')
      for (const p of synth.perspectives) {
        lines.push(`### ${p.angle}`, '', p.detail, '')
      }
    }

    if (synth.commandsAndTools.length > 0) {
      lines.push('## 四、关联工具、命令与开源项目', '')
      for (const t of synth.commandsAndTools) {
        lines.push(`- ${t}`)
      }
      lines.push('')
    }

    lines.push(`## 五、来源笔记索引（${videos.length}）`, '')
    for (const v of videos) {
      lines.push(`- 《${v.title}》（${v.accountName || v.accountId} · ${v.publishedAt || v.createdAt.slice(0, 10)}）`)
    }
    return lines.join('\n')
  }

  private async tryLlmSynthesis(input: {
    entityName: string
    subtopicNames: string[]
    existingWiki: EvergreenWikiRecord | null
    videos: VideoRecord[]
    allVideos: VideoRecord[]
  }): Promise<WikiSynthesisPayload | null> {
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
      '你是一名精通图书情报学与知识管理的资深技术编辑。',
      '请把同一主题（含下位子知识点）下的多篇视频/图文笔记，融合提炼成一份高质量「常青主题知识页（Evergreen Wiki）」。',
      '要求：全部使用简体中文、去除重复废话、提炼跨视频共识、对比不同博主的实战视角与路线差异、汇总工具与 GitHub 开源项目。',
      '只返回严格 JSON：',
      '{"title":"主题常青标题","summary":"180-300字全局综述","consensusPoints":["核心共识1","核心共识2"],"perspectives":[{"angle":"视角/路线名称","detail":"该路线的核心观点与实践要点","videoIds":["vid1"]}],"commandsAndTools":["项目名或实操命令与链接"]}',
    ].join('\n')

    const notesText = input.videos.slice(0, 12).map((v, i) => [
      `[笔记${i + 1} | id=${v.id}] 《${v.title}》（博主：${v.accountName || v.accountId}）`,
      `摘要：${v.summary}`,
      v.keyPoints.length ? `要点：${v.keyPoints.join('；')}` : '',
      v.enrichments?.length
        ? `开源/延伸：${v.enrichments.slice(0, 4).map(e => `${e.name} ${e.url}`).join('；')}`
        : '',
    ].filter(Boolean).join('\n')).join('\n\n')

    const user = [
      `核心主题：${input.entityName}`,
      input.subtopicNames.length ? `包含下位子知识点（NT）：${input.subtopicNames.join('、')}` : '',
      input.existingWiki
        ? `已有旧版常青综述（请在保留高价值结论的基础上，将下方新增笔记增量融合更新）：\n${input.existingWiki.summary}\n已有共识：${input.existingWiki.consensusPoints.join('；')}`
        : '',
      `待融合笔记（共 ${input.videos.length} 篇，全主题共 ${input.allVideos.length} 篇）：\n${notesText}`,
    ].filter(Boolean).join('\n\n')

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
    const parsed = JSON.parse(stripped.slice(start, end + 1)) as Partial<WikiSynthesisPayload>
    if (!parsed.summary) return null
    return {
      title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : `${input.entityName} · 常青知识全景`,
      summary: parsed.summary.trim(),
      consensusPoints: Array.isArray(parsed.consensusPoints) ? parsed.consensusPoints.map(String).filter(Boolean) : [],
      perspectives: Array.isArray(parsed.perspectives)
        ? parsed.perspectives
            .filter(p => p && typeof p.angle === 'string')
            .map(p => ({
              angle: String(p.angle),
              detail: String(p.detail ?? ''),
              videoIds: Array.isArray(p.videoIds) ? p.videoIds.map(String) : [],
            }))
        : [],
      commandsAndTools: Array.isArray(parsed.commandsAndTools) ? parsed.commandsAndTools.map(String).filter(Boolean) : [],
    }
  }
}
