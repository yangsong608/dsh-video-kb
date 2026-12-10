import type { DshLlmServiceLike, DshModelSelection } from './llm-provider.ts'
import type { IGitHubEnricher } from './github-enricher.ts'
import type { GitHubRepoInfo, VideoEnrichment } from '../shared/types.ts'

export interface WebSearchResult {
  title: string
  url: string
  snippet: string
}

export interface VideoEnrichmentInput {
  title: string
  summary: string
  transcript?: string
  tags: string[]
  mentionNames: string[]
  existingRepoFullNames?: string[]
}

export interface VideoEnrichmentOutput {
  enrichments: VideoEnrichment[]
  discoveredRepos: GitHubRepoInfo[]
}

const STOP_TERMS = new Set([
  '视频', '教程', '实战', '保姆级', '干货', '总结', '入门', '分享', '作品', '抖音', '开源项目', '其他', '未分类',
  'the', 'and', 'for', 'with', 'how', 'use', 'using', 'from', 'this', 'that', 'video', 'demo', 'test', 'http', 'https',
])

export function extractEnrichmentSearchTerms(input: VideoEnrichmentInput): string[] {
  const terms: string[] = []
  const seen = new Set<string>()
  const add = (raw: string) => {
    const cleaned = raw.trim().replace(/^[#@]+/, '').replace(/[。，！？、：:；;（）()【】[\]]+/g, '').trim()
    if (!cleaned || cleaned.length < 2 || cleaned.length > 42) return
    const key = cleaned.toLowerCase()
    if (STOP_TERMS.has(key) || seen.has(key)) return
    seen.add(key)
    terms.push(cleaned)
  }

  // 1. High-signal technical English/mixed identifiers from title + summary + transcript (e.g. vLLM Ascend, MindSpore, MindSpeed, CANN, DroidRun)
  const combined = `${input.title}\n${input.summary}\n${(input.transcript ?? '').slice(0, 1200)}`
  const techMatches = combined.matchAll(/\b([A-Za-z][A-Za-z0-9_+.-]{2,24}(?:[\s-][A-Za-z0-9_+.-]{2,18})?)\b/g)
  for (const m of techMatches) {
    const candidate = (m[1] ?? '').trim()
    if (/^[a-z]+$/i.test(candidate) && candidate.length <= 3 && !/^(mcp|adb|llm|rag|npu|gpu|cli|sdk|api|tts|asr)$/i.test(candidate)) continue
    if (/^https?|www|com|cn|org|net|douyin|bilibili|mp4|jpg|png$/i.test(candidate)) continue
    add(candidate)
    if (terms.length >= 6) break
  }

  // 2. Extracted mentions & tags
  for (const name of input.mentionNames) add(name)
  for (const tag of input.tags) add(tag)

  return terms.slice(0, 4)
}

export async function searchDuckDuckGoWeb(query: string, limit = 3): Promise<WebSearchResult[]> {
  try {
    const resp = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(6_000),
    })
    if (!resp.ok) return []
    const html = await resp.text()
    const results: WebSearchResult[] = []
    const linkRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
    const stripTags = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim()

    let m: RegExpExecArray | null
    while ((m = linkRe.exec(html)) !== null && results.length < limit) {
      let rawUrl = m[1] ?? ''
      const uddgMatch = rawUrl.match(/uddg=([^&]+)/)
      if (uddgMatch?.[1]) {
        try { rawUrl = decodeURIComponent(uddgMatch[1]) } catch { /* ignore */ }
      }
      if (!/^https?:\/\//i.test(rawUrl)) continue
      if (/duckduckgo\.com|douyin\.com|tiktok\.com|bilibili\.com\/video/i.test(rawUrl)) continue
      const title = stripTags(m[2] ?? '')
      if (!title) continue
      // Grab nearby snippet if present
      const after = html.slice(m.index, m.index + 900)
      const snipMatch = after.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>|class="result__snippet"[^>]*>([\s\S]*?)<\/div>/i)
      const snippet = stripTags(snipMatch?.[1] ?? snipMatch?.[2] ?? '')
      results.push({ title, url: rawUrl, snippet })
    }
    return results
  } catch {
    return []
  }
}

function classifyUrlKind(url: string, title: string): VideoEnrichment['kind'] {
  if (/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i.test(url)) return 'github_repo'
  if (/docs\.|documentation|readthedocs|wiki|手册|文档|guide/i.test(`${url} ${title}`)) return 'doc'
  if (/app|tool|studio|cloud|playground|hugging|modelscope|download|客户端|工具/i.test(`${url} ${title}`)) return 'app'
  return 'website'
}

export class WebKnowledgeEnricher {
  private readonly github: IGitHubEnricher
  private readonly enabled: () => boolean
  private readonly getDshLlm?: () => DshLlmServiceLike | undefined
  private readonly getModelSelection?: () => DshModelSelection | null | undefined

  constructor(deps: {
    github: IGitHubEnricher
    enabled: () => boolean
    getDshLlm?: () => DshLlmServiceLike | undefined
    getModelSelection?: () => DshModelSelection | null | undefined
  }) {
    this.github = deps.github
    this.enabled = deps.enabled
    this.getDshLlm = deps.getDshLlm
    this.getModelSelection = deps.getModelSelection
  }

  async enrich(input: VideoEnrichmentInput): Promise<VideoEnrichmentOutput> {
    if (!this.enabled()) return { enrichments: [], discoveredRepos: [] }

    const terms = extractEnrichmentSearchTerms(input)
    if (terms.length === 0) return { enrichments: [], discoveredRepos: [] }

    const discoveredReposMap = new Map<string, GitHubRepoInfo>()
    const webResultsMap = new Map<string, WebSearchResult>()

    // 1. Parallel GitHub Search + Web Search with strict overall timeout
    const tasks: Array<Promise<void>> = []
    if (typeof this.github.searchRepos === 'function') {
      for (const term of terms.slice(0, 3)) {
        tasks.push(
          this.github.searchRepos(term, 2).then(repos => {
            for (const r of repos) {
              if (r.fullName && !discoveredReposMap.has(r.fullName)) {
                discoveredReposMap.set(r.fullName, r)
              }
            }
          }).catch(() => { /* ignore */ }),
        )
      }
    }

    const webQuery = `${terms.slice(0, 2).join(' ')} official documentation github tool`
    tasks.push(
      searchDuckDuckGoWeb(webQuery, 4).then(items => {
        for (const it of items) {
          if (!webResultsMap.has(it.url)) webResultsMap.set(it.url, it)
        }
      }).catch(() => { /* ignore */ }),
    )

    await Promise.race([
      Promise.allSettled(tasks),
      new Promise(resolve => setTimeout(resolve, 11_000)),
    ])

    const discoveredRepos = [...discoveredReposMap.values()]
      .sort((a, b) => (b.stars ?? 0) - (a.stars ?? 0))
      .slice(0, 4)

    const rawCandidates: VideoEnrichment[] = [
      ...discoveredRepos.map((r): VideoEnrichment => ({
        kind: 'github_repo',
        name: r.fullName,
        url: r.htmlUrl || `https://github.com/${r.fullName}`,
        description: r.description || '',
        reason: `与本视频提及的「${terms[0]}」高度相关的开源项目${r.language ? `（${r.language}）` : ''}，适合结合实操与源码阅读。`,
        stars: r.stars,
        language: r.language,
        source: 'github-search',
      })),
      ...[...webResultsMap.values()]
        .filter(w => !discoveredRepos.some(r => w.url.toLowerCase().includes(r.fullName.toLowerCase())))
        .slice(0, 3)
        .map((w): VideoEnrichment => ({
          kind: classifyUrlKind(w.url, w.title),
          name: w.title.slice(0, 64),
          url: w.url,
          description: w.snippet.slice(0, 140),
          reason: w.snippet ? w.snippet.slice(0, 90) : '相关官方文档或延伸参考资源。',
          source: 'web-search',
        })),
    ]

    // 2. Optional LLM curation to polish Chinese recommendation reasons & filter irrelevant hits
    const curated = await this.curateWithLlm(input, rawCandidates)
    return {
      enrichments: (curated.length > 0 ? curated : rawCandidates).slice(0, 6),
      discoveredRepos,
    }
  }

  private async curateWithLlm(
    input: VideoEnrichmentInput,
    candidates: VideoEnrichment[],
  ): Promise<VideoEnrichment[]> {
    if (candidates.length === 0) return []
    const llm = this.getDshLlm?.()
    if (!llm || typeof llm.prepareCall !== 'function') return []
    const sel = this.getModelSelection?.()
    if (!sel?.provider || !sel?.model) return []

    const listText = candidates.map((c, idx) =>
      `${idx + 1}. [${c.kind}] ${c.name} | ${c.url} | stars=${c.stars ?? 0} | ${c.description}`,
    ).join('\n')

    const system = [
      '你是技术知识库编辑，负责根据视频内容筛选联网搜到的 GitHub 项目、官方文档、实用应用和网站，剔除无关结果，并为每个保留项写出 1 句精准的简体中文推荐理由。',
      '严格输出 JSON 数组（不要代码块外多余文字），只允许引用候选列表里真实存在的 URL，禁止编造 URL：',
      '[{"index":1,"kind":"github_repo|doc|app|website","reason":"1句精准中文推荐理由"}]',
    ].join('\n')

    const user = `视频标题：${input.title}\n视频摘要：${input.summary}\n\n候选联网检索结果：\n${listText}`

    try {
      const call = await llm.prepareCall({ provider: sel.provider, model: sel.model })
      let text = ''
      for await (const chunk of call.stream({
        ...call.config,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      })) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      }
      const m = text.match(/\[[\s\S]*\]/)
      if (!m) return []
      const arr = JSON.parse(m[0]) as Array<{ index?: number; kind?: string; reason?: string }>
      if (!Array.isArray(arr) || arr.length === 0) return []
      const out: VideoEnrichment[] = []
      const used = new Set<number>()
      for (const item of arr) {
        const idx = Number(item.index) - 1
        if (idx < 0 || idx >= candidates.length || used.has(idx)) continue
        used.add(idx)
        const base = candidates[idx]!
        const validKind = (item.kind === 'github_repo' || item.kind === 'doc' || item.kind === 'app' || item.kind === 'website')
          ? item.kind
          : base.kind
        out.push({
          ...base,
          kind: validKind,
          reason: typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim() : base.reason,
        })
      }
      return out
    } catch {
      return []
    }
  }
}
