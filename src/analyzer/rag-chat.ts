import type { DshLlmServiceLike, DshModelSelection } from './llm-provider.ts'
import { fail } from '../shared/errors.ts'
import type {
  EmbeddingProvider,
  RagChatCitation,
  RagChatRequest,
  RagChatResult,
  VideoRecord,
} from '../shared/types.ts'
import type { VideoKbRepository } from '../storage/repository.ts'

export class KnowledgeRagChat {
  private readonly repo: VideoKbRepository
  private readonly getEmbedding: () => EmbeddingProvider
  private readonly getDshLlm?: () => DshLlmServiceLike | undefined
  private readonly getModelSelection?: () => DshModelSelection | null | undefined

  constructor(deps: {
    repo: VideoKbRepository
    getEmbedding: () => EmbeddingProvider
    getDshLlm?: () => DshLlmServiceLike | undefined
    getModelSelection?: () => DshModelSelection | null | undefined
  }) {
    this.repo = deps.repo
    this.getEmbedding = deps.getEmbedding
    this.getDshLlm = deps.getDshLlm
    this.getModelSelection = deps.getModelSelection
  }

  async ask(req: RagChatRequest): Promise<RagChatResult> {
    const question = req.question?.trim()
    if (!question) fail('INVALID_INPUT', '请输入要提问的问题')

    let selectedVideos: VideoRecord[] = []
    if (req.videoIds && req.videoIds.length > 0) {
      selectedVideos = req.videoIds
        .map(id => this.repo.getVideoById(id))
        .filter((v): v is VideoRecord => v !== null)
    } else {
      const hits = await this.repo.hybridSearch(
        {
          query: question,
          mode: 'hybrid',
          accountId: req.accountId,
          categoryId: req.categoryId,
          tag: req.tag,
          entityId: req.entityId,
          topicId: req.topicId,
          limit: 8,
        },
        this.getEmbedding(),
      )
      selectedVideos = hits.map(h => h.video)
      if (selectedVideos.length === 0) {
        selectedVideos = this.repo.listVideos({
          accountId: req.accountId,
          categoryId: req.categoryId,
          tag: req.tag,
          entityId: req.entityId,
          topicId: req.topicId,
          limit: 6,
        })
      }
    }

    if (selectedVideos.length === 0) {
      return {
        answer: '当前所选知识范围内还没有收录视频笔记，请先收藏视频或放宽筛选范围后再提问。',
        citations: [],
        usedVideoCount: 0,
        modelUsed: 'none',
      }
    }

    const topVideos = selectedVideos.slice(0, 6)
    const citations: RagChatCitation[] = topVideos.map((v, idx) => ({
      index: idx + 1,
      videoId: v.id,
      title: v.title,
      accountName: v.accountName || v.accountId,
      snippet: (v.summary || v.keyPoints[0] || v.transcript || v.title).slice(0, 140),
    }))

    const contextBlocks = topVideos.map((v, idx) => {
      const chaptersText = (v.chapters ?? [])
        .slice(0, 4)
        .map(ch => `  - ${ch.title}: ${ch.summary}`)
        .join('\n')
      return [
        `[来源${idx + 1}] 《${v.title}》（博主：${v.accountName || v.accountId}，领域：${v.categoryName || v.categoryId}）`,
        v.summary ? `摘要：${v.summary}` : '',
        v.keyPoints.length ? `核心要点：${v.keyPoints.join('；')}` : '',
        chaptersText ? `章节拆解：\n${chaptersText}` : '',
        v.userNotes ? `用户个人批注：${v.userNotes}` : '',
        v.transcript ? `口播内容：${v.transcript.slice(0, 600)}` : '',
      ].filter(Boolean).join('\n')
    }).join('\n\n')

    // LightRAG dual-level retrieval: match relevant Evergreen Wiki summaries as macro context
    const allWikis = this.repo.listEvergreenWikis()
    const qLow = question.toLowerCase()
    const qCompact = qLow.replace(/\s+/g, '')
    const matchedWikis = allWikis
      .filter(w => {
        const wLow = w.entityName.toLowerCase()
        const wCompact = wLow.replace(/\s+/g, '')
        return (req.entityId && w.entityId === req.entityId)
          || qLow.includes(wLow)
          || (wCompact.length >= 2 && qCompact.includes(wCompact))
          || wLow.includes(qLow)
          || w.consensusPoints.some(p => p.toLowerCase().includes(qLow))
      })
      .slice(0, 2)

    const wikiContextText = matchedWikis.length > 0
      ? matchedWikis.map((w, idx) => [
          `[常青主题综述${idx + 1}] 《${w.title}》（聚合 ${w.sourceCount} 篇笔记）`,
          `综述：${w.summary}`,
          w.consensusPoints.length ? `核心共识：${w.consensusPoints.slice(0, 5).join('；')}` : '',
        ].filter(Boolean).join('\n')).join('\n\n')
      : ''

    const combinedContext = wikiContextText
      ? `${wikiContextText}\n\n---\n\n${contextBlocks}`
      : contextBlocks

    const llm = this.getDshLlm?.()
    if (llm && typeof llm.prepareCall === 'function') {
      const system = [
        '你是用户的个人多媒体知识库 AI 助教（NotebookLM + LightRAG 双层检索风格）。',
        '请综合 [常青主题综述]（宏观结论）与 [来源1]..[来源N]（具体笔记细节）回答用户问题，并在关键论点后用 [来源1]、[来源2] 标注出处。',
        '要求回答结构清晰、重点突出、使用 Markdown 列表或分段；如果资料中未提及某细节，请坦诚说明。',
      ].join('\n')

      const messages: Array<{ role: 'user' | 'assistant'; content: Array<{ type: 'text'; text: string }> }> = []
      for (const turn of (req.history ?? []).slice(-6)) {
        messages.push({ role: turn.role, content: [{ type: 'text', text: turn.content }] })
      }
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: `参考知识库来源：\n\n${combinedContext}\n\n---\n用户问题：${question}` }],
      })

      try {
        const sel = this.getModelSelection?.()
        const call = await llm.prepareCall(sel?.provider && sel?.model ? { provider: sel.provider, model: sel.model } : {})
        let answer = ''
        for await (const chunk of call.stream({ ...call.config, system, messages })) {
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string') answer += chunk.text
          if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
            break
          }
        }
        if (answer.trim()) {
          return {
            answer: answer.trim(),
            citations,
            usedVideoCount: topVideos.length,
            modelUsed: sel?.model ? `${sel.provider}/${sel.model}` : 'dsh-default',
          }
        }
      } catch {
        /* fallback to retrieval synthesis below */
      }
    }

    // Deterministic retrieval-grounded fallback when DSH LLM is unavailable
    const lines = [
      `基于知识库中检索到的 **${topVideos.length} 篇**相关视频笔记${matchedWikis.length ? `与 **${matchedWikis.length} 篇**常青主题综述` : ''}，为你整理关于「${question}」的核心解答：`,
      '',
      ...(matchedWikis.length > 0
        ? [
            ...matchedWikis.map(w => `> **📖 ${w.title}**：${w.summary}`),
            '',
          ]
        : []),
      ...topVideos.map((v, idx) => {
        const pts = v.keyPoints.slice(0, 3).join('；')
        return `- **${v.title}** [来源${idx + 1}]：${v.summary || pts || v.transcript.slice(0, 140)}`
      }),
    ]
    return {
      answer: lines.join('\n'),
      citations,
      usedVideoCount: topVideos.length,
      modelUsed: 'retrieval-fallback',
    }
  }
}
