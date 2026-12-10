import crypto from 'node:crypto'
import type {
  SynthesisFormat,
  TopicBreadthRadar,
  TopicDocumentKind,
  TopicDocumentRecord,
  VideoRecord,
} from '../shared/types.ts'
import type { VideoKbRepository } from '../storage/repository.ts'
import type { MarkdownSync } from '../storage/markdown-sync.ts'
import type { KnowledgeSynthesizer } from '../exporter/knowledge-synthesizer.ts'
import { searchDuckDuckGoWeb } from './web-enricher.ts'

export type TextCompleter = (systemPrompt: string, userPrompt: string) => Promise<string | null>

const DOC_KIND_META: Record<TopicDocumentKind, { label: string; emoji: string; sections: string[] }> = {
  analysis: {
    label: '数据与行业分析报告',
    emoji: '📊',
    sections: ['一、行业/业务背景与核心结论', '二、现状盘点与关键数据指标', '三、竞品与生态格局对比', '四、核心机会点与风险评估', '五、行动建议与落地路线图'],
  },
  prd: {
    label: '产品需求文档 (PRD)',
    emoji: '📦',
    sections: ['一、产品背景与商业目标', '二、目标用户与核心场景', '三、核心功能架构与业务流程', '四、详细功能规格与交互要点', '五、非功能需求、指标验收与迭代排期'],
  },
  design: {
    label: '系统架构与详细设计',
    emoji: '🏗️',
    sections: ['一、设计目标与约束边界', '二、总体架构与模块划分', '三、核心数据模型与存储设计', '四、关键链路与接口契约', '五、稳定性、安全与演进方案'],
  },
  brief: {
    label: '专题汇报讲义',
    emoji: '📑',
    sections: ['一、一页纸核心结论', '二、专题知识脉络与关键发现', '三、典型案例与可复用实践', '四、下一步推进计划'],
  },
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const stripped = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }
}

export class DirectionResearcher {
  private readonly repo: VideoKbRepository
  private readonly mdSync: MarkdownSync
  private readonly synthesizer: KnowledgeSynthesizer
  private readonly completeText: TextCompleter

  constructor(deps: {
    repo: VideoKbRepository
    mdSync: MarkdownSync
    synthesizer: KnowledgeSynthesizer
    completeText: TextCompleter
  }) {
    this.repo = deps.repo
    this.mdSync = deps.mdSync
    this.synthesizer = deps.synthesizer
    this.completeText = deps.completeText
  }

  /**
   * 广度拓展：扫描专题已有笔记与（可选）互联网生态，输出全景版图与待补齐知识盲区雷达。
   */
  async expandBreadth(topicId: string, includeWeb = true): Promise<TopicBreadthRadar> {
    const topic = this.repo.getTopicById(topicId)
    if (!topic) throw new Error(`专题不存在：${topicId}`)
    const videos = this.repo.getTopicVideos(topicId)

    const webRefs: Array<{ title: string; url: string; snippet: string }> = []
    if (includeWeb) {
      try {
        const hits = await searchDuckDuckGoWeb(`${topic.name} ${topic.goal || ''} 架构 竞品 最佳实践`.trim(), 5)
        for (const h of hits) {
          webRefs.push({ title: h.title, url: h.url, snippet: h.snippet })
        }
      } catch {
        // Offline / network blocked gracefully ignored
      }
    }

    const noteContext = videos.slice(0, 15).map((v, i) => (
      `${i + 1}. 《${v.title}》(${v.categoryName ?? '综合'})：${v.summary.slice(0, 140)}；要点：${(v.keyPoints ?? []).slice(0, 3).join('；')}`
    )).join('\n')

    const fallback: TopicBreadthRadar = {
      updatedAt: new Date().toISOString(),
      summary: `专题「${topic.name}」当前收录 ${videos.length} 篇资料，建议围绕核心业务链路、竞品方案与工程落地三个维度持续补齐。`,
      landscape: [
        { area: '基础概念与核心方案', status: videos.length >= 2 ? 'covered' : 'partial', note: `已收录 ${videos.length} 篇相关资料` },
        { area: '行业竞品与生态对比', status: webRefs.length > 0 ? 'partial' : 'gap', note: '建议补充主流竞品与开源生态横评' },
        { area: '工程落地与避坑实践', status: videos.some(v => (v.actionableSteps ?? []).length > 0) ? 'partial' : 'gap', note: '建议沉淀可复用的标准操作步骤与性能指标' },
        { area: '商业化与指标验收', status: 'gap', note: '缺少 ROI、评估指标与上线验收标准' },
      ],
      gaps: [
        { title: `${topic.name} 主流方案与竞品横向对比`, rationale: '补齐选型视角，明确差异化优势', priority: 'high', suggestedQuery: `${topic.name} 竞品对比 选型` },
        { title: `${topic.name} 生产级落地架构与常见踩坑`, rationale: '从概念走向可交付的工程实践', priority: 'high', suggestedQuery: `${topic.name} 生产环境 架构 避坑` },
        { title: `${topic.name} 效果评估指标与成本测算`, rationale: '支撑业务决策与 PRD 验收标准', priority: 'medium', suggestedQuery: `${topic.name} 评估指标 成本` },
      ],
      webRefs,
    }

    const system = [
      '你是资深的行业研究与技术架构顾问。请基于用户专题下的已有知识库笔记和（可选）互联网检索结果，进行“广度扫描”，输出该方向的知识全景版图与待补齐的知识盲区。',
      '严格输出 JSON（不要 markdown 代码块）：',
      '{"summary":"2-3句总结当前覆盖度与延伸方向","landscape":[{"area":"子领域名称","status":"covered|partial|gap","note":"一句话说明"}],"gaps":[{"title":"待深度研究的课题标题","rationale":"为什么需要补齐","priority":"high|medium|low","suggestedQuery":"建议检索词"}]}',
    ].join('\n')
    const user = [
      `专题名称：${topic.name}（类型：${topic.kind}）`,
      topic.goal ? `专题目标：${topic.goal}` : '',
      topic.description ? `专题简介：${topic.description}` : '',
      `已有笔记（${videos.length} 篇）：\n${noteContext || '暂无笔记'}`,
      webRefs.length > 0 ? `互联网参考：\n${webRefs.map(r => `- ${r.title}: ${r.snippet}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n')

    let radar = fallback
    const raw = await this.completeText(system, user).catch(() => null)
    if (raw) {
      const parsed = extractJsonObject(raw)
      if (parsed) {
        const landscape: TopicBreadthRadar['landscape'] = Array.isArray(parsed.landscape)
          ? (parsed.landscape as Array<Record<string, unknown>>).slice(0, 8).map(item => ({
              area: String(item.area ?? '').trim() || '子领域',
              status: (item.status === 'covered' || item.status === 'partial' || item.status === 'gap')
                ? (item.status as 'covered' | 'partial' | 'gap')
                : 'partial',
              note: String(item.note ?? '').trim(),
            }))
          : fallback.landscape
        const gaps: TopicBreadthRadar['gaps'] = Array.isArray(parsed.gaps)
          ? (parsed.gaps as Array<Record<string, unknown>>).slice(0, 6).map(g => ({
              title: String(g.title ?? '').trim() || `${topic.name} 延伸研究`,
              rationale: String(g.rationale ?? '').trim(),
              priority: (g.priority === 'high' || g.priority === 'medium' || g.priority === 'low')
                ? (g.priority as 'high' | 'medium' | 'low')
                : 'medium',
              suggestedQuery: String(g.suggestedQuery ?? g.title ?? '').trim(),
            }))
          : fallback.gaps
        radar = {
          updatedAt: new Date().toISOString(),
          summary: String(parsed.summary ?? '').trim() || fallback.summary,
          landscape: landscape.length > 0 ? landscape : fallback.landscape,
          gaps: gaps.length > 0 ? gaps : fallback.gaps,
          webRefs,
        }
      }
    }

    this.repo.updateTopic(topicId, { breadthRadar: radar })
    return radar
  }

  /**
   * 深度研究成文：围绕指定课题结合本地笔记 + 联网检索生成一篇高质量结构化研究文章，入正式库并挂入专题。
   */
  async expandDepth(topicId: string, focusTopicRaw: string, includeWeb = true): Promise<VideoRecord> {
    const topic = this.repo.getTopicById(topicId)
    if (!topic) throw new Error(`专题不存在：${topicId}`)
    const focusTopic = focusTopicRaw.trim() || `${topic.name} 深度研究`
    const videos = this.repo.getTopicVideos(topicId)

    const webRefs: Array<{ title: string; url: string; snippet: string }> = []
    if (includeWeb) {
      try {
        const hits = await searchDuckDuckGoWeb(`${topic.name} ${focusTopic}`, 5)
        for (const h of hits) webRefs.push({ title: h.title, url: h.url, snippet: h.snippet })
      } catch {
        // Ignore network errors
      }
    }

    const localRefs = videos.slice(0, 8).map((v, i) => (
      `${i + 1}. 《${v.title}》：${v.summary.slice(0, 160)}`
    )).join('\n')

    const system = [
      '你是深度研究 Agent。请围绕指定研究课题，结合本地已有知识与互联网参考，撰写一篇可直接入库的高质量简体中文深度研究文章。',
      '严格输出 JSON（不要 markdown 代码块）：',
      '{"title":"精炼专业文章标题","summary":"120-200字核心摘要","keyPoints":["要点1","要点2","要点3","要点4"],"actionableSteps":["落地步骤1","落地步骤2"],"pitfalls":["常见坑1"],"markdown":"完整的结构化 Markdown 正文（含二级标题、对比分析、具体方案与结论）"}',
    ].join('\n')
    const user = [
      `所属专题：${topic.name}（目标：${topic.goal || '无'}）`,
      `深度研究课题：${focusTopic}`,
      `本地已有参考笔记：\n${localRefs || '无'}`,
      webRefs.length > 0 ? `互联网实时参考：\n${webRefs.map(r => `- ${r.title} (${r.url}): ${r.snippet}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n')

    let title = focusTopic
    let summary = `围绕专题「${topic.name}」的深度研究：${focusTopic}。综合已有 ${videos.length} 篇本地资料与最新生态参考整理而成。`
    let keyPoints = [
      `明确「${focusTopic}」在「${topic.name}」专题中的核心定位与价值边界`,
      `整合本地 ${videos.length} 篇关联笔记的关键结论`,
      '沉淀可执行落地方案与风险避坑要点',
    ]
    let actionableSteps = [`结合「${topic.name}」现有资料完成原型验证`, '将核心指标与架构结论同步写入专题文档']
    let pitfalls = ['避免脱离业务场景盲目照搬方案，需先做小范围指标验证']
    let markdown = [
      `# ${focusTopic}`,
      '',
      `> 所属专题：${topic.name}`,
      '',
      '## 一、核心背景与问题定义',
      summary,
      '',
      '## 二、关键分析与方案拆解',
      ...keyPoints.map(k => `- ${k}`),
      '',
      ...(webRefs.length > 0 ? ['## 三、外部生态参考', ...webRefs.map(w => `- [${w.title}](${w.url})：${w.snippet}`), ''] : []),
      '## 四、落地建议与避坑指南',
      ...actionableSteps.map((s, i) => `${i + 1}. ${s}`),
    ].join('\n')

    const raw = await this.completeText(system, user).catch(() => null)
    if (raw) {
      const parsed = extractJsonObject(raw)
      if (parsed) {
        if (typeof parsed.title === 'string' && parsed.title.trim()) title = parsed.title.trim()
        if (typeof parsed.summary === 'string' && parsed.summary.trim()) summary = parsed.summary.trim()
        if (Array.isArray(parsed.keyPoints) && parsed.keyPoints.length > 0) keyPoints = parsed.keyPoints.map(String).filter(Boolean).slice(0, 8)
        if (Array.isArray(parsed.actionableSteps) && parsed.actionableSteps.length > 0) actionableSteps = parsed.actionableSteps.map(String).filter(Boolean).slice(0, 6)
        if (Array.isArray(parsed.pitfalls) && parsed.pitfalls.length > 0) pitfalls = parsed.pitfalls.map(String).filter(Boolean).slice(0, 5)
        if (typeof parsed.markdown === 'string' && parsed.markdown.trim()) markdown = parsed.markdown.trim()
      }
    }

    const account = this.repo.upsertAccount({
      platform: 'note',
      externalId: 'ai-direction-researcher',
      name: '专题深度研究 Agent',
    })
    const video = this.repo.upsertVideo({
      platform: 'note',
      externalVideoId: `research-${topic.id}-${crypto.randomBytes(4).toString('hex')}`,
      accountId: account.id,
      categoryId: 'other',
      title,
      description: `专题「${topic.name}」深度研究成文`,
      sourceUrl: '',
      publishedAt: new Date().toISOString(),
      durationSec: 0,
      captureMode: 'direct-url',
      analysisMode: 'auto',
      transcript: markdown,
      summary,
      keyPoints,
      actionableSteps,
      pitfalls,
      status: 'analyzed',
      libraryStatus: 'verified',
      qualityScore: 4.3,
      valueTier: 'L3',
      curationNote: `专题「${topic.name}」深度研究自动沉淀`,
    })
    this.repo.addVideoToTopic(topicId, video.id, `深度研究：${focusTopic}`)

    const researched = Array.from(new Set([...(topic.researchedTopics ?? []), focusTopic]))
    this.repo.updateTopic(topicId, {
      researchedTopics: researched,
      lastExpandedAt: new Date().toISOString(),
    })
    this.mdSync.syncForVideo(video.id)
    this.mdSync.syncTopicFolder(topicId)
    return this.repo.getVideoById(video.id) ?? video
  }

  /**
   * 后台定时自动延伸：仅处理开启 autoExpand 的非学习类专题，严格遵守 >= 24h 冷却 + 课题去重 + 单次上限 1 篇。
   */
  async runAutoExpandTick(): Promise<{ checked: number; expandedTopicId: string | null; createdVideoId: string | null }> {
    const topics = this.repo.listTopics({ kind: 'topic' }).filter(t => t.autoExpand)
    const cooldownMs = 24 * 3_600_000
    const now = Date.now()
    for (const t of topics) {
      if (t.lastExpandedAt && (now - new Date(t.lastExpandedAt).getTime()) < cooldownMs) {
        continue
      }
      const radar = t.breadthRadar ?? await this.expandBreadth(t.id, true)
      const doneSet = new Set((t.researchedTopics ?? []).map(s => s.toLowerCase()))
      const nextGap = radar.gaps.find(g => !doneSet.has(g.title.toLowerCase()))
      if (!nextGap) continue
      const created = await this.expandDepth(t.id, nextGap.title, true)
      return { checked: topics.length, expandedTopicId: t.id, createdVideoId: created.id }
    }
    return { checked: topics.length, expandedTopicId: null, createdVideoId: null }
  }

  /**
   * 基于专题下全部笔记与广度雷达生成 4 套专业工程文档并持久化 + 同步 Obsidian。
   */
  async generateTopicDocument(
    topicId: string,
    docKind: TopicDocumentKind,
    customPrompt?: string,
  ): Promise<TopicDocumentRecord> {
    const topic = this.repo.getTopicById(topicId)
    if (!topic) throw new Error(`专题不存在：${topicId}`)
    const meta = DOC_KIND_META[docKind] ?? DOC_KIND_META.analysis
    const videos = this.repo.getTopicVideos(topicId)

    const contextBlock = videos.slice(0, 18).map((v, i) => [
      `### [素材${i + 1}] ${v.title}`,
      `- 摘要：${v.summary}`,
      v.keyPoints.length > 0 ? `- 核心要点：${v.keyPoints.slice(0, 5).join('；')}` : '',
      (v.actionableSteps ?? []).length > 0 ? `- 执行步骤：${(v.actionableSteps ?? []).slice(0, 4).join('；')}` : '',
      (v.pitfalls ?? []).length > 0 ? `- 避坑要点：${(v.pitfalls ?? []).slice(0, 3).join('；')}` : '',
    ].filter(Boolean).join('\n')).join('\n\n')

    const radarBlock = topic.breadthRadar
      ? `【专题广度雷达综述】：${topic.breadthRadar.summary}\n【已识别盲区】：${topic.breadthRadar.gaps.map(g => g.title).join('；')}`
      : ''

    const docTitle = `${topic.name} · ${meta.label}`
    const fallbackMd = [
      `# ${docTitle}`,
      '',
      `> 生成时间：${new Date().toISOString().slice(0, 10)} · 关联知识笔记：${videos.length} 篇`,
      ...(topic.goal ? [`> 专题目标：${topic.goal}`] : []),
      ...(customPrompt ? [`> 定制要求：${customPrompt}`] : []),
      '',
      ...meta.sections.flatMap((sec, idx) => {
        const slice = videos.slice(idx * 2, idx * 2 + 3)
        return [
          `## ${sec}`,
          '',
          ...(slice.length > 0
            ? slice.map(v => `- **${v.title}**：${v.summary.slice(0, 180)}`)
            : [`- 围绕「${topic.name}」补充本章节核心方案、数据与交付标准。`]),
          '',
        ]
      }),
    ].join('\n')

    const system = [
      `你是资深的专业文档架构师。请严格按照「${meta.label}」的工程规范，综合专题下所有知识素材，撰写一份详实、可直接交付团队评审的简体中文 Markdown 文档。`,
      `建议包含以下核心章节：${meta.sections.join('、')}。`,
      '直接输出完整 Markdown 正文（以 `# 标题` 开头，不要额外 JSON 包裹）。',
    ].join('\n')
    const user = [
      `专题名称：${topic.name}（类型：${topic.kind}）`,
      topic.goal ? `专题目标：${topic.goal}` : '',
      customPrompt ? `用户补充要求：${customPrompt}` : '',
      radarBlock,
      `专题关联笔记（共 ${videos.length} 篇）：\n${contextBlock || '暂无关联笔记，请基于专题名称和目标生成标准框架文档。'}`,
    ].filter(Boolean).join('\n\n')

    let markdownContent = fallbackMd
    const raw = await this.completeText(system, user).catch(() => null)
    if (raw && raw.trim().length > 80) {
      markdownContent = raw.trim().replace(/^```(?:markdown|md)?\s*/i, '').replace(/\s*```$/i, '')
    }

    const doc = this.repo.createTopicDocument({
      topicId,
      docKind,
      title: docTitle,
      markdownContent,
    })
    this.mdSync.syncTopicDocument(topicId, doc)
    return doc
  }

  /**
   * 导出专题持久化文档为 Markdown / PDF / PPTX。
   */
  async exportTopicDocument(docId: string, format: SynthesisFormat): Promise<{
    format: SynthesisFormat
    filename: string
    fullPath: string
    downloadUrl: string
  }> {
    const doc = this.repo.getTopicDocumentById(docId)
    if (!doc) throw new Error(`专题文档不存在：${docId}`)
    const topic = this.repo.getTopicById(doc.topicId)
    const exported = await this.synthesizer.exportMarkdownDocument({
      title: doc.title,
      subtitle: topic ? `专题：${topic.name}` : '多媒体知识库专题文档',
      markdown: doc.markdownContent,
      formats: [format],
    })
    const first = exported[0]
    if (!first) throw new Error('文档导出失败')
    return {
      format: first.format,
      filename: first.filename,
      fullPath: first.fullPath,
      downloadUrl: `/api/video-kb/exports/download?file=${encodeURIComponent(first.filename)}`,
    }
  }
}
