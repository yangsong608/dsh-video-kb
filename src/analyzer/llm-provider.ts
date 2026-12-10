import fs from 'node:fs'
import path from 'node:path'
import { fail } from '../shared/errors.ts'
import type {
  CategoryRecord,
  LlmVisionProvider,
  Platform,
  TimestampedKeyframe,
  VideoAnalysisResult,
  VideoKbConfig,
  VisualFrameNote,
} from '../shared/types.ts'
import { extractGithubReposFromText, extractResourceUrlsFromText } from './github-enricher.ts'

export interface DshModelSelection {
  provider?: string
  model?: string
}

export interface DshProviderInfo {
  id: string
  name: string
}

export interface DshModelInfo {
  id: string
  name: string
  description?: string
}

export interface DshLlmServiceLike {
  listProviders?(): readonly DshProviderInfo[]
  listModels?(providerId: string): Promise<readonly DshModelInfo[]>
  prepareCall?(
    model?: DshModelSelection,
    extra?: unknown,
  ): Promise<{
    config: Record<string, unknown>
    stream(options: Record<string, unknown>): AsyncIterable<{
      type?: string
      text?: string
      reason?: { kind?: string; failure?: { message?: string } }
    }>
  }>
}

function sampleKeyframesEvenly(keyframes: string[], maxCount: number): string[] {
  if (keyframes.length <= maxCount) return keyframes
  const result: string[] = []
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.min(keyframes.length - 1, Math.round((i * (keyframes.length - 1)) / (maxCount - 1)))
    result.push(keyframes[idx]!)
  }
  return [...new Set(result)]
}

function platformFraming(platform: Platform): string {
  if (platform === 'xiaohongshu') {
    return '当前素材来自【小红书图文笔记】：请重点剔除种草营销话术与情绪水话，完整提炼图文里的干货步骤、参数工具清单与避坑经验。'
  }
  if (platform === 'zhihu' || platform === 'web') {
    return '当前素材来自【知乎/互联网技术文章】：请精准提炼核心论点、论据数据、架构设计、代码/命令配置以及不同方案的取舍对比。'
  }
  if (platform === 'image') {
    return '当前素材来自【图片/截图集合】：请完整保留图中 OCR 文字、架构关系、终端命令与网址/工具资源，并按逻辑模块结构化整理。'
  }
  return '当前素材来自【音视频内容】：请结合口播转写与附图关键帧画面相互校验——利用画面上的文字/代码/PPT 修正口播同音错字（如昇腾/CANN/MindSpore/PyTorch/vLLM/HCCL），并把屏幕上出现但口播未念出的命令、网址、参数表完整抄录出来。'
}

function buildAnalysisPrompt(input: {
  platform: Platform
  title: string
  description: string
  pinnedComments: string
  transcript: string
  categories: CategoryRecord[]
  durationSec?: number
  customPrompt?: string
}): { system: string; user: string } {
  const catList = input.categories.map(c => `- ${c.id}: ${c.name}（${c.description}）`).join('\n')
  const isLongTranscript = (input.transcript || '').length > 2500
  const system = [
    '你是专业的全领域多媒体知识提取、深度结构化整理、质量评估与通用知识图谱构建助手（覆盖科技、AI、芯片、商业、影视、效率、人文等一切知识领域）。',
    platformFraming(input.platform),
    '请结合标题、简介、置顶评论、文本/口播稿与关键帧画面，严格输出合法 JSON（不要 markdown 代码块包裹）。',
    '特别要求：',
    '0. 语言与格式：所有输出字段必须使用规范【简体中文】！若原始文本为繁体或缺少标点，必须全部转换为简体中文并补齐标点符号与分段。',
    isLongTranscript
      ? '1. cleanedTranscript：因原始文本较长，请输出精炼纠错后的核心整理稿（800-1500字），把主要输出预算留给下面的高质量章节、步骤、命令与避坑清单（严禁因复述全文导致 JSON 截断）。'
      : '1. cleanedTranscript：对原始口播/文本进行简体转换、纠错润色（修正同音错字和专有名词，补齐标点并分段），输出可读性极高的整理稿；',
    '2. summary & keyPoints：summary 必须是高度凝练的 2-4 句核心总结（100-220字，严禁照抄大段原文）；keyPoints 提炼 3-6 条高密度干货要点；',
    '3. categoryId & categoryName：优先匹配已有领域；若不属于已有领域，直接新拟精准的一级领域中文名（categoryName）和英文 slug（categoryId），系统会自动创建；',
    '4. tags & topicName：tags 输出 3-6 个精准标签；若属于某系列合集/专题则填 topicName，否则留空；',
    '5. mentions & entityRelations（图书情报学叙词表规范）：提取 2-6 个规范化的核心主题词/知识点/工具/产品/开源项目（2-12字，无多余空格），并在 entityRelations 明确上下位（SUBTOPIC_OF：下位 NT -> 上位 BT）与横向关系（RELATED/COMPARES/DEPENDS_ON/ALTERNATIVE_TO）；',
    '6. chapters：严禁预设章节数量区间、严禁凑数或硬合并！完全按内容的自然语义边界切分章节——只有当出现明确的主题切换、新步骤/新工具/新案例开始、PPT/画面阶段转换或“问题→方案→复盘”逻辑转折时才另起一节。内容本身有几个自然模块就如实输出几节。每章给出 title、summary（2-3句深度讲解）、bullets 与 startSec/endSec；',
    '7. 高价值可执行资产提取（极重要，直接用于 AI 会话伴侣命中与 Skill 蒸馏）：',
    '   - applicableScenarios：3-6 个「何时需要用到这条知识」的具体触发场景词/问题短语（如“vLLM 显存 OOM 排查”、“昇腾 CANN 环境配置”）；',
    '   - actionableSteps：如果内容包含操作流程/方法步骤，按顺序提炼可直接照做的 SOP 步骤清单（无则空数组）；',
    '   - pitfalls：提炼文中提到的明确踩坑点、常见误区、版本限制或反例（无则空数组）；',
    '   - extractedArtifacts：精准抄录有价值的终端命令、代码片段、配置参数、核心量化指标或推荐工具（kind 为 command|config|metric|tool|pitfall|link）；',
    '8. 客观质量质检（用于自动防污染分流，请诚实严格打分）：',
    '   - qualityScore：1.0-5.0（5.0=极硬核可落地干货；4.0=优质深度讲解；3.0=一般参考；<=2.5=纯水话/标题党/软广/无实质信息）；',
    '   - valueTier：L3（含可执行 SOP/命令/代码/模板的实战资产）| L2（深度架构/对比/认知框架）| L1（工具/项目/资源线索）| L0（纯情绪/热点快讯/营销水货）；',
    '   - curationNote：1 句客观毒舌评语，说明值不值得留以及核心价值在哪。',
    'JSON 结构：',
    '{',
    '  "title": "提炼的精炼中文知识标题（10-28字，不要照抄文件名或时间戳）",',
    '  "summary": "2-4句高密度精准总结",',
    '  "keyPoints": ["干货要点1", "干货要点2"],',
    '  "chapters": [{"title":"章节标题","startSec":0,"endSec":60,"summary":"本节深度讲解","bullets":["要点1","要点2"]}],',
    '  "cleanedTranscript": "纠错润色后的整理稿",',
    '  "categoryId": "已有领域id或新领域英文slug",',
    '  "categoryName": "领域中文名",',
    '  "topicName": "所属系列专题名（可选）",',
    '  "tags": ["标签1", "标签2"],',
    '  "mentions": [{"kind":"topic|github_repo|resource_link","name":"规范词/项目名","url":"","repoFullName":"owner/repo","aspect":"讲解角度","partOrder":null,"note":"说明"}],',
    '  "entityRelations": [{"from":"实体A","to":"实体B","relation":"SUBTOPIC_OF|RELATED|COMPARES|DEPENDS_ON|ALTERNATIVE_TO","note":"关系说明"}],',
    '  "applicableScenarios": ["触发场景1", "触发场景2"],',
    '  "actionableSteps": ["步骤1：...", "步骤2：..."],',
    '  "pitfalls": ["避坑点1"],',
    '  "extractedArtifacts": [{"kind":"command","label":"命令说明","content":"具体命令或参数"}],',
    '  "qualityScore": 4.2,',
    '  "valueTier": "L3",',
    '  "curationNote": "客观评价该内容的价值与信息密度"',
    '}',
  ].join('\n')

  const user = [
    `平台：${input.platform === 'image' ? '图文/图片素材' : input.platform}`,
    `标题：${input.title}`,
    input.durationSec && input.durationSec > 0 ? `视频时长：约 ${Math.round(input.durationSec)} 秒（${(input.durationSec / 60).toFixed(1)} 分钟）` : '',
    `简介：${input.description || '无'}`,
    `置顶评论：${input.pinnedComments || '无'}`,
    input.customPrompt ? `【用户特别分析要求（务必重点满足）】：${input.customPrompt}` : '',
    `正文/口播/画面解析记录：${(input.transcript || '无').slice(0, 18000)}`,
    `可选一级分类：\n${catList}`,
  ].filter(Boolean).join('\n\n')

  return { system, user }
}

function tryRepairAndParseJson(rawSlice: string): Partial<VideoAnalysisResult> | null {
  try {
    return JSON.parse(rawSlice) as Partial<VideoAnalysisResult>
  } catch {
    try {
      const repaired = rawSlice
        .replace(/,\s*([}\]])/g, '$1')
        .replace(/[\u0000-\u001f]+/g, ' ')
      return JSON.parse(repaired) as Partial<VideoAnalysisResult>
    } catch {
      return null
    }
  }
}

function parseAnalysisJson(raw: string, fallback: VideoAnalysisResult): VideoAnalysisResult {
  const stripped = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start === -1 || end <= start) return fallback
  const parsed = tryRepairAndParseJson(stripped.slice(start, end + 1))
  if (!parsed) return fallback

  const rawScore = Number(parsed.qualityScore)
  const qualityScore = Number.isFinite(rawScore) && rawScore >= 1 && rawScore <= 5
    ? Math.round(rawScore * 10) / 10
    : fallback.qualityScore
  const rawTier = String(parsed.valueTier ?? '')
  const valueTier = (rawTier === 'L0' || rawTier === 'L1' || rawTier === 'L2' || rawTier === 'L3')
    ? rawTier
    : fallback.valueTier

  const artifacts = Array.isArray(parsed.extractedArtifacts)
    ? parsed.extractedArtifacts
        .filter((a): a is NonNullable<VideoAnalysisResult['extractedArtifacts']>[number] =>
          Boolean(a && typeof a === 'object' && typeof a.content === 'string' && a.content.trim()),
        )
        .map(a => ({
          kind: (['command', 'config', 'metric', 'tool', 'pitfall', 'link'].includes(a.kind) ? a.kind : 'command') as 'command' | 'config' | 'metric' | 'tool' | 'pitfall' | 'link',
          label: String(a.label || '提取片段').trim().slice(0, 60),
          content: String(a.content).trim().slice(0, 600),
        }))
        .slice(0, 12)
    : fallback.extractedArtifacts

  return {
    title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim().slice(0, 60) : fallback.title,
    summary: typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : fallback.summary,
    keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints.map(String).filter(Boolean) : fallback.keyPoints,
    chapters: Array.isArray(parsed.chapters) && parsed.chapters.length > 0 ? parsed.chapters : fallback.chapters,
    cleanedTranscript: typeof parsed.cleanedTranscript === 'string' && parsed.cleanedTranscript.trim() ? parsed.cleanedTranscript.trim() : fallback.cleanedTranscript,
    categoryId: typeof parsed.categoryId === 'string' && parsed.categoryId.trim() ? parsed.categoryId.trim() : fallback.categoryId,
    categoryName: typeof parsed.categoryName === 'string' && parsed.categoryName.trim() ? parsed.categoryName.trim() : fallback.categoryName,
    topicName: typeof parsed.topicName === 'string' && parsed.topicName.trim() ? parsed.topicName.trim() : fallback.topicName,
    tags: Array.isArray(parsed.tags) && parsed.tags.length > 0 ? parsed.tags.map(String).filter(Boolean) : fallback.tags,
    mentions: Array.isArray(parsed.mentions) && parsed.mentions.length > 0 ? parsed.mentions : fallback.mentions,
    entityRelations: Array.isArray(parsed.entityRelations) ? parsed.entityRelations : fallback.entityRelations,
    qualityScore,
    valueTier,
    curationNote: typeof parsed.curationNote === 'string' && parsed.curationNote.trim() ? parsed.curationNote.trim().slice(0, 180) : fallback.curationNote,
    applicableScenarios: Array.isArray(parsed.applicableScenarios) && parsed.applicableScenarios.length > 0
      ? parsed.applicableScenarios.map(String).filter(Boolean).slice(0, 8)
      : fallback.applicableScenarios,
    actionableSteps: Array.isArray(parsed.actionableSteps)
      ? parsed.actionableSteps.map(String).filter(Boolean).slice(0, 12)
      : fallback.actionableSteps,
    pitfalls: Array.isArray(parsed.pitfalls)
      ? parsed.pitfalls.map(String).filter(Boolean).slice(0, 8)
      : fallback.pitfalls,
    extractedArtifacts: artifacts,
  }
}

export class HeuristicLlmProvider implements LlmVisionProvider {
  readonly name = 'heuristic'

  async analyzeVideo(input: {
    platform: Platform
    title: string
    description: string
    pinnedComments: string
    transcript: string
    keyframes: string[]
    categories: CategoryRecord[]
    durationSec?: number
    customPrompt?: string
  }): Promise<VideoAnalysisResult> {
    const combined = `${input.title}\n${input.description}\n${input.pinnedComments}\n${input.transcript}`
    const lower = combined.toLowerCase()

    let categoryId = 'other'
    let categoryName: string | undefined
    if (/adb|scrcpy|esp32|droidrun|android|手机控制|安卓自动化|hid/.test(lower)) {
      categoryId = 'mobile-automation'
    } else if (/昇腾|ascend|cann|npu|gpu|芯片|算力|cuda|cube|硬件架构/.test(lower)) {
      categoryId = 'ai-chips-hardware'
      categoryName = '芯片与算力架构'
    } else if (/agent|llm|mcp|deepseek|claude|gemini|rag|大模型|智能体|codex|orca/.test(lower)) {
      categoryId = 'ai-agent'
    } else if (/whisper|funasr|comfyui|tts|ffmpeg|视频生成|音频|短剧|运镜|镜头语言|剪辑/.test(lower)) {
      categoryId = 'multimedia'
    } else if (/商业|财经|投资|创业|营销|副业|变现|增长|管理/.test(lower)) {
      categoryId = 'business-finance'
      categoryName = '商业与财经'
    } else if (/设计|ui|ux|审美|摄影|配色|排版|建筑/.test(lower)) {
      categoryId = 'design-creative'
      categoryName = '设计与创意'
    } else if (/健康|医学|运动|健身|睡眠|营养|心理/.test(lower)) {
      categoryId = 'health-lifestyle'
      categoryName = '健康与生活'
    } else if (/历史|哲学|书单|认知|思维|学习方法|职场|沟通/.test(lower)) {
      categoryId = 'humanities-growth'
      categoryName = '认知与成长'
    } else if (/github|cli|插件|开源|工具/.test(lower)) {
      categoryId = 'dev-tools'
    } else if (/sqlite|架构|数据库|前端|后端|测试|docker|linux/.test(lower)) {
      categoryId = 'engineering'
    }

    const tags = new Set<string>()
    // 1. Auto-extract #hashtags from title/description
    const hashMatches = combined.matchAll(/#\s*([\u4e00-\u9fffA-Za-z0-9_-]{2,20})/g)
    for (const hm of hashMatches) {
      if (hm[1]) tags.add(hm[1].trim())
    }
    const tagMatchers: Array<[RegExp, string]> = [
      [/github|开源/i, '开源项目'],
      [/agent|智能体|多智能体/i, 'AI Agent'],
      [/大模型|llm|deepseek|claude|gemini|codex/i, '大模型'],
      [/昇腾|ascend|cann/i, '昇腾'],
      [/npu|gpu|cube|芯片|算力/i, 'AI算力芯片'],
      [/mcp/i, 'MCP'],
      [/adb|scrcpy|安卓|android/i, 'Android自动化'],
      [/esp32|hid/i, 'ESP32硬件'],
      [/短剧|运镜|镜头语言/i, 'AI影视创作'],
      [/obsidian|知识库|图谱|rag/i, '知识图谱'],
      [/whisper|funasr|语音/i, '语音转写'],
      [/docker|容器/i, 'Docker'],
      [/商业|财经|创业|变现/i, '商业认知'],
      [/设计|摄影|配色/i, '设计美学'],
    ]
    for (const [re, label] of tagMatchers) {
      if (re.test(combined)) tags.add(label)
    }

    // Auto-detect series/collection topic name from title or description
    const collectionMatch = combined.match(/合集\s*[·:：]\s*([^\s（(，,。|\n]{2,24})/)
    const topicName = collectionMatch?.[1]?.trim()

    const partMatch = combined.match(/(?:第\s*(\d+)\s*[集期部讲]|part\s*(\d+)|p(\d+))/i)
    const partOrder = partMatch ? Number(partMatch[1] ?? partMatch[2] ?? partMatch[3]) : null
    const aspect = /源码|原理|架构|拆开|底层|生态/.test(combined)
      ? '原理与架构解析'
      : /安装|部署|配置|教程|入门|保姆/.test(combined)
        ? '安装部署与入门'
        : /评测|对比|避坑/.test(combined)
          ? '对比评测'
          : '核心讲解与实战'

    const repos = extractGithubReposFromText(combined)
    const urls = extractResourceUrlsFromText(combined).filter(u => !/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i.test(u))

    const topicMatchers: Array<[RegExp, string]> = [
      [/昇腾|ascend|cann/i, '昇腾 NPU 生态'],
      [/npu|gpu|cube|算力|芯片/i, 'AI 算力与芯片架构'],
      [/多智能体|multi-agent|orca|agent/i, '多智能体编排'],
      [/deepseek|codex|gemini|claude|大模型|llm/i, '大语言模型'],
      [/mcp/i, 'MCP 协议'],
      [/adb|scrcpy|安卓自动化|手机控制/i, 'Android 手机自动化'],
      [/whisper|funasr|语音识别|asr/i, '语音识别 ASR'],
      [/comfyui|ai短剧|运镜|镜头语言/i, 'AI 视频与短剧制作'],
      [/docker|容器|部署/i, 'Docker 容器化部署'],
      [/rag|向量|知识图谱|obsidian/i, '知识图谱与 RAG'],
      [/商业|财经|创业|营销/i, '商业模式与增长'],
      [/设计|摄影|审美|ui/i, '视觉与交互设计'],
    ]
    const matchedTopics: string[] = []
    for (const [re, tName] of topicMatchers) {
      if (re.test(combined)) matchedTopics.push(tName)
    }
    // Guarantee at least 1 general knowledge topic node even for completely non-tech videos
    if (matchedTopics.length === 0 && repos.length === 0) {
      const cleanTitle = input.title.replace(/[|#【】[\]「」]/g, ' ').trim().slice(0, 18)
      if (cleanTitle.length >= 2) matchedTopics.push(cleanTitle)
    }
    // Top up tags from matchedTopics so every video has useful tags
    for (const t of matchedTopics) {
      if (tags.size >= 5) break
      tags.add(t)
    }
    if (tags.size === 0) tags.add(input.platform === 'douyin' ? '抖音精选' : input.platform === 'bilibili' ? 'B站精选' : '视频笔记')

    const mentions = [
      ...repos.map(repo => ({
        kind: 'github_repo' as const,
        name: repo,
        url: `https://github.com/${repo}`,
        repoFullName: repo,
        aspect,
        partOrder,
        note: `视频《${input.title}》从「${aspect}」角度讲解了 ${repo}`,
      })),
      ...urls.slice(0, 5).map(u => ({
        kind: 'resource_link' as const,
        name: u.replace(/^https?:\/\//, '').slice(0, 60),
        url: u,
        aspect,
        partOrder,
        note: `视频提及资源链接：${u}`,
      })),
      ...matchedTopics.slice(0, 4).map(tName => ({
        kind: 'topic' as const,
        name: tName,
        url: '',
        aspect,
        partOrder,
        note: `视频《${input.title}》围绕「${tName}」进行了${aspect}`,
      })),
    ]

    const entityRelations = []
    for (let i = 0; i + 1 < matchedTopics.length && i < 3; i++) {
      entityRelations.push({
        from: matchedTopics[i]!,
        to: matchedTopics[i + 1]!,
        relation: 'RELATED' as const,
        note: `同视频《${input.title}》关联知识点`,
      })
    }

    const rawText = (input.transcript || input.description || input.title).trim()
    let sentences = rawText
      .split(/[。！？!\n]+/)
      .map(s => s.trim())
      .filter(s => s.length >= 6)
    // If ASR produced a single unpunctuated wall of text, split into readable chunks instead of dumping 1000 chars into summary
    if (sentences.length <= 1 && rawText.length > 160) {
      const chunks: string[] = []
      for (let i = 0; i < rawText.length && chunks.length < 8; i += 120) {
        chunks.push(rawText.slice(i, i + 120).trim())
      }
      sentences = chunks.filter(Boolean)
    }

    const rawSummary = sentences.slice(0, 2).join('。') || input.title
    const summary = rawSummary.length > 220 ? rawSummary.slice(0, 220) + '…' : rawSummary
    const keyPoints = sentences.slice(0, 5).map(s => (s.length > 120 ? s.slice(0, 120) + '…' : s))
    const totalSec = Math.max(input.durationSec || 0, sentences.length * 15, 30)
    // 按自然段或显式结构转折词（第一/第二/步骤/其次/最后/总结等）自然分节，不预设固定节数
    const transitionRe = /^(?:第[一二三四五六七八九十\d]+[步点节个条招种]|步骤\s*\d+|首先|其次|再次|接下来|然后|另外|最后|总结|避坑|对比|案例\s*\d+)/
    const grouped: string[][] = []
    for (const s of sentences) {
      if (grouped.length === 0 || (transitionRe.test(s) && grouped[grouped.length - 1]!.length >= 1)) {
        grouped.push([s])
      } else if (grouped[grouped.length - 1]!.join('').length >= 260) {
        grouped.push([s])
      } else {
        grouped[grouped.length - 1]!.push(s)
      }
    }
    const chapterSlices = grouped.length > 0 ? grouped : [[input.title]]
    const secPerChapter = Math.max(10, Math.round(totalSec / chapterSlices.length))
    const sampledKf = sampleKeyframesEvenly(input.keyframes, chapterSlices.length)
    const chapters = chapterSlices.map((slice, idx) => {
      const head = slice[0]?.slice(0, 22) || (idx === 0 ? '核心主题概述' : `关键要点 ${idx + 1}`)
      const chSummary = slice.join('。') || summary
      return {
        title: `第 ${idx + 1} 节 · ${head}`,
        startSec: idx * secPerChapter,
        endSec: Math.min(totalSec, (idx + 1) * secPerChapter),
        summary: chSummary.length > 240 ? chSummary.slice(0, 240) + '…' : chSummary,
        bullets: slice.map(b => (b.length > 120 ? b.slice(0, 120) + '…' : b)),
        ...(sampledKf[idx] ? { keyframePath: sampledKf[idx] } : {}),
      }
    })

    const pitfalls = sentences.filter(s => /避坑|注意|不要|报错|失败|错误|坑|限制|兼容/.test(s)).slice(0, 4)
    const actionableSteps = sentences.filter(s => /步骤|第一|第二|安装|部署|运行|配置|执行|打开|启动/.test(s)).slice(0, 6)
    const cmdMatches = [...combined.matchAll(/(?:^|\n|\s)((?:docker|pnpm|npm|pip|uv|git|curl|adb|scrcpy|python3?|bash|sh|brew|ollama)\s+[^\n`]{4,120})/gi)]
      .map(m => m[1]!.trim())
    const extractedArtifacts = [...new Set(cmdMatches)].slice(0, 6).map((cmd, idx) => ({
      kind: 'command' as const,
      label: `提取命令 ${idx + 1}`,
      content: cmd,
    }))
    const applicableScenarios = [
      ...mentions.slice(0, 3).map(m => `${m.name} 实战与排障`),
      ...[...tags].slice(0, 2),
    ].filter(Boolean).slice(0, 5)
    const heuristicScore = actionableSteps.length >= 2 || extractedArtifacts.length >= 1
      ? 4.0
      : sentences.length >= 4
        ? 3.6
        : 3.2
    const valueTier = actionableSteps.length >= 2 || extractedArtifacts.length >= 1
      ? 'L3' as const
      : mentions.length >= 2
        ? 'L2' as const
        : 'L1' as const

    return {
      summary,
      keyPoints: keyPoints.length > 0 ? keyPoints : [input.title],
      chapters,
      cleanedTranscript: input.transcript || undefined,
      categoryId,
      categoryName,
      topicName,
      tags: [...tags].slice(0, 6),
      mentions,
      entityRelations,
      qualityScore: heuristicScore,
      valueTier,
      curationNote: valueTier === 'L3' ? '包含可执行步骤或命令，具有较高实操复用价值' : '结构化知识整理完成',
      applicableScenarios,
      actionableSteps,
      pitfalls,
      extractedArtifacts,
    }
  }
}

export class OpenAiCompatibleLlmProvider implements LlmVisionProvider {
  readonly name: string
  private readonly apiBaseUrl: string
  private readonly apiKey: string
  private readonly model: string
  private readonly fallback = new HeuristicLlmProvider()

  constructor(name: string, options: { apiBaseUrl?: string; apiKey?: string; model: string }) {
    this.name = name
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
    this.apiKey = options.apiKey ?? ''
    this.model = options.model
  }

  async analyzeVideo(input: {
    platform: Platform
    title: string
    description: string
    pinnedComments: string
    transcript: string
    keyframes: string[]
    categories: CategoryRecord[]
    durationSec?: number
    customPrompt?: string
  }): Promise<VideoAnalysisResult> {
    const heuristic = await this.fallback.analyzeVideo(input)
    const { system, user } = buildAnalysisPrompt(input)

    const userContent: Array<Record<string, unknown>> = [{ type: 'text', text: user }]
    for (const framePath of sampleKeyframesEvenly(input.keyframes, 8)) {
      if (fs.existsSync(framePath)) {
        const b64 = fs.readFileSync(framePath).toString('base64')
        userContent.push({
          type: 'image_url',
          image_url: { url: `data:image/jpeg;base64,${b64}` },
        })
      }
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`

    const resp = await fetch(`${this.apiBaseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: this.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: userContent },
        ],
      }),
      signal: AbortSignal.timeout(120_000),
    })

    if (!resp.ok) {
      fail('LLM_FAILED', `${this.name} 请求失败 (${resp.status})：${await resp.text()}`)
    }
    const body = await resp.json() as { choices?: Array<{ message?: { content?: string } }> }
    const content = body.choices?.[0]?.message?.content ?? ''
    return parseAnalysisJson(content, heuristic)
  }

  async analyzeVisualFramesBatch(input: {
    title: string
    description: string
    frames: TimestampedKeyframe[]
    batchIndex: number
    totalBatches: number
    customPrompt?: string
  }): Promise<VisualFrameNote[]> {
    const { system, user } = buildVisualBatchPrompt(input)
    const userContent: Array<Record<string, unknown>> = [{ type: 'text', text: user }]
    let attachedCount = 0
    for (const frame of input.frames) {
      if (fs.existsSync(frame.path)) {
        const b64 = fs.readFileSync(frame.path).toString('base64')
        userContent.push({
          type: 'image_url',
          image_url: { url: `data:image/jpeg;base64,${b64}` },
        })
        attachedCount += 1
      }
    }
    if (attachedCount === 0) return []

    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`

    const resp = await fetch(`${this.apiBaseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: this.model,
        temperature: 0.1,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: userContent },
        ],
      }),
      signal: AbortSignal.timeout(120_000),
    })

    if (!resp.ok) {
      const errText = await resp.text()
      fail(
        'VISION_MODEL_REQUIRED',
        `当前视觉模型（${this.model}）不支持看图或调用失败 (${resp.status})：${errText.slice(0, 180)}。请在「⚙ 配置 → 选 AI 模型」中为「视觉看图模型」选择支持多模态的模型（如 Gemini、GPT-4o、Qwen-VL）。`,
      )
    }
    const body = await resp.json() as { choices?: Array<{ message?: { content?: string } }> }
    const content = body.choices?.[0]?.message?.content ?? ''
    return parseVisualBatchJson(content, input.frames)
  }
}

export interface DshAttachmentStoreLike {
  saveImage?(input: {
    data: Uint8Array
    mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
    name?: string
  }): Promise<unknown>
}

export function detectImageMediaType(buf: Buffer, filePath?: string): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif'
  if (
    buf.length >= 12
    && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return 'image/webp'
  }
  const ext = (filePath ?? '').toLowerCase()
  if (ext.endsWith('.png')) return 'image/png'
  if (ext.endsWith('.webp')) return 'image/webp'
  if (ext.endsWith('.gif')) return 'image/gif'
  return 'image/jpeg'
}

export class DshHostLlmProvider implements LlmVisionProvider {
  readonly name = 'dsh'
  private readonly llmServiceOrGetter?: DshLlmServiceLike | (() => DshLlmServiceLike | undefined)
  private readonly getSelection?: () => DshModelSelection | null | undefined
  private readonly getAttachments?: () => DshAttachmentStoreLike | undefined
  private readonly fallback = new HeuristicLlmProvider()

  constructor(
    llmService?: DshLlmServiceLike | (() => DshLlmServiceLike | undefined),
    getSelection?: () => DshModelSelection | null | undefined,
    getAttachments?: () => DshAttachmentStoreLike | undefined,
  ) {
    this.llmServiceOrGetter = llmService
    this.getSelection = getSelection
    this.getAttachments = getAttachments
  }

  private async buildImageBlock(filePath: string): Promise<Record<string, unknown> | null> {
    if (!fs.existsSync(filePath)) return null
    const buf = fs.readFileSync(filePath)
    if (buf.length === 0) return null
    const mediaType = detectImageMediaType(buf, filePath)
    const attachments = this.getAttachments?.()
    if (attachments && typeof attachments.saveImage === 'function') {
      // DSH 标准多模态协议：先通过 ctx.attachments.saveImage 存入附件库，再传 { type: 'image', attachment: ref }
      const ref = await attachments.saveImage({
        data: buf,
        mediaType,
        name: path.basename(filePath),
      })
      return {
        type: 'image',
        attachment: ref,
      }
    }
    return {
      type: 'image',
      data: buf.toString('base64'),
      mimeType: mediaType,
    }
  }

  private resolveLlmService(): DshLlmServiceLike | undefined {
    return typeof this.llmServiceOrGetter === 'function'
      ? this.llmServiceOrGetter()
      : this.llmServiceOrGetter
  }

  private async resolveCallSelector(llmService: DshLlmServiceLike): Promise<DshModelSelection> {
    const selection = this.getSelection?.()
    if (selection?.provider && selection?.model) {
      return { provider: selection.provider, model: selection.model }
    }
    if (typeof llmService.listProviders === 'function' && typeof llmService.listModels === 'function') {
      try {
        const providers = llmService.listProviders()
        for (const p of providers) {
          const models = await llmService.listModels(p.id)
          if (models.length > 0 && models[0]?.id) {
            return { provider: p.id, model: models[0].id }
          }
        }
      } catch {
        /* ignore discovery failure */
      }
    }
    return {}
  }

  async analyzeVideo(input: {
    platform: Platform
    title: string
    description: string
    pinnedComments: string
    transcript: string
    keyframes: string[]
    categories: CategoryRecord[]
    durationSec?: number
    customPrompt?: string
  }): Promise<VideoAnalysisResult> {
    const heuristic = await this.fallback.analyzeVideo(input)
    const llmService = this.resolveLlmService()
    if (!llmService || typeof llmService.prepareCall !== 'function') {
      return heuristic
    }
    const { system, user } = buildAnalysisPrompt(input)
    const contentBlocks: Array<Record<string, unknown>> = [{ type: 'text', text: user }]
    for (const framePath of sampleKeyframesEvenly(input.keyframes, 8)) {
      const blk = await this.buildImageBlock(framePath).catch(() => null)
      if (blk) contentBlocks.push(blk)
    }

    const callSelector = await this.resolveCallSelector(llmService)

    const runStream = async (blocks: Array<Record<string, unknown>>): Promise<string | null> => {
      const call = await llmService.prepareCall!(callSelector)
      let text = ''
      for await (const chunk of call.stream({
        ...call.config,
        system,
        messages: [{ role: 'user', content: blocks }],
      })) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
        }
        if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
          return null
        }
      }
      return text
    }

    try {
      const text = await runStream(contentBlocks)
      if (text !== null) return parseAnalysisJson(text, heuristic)
    } catch {
      /* fall through to text-only retry when multimodal frames are unsupported */
    }

    if (contentBlocks.length > 1) {
      try {
        const textOnly = await runStream([{ type: 'text', text: user }])
        if (textOnly !== null) return parseAnalysisJson(textOnly, heuristic)
      } catch {
        /* fall through to heuristic fallback */
      }
    }
    return heuristic
  }

  async analyzeVisualFramesBatch(input: {
    title: string
    description: string
    frames: TimestampedKeyframe[]
    batchIndex: number
    totalBatches: number
    customPrompt?: string
  }): Promise<VisualFrameNote[]> {
    const llmService = this.resolveLlmService()
    if (!llmService || typeof llmService.prepareCall !== 'function') {
      fail(
        'VISION_MODEL_REQUIRED',
        '当前未连接到 DSH 多模态模型服务，无法执行纯画面截图解析。请在「⚙ 配置 → 选 AI 模型」中为「视觉看图模型」配置支持看图的模型。',
      )
    }
    const { system, user } = buildVisualBatchPrompt(input)
    const contentBlocks: Array<Record<string, unknown>> = [{ type: 'text', text: user }]
    for (const frame of input.frames) {
      const blk = await this.buildImageBlock(frame.path).catch(() => null)
      if (blk) contentBlocks.push(blk)
    }
    if (contentBlocks.length <= 1) return []

    const callSelector = await this.resolveCallSelector(llmService)

    try {
      const call = await llmService.prepareCall!(callSelector)
      let text = ''
      for await (const chunk of call.stream({
        ...call.config,
        system,
        messages: [{ role: 'user', content: contentBlocks }],
      })) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
        }
        if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
          const reasonObj = chunk.reason as Record<string, unknown> | undefined
          const rawErr = reasonObj?.error instanceof Error
            ? reasonObj.error.message
            : typeof reasonObj?.message === 'string'
              ? reasonObj.message
              : typeof reasonObj?.error === 'string'
                ? reasonObj.error
                : reasonObj
                  ? JSON.stringify(reasonObj).slice(0, 200)
                  : ''
          fail(
            'VISION_MODEL_REQUIRED',
            `视觉模型（${callSelector.model || '当前模型'}）看图调用中断${rawErr ? `：${rawErr}` : ''}。请确认已在「⚙ 配置 → 选 AI 模型」中为「视觉看图模型」选择支持多模态看图的模型。`,
          )
        }
      }
      if (!text.trim()) {
        fail(
          'VISION_MODEL_REQUIRED',
          '视觉模型返回空结果，可能不支持图片输入。请在「⚙ 配置 → 选 AI 模型」中切换多模态视觉模型。',
        )
      }
      return parseVisualBatchJson(text, input.frames)
    } catch (cause) {
      if (cause && typeof cause === 'object' && (cause as { code?: string }).code === 'VISION_MODEL_REQUIRED') {
        throw cause
      }
      fail(
        'VISION_MODEL_REQUIRED',
        `当前视觉模型不支持看图或调用失败：${cause instanceof Error ? cause.message : String(cause)}。请在「⚙ 配置 → 选 AI 模型」中为「视觉看图模型」选择多模态模型。`,
      )
    }
  }
}

function formatMmSs(sec: number): string {
  const safe = Math.max(0, Math.floor(sec))
  const mm = String(Math.floor(safe / 60)).padStart(2, '0')
  const ss = String(safe % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

function buildVisualBatchPrompt(input: {
  title: string
  description: string
  frames: TimestampedKeyframe[]
  batchIndex: number
  totalBatches: number
  customPrompt?: string
}): { system: string; user: string } {
  const frameList = input.frames
    .map((f, idx) => `图 ${idx + 1}：时间戳/序号 ${formatMmSs(f.timestampSec)}（${f.timestampSec}s）`)
    .join('\n')
  return {
    system: [
      '你是一名专业的视觉知识提取与资源识别专家，擅长阅读截图、PPT、架构图、代码/终端画面、图文帖子与无语音视频帧并提取完整知识。',
      '请按顺序仔细阅读每一张附图，使用规范简体中文：',
      '1. 完整抄录画面中的关键文字（OCR）、参数配置、架构图节点与流程关系；',
      '2. 完整提取画面中出现的所有【资源】：代码/终端命令、明文网址 URL、GitHub 仓库名（owner/repo）、工具/软件/App 名称、书籍/论文名；',
      '3. 若用户提供了特别分析要求，务必优先围绕该要求深入提取与解读。',
      '必须严格返回 JSON 数组（不要 Markdown 包裹以外的多余解释），数组长度与图片数量一致，每项格式：',
      '[{"timestampSec":0,"screenTitle":"当前图片/画面主题","ocrText":"画面主要文字内容与结构","codeOrCommands":"画面中的代码/命令/网址/GitHub仓库/工具资源名（没有则留空）","visualAction":"图示关系或演示步骤说明","keyTakeaway":"这一张图的核心知识点"}]',
    ].join('\n'),
    user: [
      `素材标题：${input.title}`,
      input.description ? `素材说明：${input.description.slice(0, 300)}` : '',
      input.customPrompt ? `【用户特别分析要求】：${input.customPrompt}` : '',
      `当前为第 ${input.batchIndex + 1} / ${input.totalBatches} 批图片，请按顺序逐张解析：`,
      frameList,
    ].filter(Boolean).join('\n'),
  }
}

function parseVisualBatchJson(raw: string, frames: TimestampedKeyframe[]): VisualFrameNote[] {
  const match = raw.match(/\[[\s\S]*\]/)
  if (match) {
    try {
      const arr = JSON.parse(match[0]) as Array<Record<string, unknown>>
      if (Array.isArray(arr) && arr.length > 0) {
        return arr.map((item, idx) => ({
          timestampSec: Number.isFinite(Number(item.timestampSec))
            ? Number(item.timestampSec)
            : (frames[idx]?.timestampSec ?? 0),
          screenTitle: String(item.screenTitle ?? `画面 ${idx + 1}`).trim(),
          ocrText: String(item.ocrText ?? '').trim(),
          codeOrCommands: String(item.codeOrCommands ?? '').trim(),
          visualAction: String(item.visualAction ?? '').trim(),
          keyTakeaway: String(item.keyTakeaway ?? '').trim(),
        }))
      }
    } catch {
      /* fallback to raw text note */
    }
  }
  const clean = raw.trim()
  if (!clean) return []
  return [{
    timestampSec: frames[0]?.timestampSec ?? 0,
    screenTitle: '画面综合解析',
    ocrText: clean,
    codeOrCommands: '',
    visualAction: '',
    keyTakeaway: clean.slice(0, 120),
  }]
}

export function formatVisualTimeline(notes: VisualFrameNote[]): string {
  return notes
    .slice()
    .sort((a, b) => a.timestampSec - b.timestampSec)
    .map(n => {
      const parts: string[] = [`[${formatMmSs(n.timestampSec)}] ${n.screenTitle || '画面节点'}`]
      if (n.ocrText) parts.push(`画面文字：${n.ocrText}`)
      if (n.codeOrCommands) parts.push(`代码/命令：${n.codeOrCommands}`)
      if (n.visualAction) parts.push(`操作/变化：${n.visualAction}`)
      if (n.keyTakeaway) parts.push(`要点：${n.keyTakeaway}`)
      return parts.join('\n')
    })
    .join('\n\n')
}

export function createVisionLlmProvider(
  config: {
    provider: 'follow-llm' | 'dsh' | 'openai-compatible' | 'ollama'
    model?: string
    apiBaseUrl?: string
    apiKey?: string
  },
  primaryLlm: LlmVisionProvider,
  dshLlm?: DshLlmServiceLike | (() => DshLlmServiceLike | undefined),
  getVisionSelection?: () => DshModelSelection | null | undefined,
  getAttachments?: () => DshAttachmentStoreLike | undefined,
): LlmVisionProvider {
  switch (config.provider) {
    case 'follow-llm':
      return primaryLlm
    case 'openai-compatible':
      return new OpenAiCompatibleLlmProvider('openai-compatible', {
        apiBaseUrl: config.apiBaseUrl,
        apiKey: config.apiKey,
        model: config.model || 'gpt-4o-mini',
      })
    case 'ollama':
      return new OpenAiCompatibleLlmProvider('ollama', {
        apiBaseUrl: config.apiBaseUrl || 'http://127.0.0.1:11434/v1',
        apiKey: config.apiKey || 'ollama',
        model: config.model || 'qwen2.5vl:7b',
      })
    case 'dsh':
    default:
      return new DshHostLlmProvider(dshLlm, getVisionSelection, getAttachments)
  }
}

export function createLlmProvider(
  config: VideoKbConfig['llm'],
  dshLlm?: DshLlmServiceLike | (() => DshLlmServiceLike | undefined),
  getSelection?: () => DshModelSelection | null | undefined,
  getAttachments?: () => DshAttachmentStoreLike | undefined,
): LlmVisionProvider {
  switch (config.provider) {
    case 'openai-compatible':
      return new OpenAiCompatibleLlmProvider('openai-compatible', config)
    case 'ollama':
      return new OpenAiCompatibleLlmProvider('ollama', {
        apiBaseUrl: config.apiBaseUrl ?? 'http://127.0.0.1:11434/v1',
        apiKey: config.apiKey ?? 'ollama',
        model: config.model,
      })
    case 'heuristic':
      return new HeuristicLlmProvider()
    case 'dsh':
    default:
      return new DshHostLlmProvider(dshLlm, getSelection, getAttachments)
  }
}
