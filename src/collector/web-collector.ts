import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildChildProcessEnv } from '../shared/env.ts'
import { fail } from '../shared/errors.ts'
import type { CollectedMediaItem, CollectRequest, Platform, VideoKbConfig } from '../shared/types.ts'

const execFileAsync = promisify(execFile)

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export interface WebCollectorOptions {
  xiaohongshuCookie?: string
  zhihuCookie?: string
  jinaApiKey?: string
  /** 可选自定义 Jina Reader 前缀（默认 https://r.jina.ai，测试或自建可覆盖） */
  jinaBaseUrl?: string
  /** 是否允许 L2 Jina Reader 兜底（默认 true） */
  enableJinaFallback?: boolean
  /** 是否允许 L3 本机无头 Chrome 兜底（默认 true） */
  enableChromeFallback?: boolean
}

export function extractFirstHttpUrl(raw: string): string | null {
  const m = raw.match(/https?:\/\/[^\s<>"'，。！？）】》]+/i)
  if (!m) return null
  return m[0]!.replace(/[.,;:!?)\]}]+$/, '')
}

export function detectPlatformFromUrl(rawUrl: string, fallback: Platform = 'web'): Platform {
  const url = extractFirstHttpUrl(rawUrl) ?? rawUrl
  if (/(?:douyin\.com|iesdouyin\.com)/i.test(url)) return 'douyin'
  if (/(?:bilibili\.com|b23\.tv)/i.test(url)) return 'bilibili'
  if (/(?:xiaohongshu\.com|xhslink\.com)/i.test(url)) return 'xiaohongshu'
  if (/(?:zhihu\.com|zhuanlan\.zhihu\.com)/i.test(url)) return 'zhihu'
  if (/^https?:\/\//i.test(url)) return 'web'
  return fallback
}

export function isWebArticlePlatform(platform: Platform): boolean {
  return platform === 'xiaohongshu' || platform === 'zhihu' || platform === 'web'
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
}

function resolveImageUrl(raw: string, baseUrl: string): string | null {
  const cleaned = decodeHtmlEntities(raw).trim()
  if (!cleaned || cleaned.startsWith('data:') || cleaned.startsWith('blob:')) return null
  if (/favicon|logo|avatar|icon|emoji|badge|tracker|pixel|spacer|1x1/i.test(cleaned)) return null
  try {
    const abs = new URL(cleaned, baseUrl).toString()
    if (!/^https?:\/\//i.test(abs)) return null
    return abs
  } catch {
    return null
  }
}

function extractMeta(html: string, nameOrProp: string): string {
  const escaped = nameOrProp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re1 = new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']*)["']`, 'i')
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${escaped}["']`, 'i')
  const m = html.match(re1) || html.match(re2)
  return m?.[1] ? decodeHtmlEntities(m[1]).trim() : ''
}

function extractTitleTag(html: string): string {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  return m?.[1] ? decodeHtmlEntities(m[1].replace(/\s+/g, ' ')).trim() : ''
}

function extractImagesFromHtml(html: string, baseUrl: string): string[] {
  const urls: string[] = []
  const seen = new Set<string>()
  const imgRe = /<img\b[^>]*>/gi
  let m: RegExpExecArray | null
  while ((m = imgRe.exec(html)) !== null) {
    const tag = m[0]!
    const src =
      tag.match(/\bdata-actualsrc=["']([^"']+)["']/i)?.[1]
      || tag.match(/\bdata-original=["']([^"']+)["']/i)?.[1]
      || tag.match(/\bdata-src=["']([^"']+)["']/i)?.[1]
      || tag.match(/\bsrc=["']([^"']+)["']/i)?.[1]
    if (!src) continue
    const abs = resolveImageUrl(src, baseUrl)
    if (abs && !seen.has(abs)) {
      seen.add(abs)
      urls.push(abs)
    }
  }
  return urls
}

export function htmlToReadableMarkdown(html: string, baseUrl: string): {
  title: string
  author: string
  markdown: string
  images: string[]
} {
  const title = extractMeta(html, 'og:title') || extractTitleTag(html)
  const author = extractMeta(html, 'author') || extractMeta(html, 'article:author')

  let body = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|iframe|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')

  // Prefer semantic main article container
  const articleMatch =
    body.match(/<div[^>]+id=["']js_content["'][^>]*>([\s\S]*?)<\/div>/i)
    || body.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)
    || body.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)
    || body.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)

  let mainHtml = articleMatch?.[1] ?? body
  mainHtml = mainHtml.replace(/<(nav|footer|aside|form|button)\b[^>]*>[\s\S]*?<\/\1>/gi, '')

  const images = extractImagesFromHtml(mainHtml, baseUrl)
  const ogImg = resolveImageUrl(extractMeta(html, 'og:image'), baseUrl)
  if (ogImg && !images.includes(ogImg)) images.unshift(ogImg)

  let md = mainHtml
    .replace(/<pre\b[^>]*>\s*<code\b[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_m, code) => `\n\n\`\`\`\n${decodeHtmlEntities(String(code)).replace(/<[^>]+>/g, '').trim()}\n\`\`\`\n\n`)
    .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, (_m, t) => `\n\n# ${decodeHtmlEntities(String(t)).replace(/<[^>]+>/g, '').trim()}\n\n`)
    .replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, (_m, t) => `\n\n## ${decodeHtmlEntities(String(t)).replace(/<[^>]+>/g, '').trim()}\n\n`)
    .replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, (_m, t) => `\n\n### ${decodeHtmlEntities(String(t)).replace(/<[^>]+>/g, '').trim()}\n\n`)
    .replace(/<h[4-6]\b[^>]*>([\s\S]*?)<\/h[4-6]>/gi, (_m, t) => `\n\n#### ${decodeHtmlEntities(String(t)).replace(/<[^>]+>/g, '').trim()}\n\n`)
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, t) => `\n\n> ${decodeHtmlEntities(String(t)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()}\n\n`)
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, t) => `\n- ${decodeHtmlEntities(String(t)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()}`)
    .replace(/<a\b[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, txt) => {
      const label = decodeHtmlEntities(String(txt)).replace(/<[^>]+>/g, '').trim()
      const cleanHref = decodeHtmlEntities(String(href)).trim()
      if (!label) return ''
      if (/^https?:\/\//i.test(cleanHref) && !/link\.zhihu\.com\/\?target=/.test(cleanHref)) {
        return `[${label}](${cleanHref})`
      }
      const zhTarget = cleanHref.match(/link\.zhihu\.com\/\?target=([^&]+)/i)
      if (zhTarget?.[1]) {
        try { return `[${label}](${decodeURIComponent(zhTarget[1])})` } catch { /* ignore */ }
      }
      return label
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|tr)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')

  md = decodeHtmlEntities(md)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { title, author, markdown: md, images }
}

interface ParsedWebPage {
  title: string
  author: string
  markdown: string
  images: string[]
  tags: string[]
  publishedAt?: string
  canonicalUrl: string
  sourceEngine: 'l1-direct' | 'l2-jina' | 'l3-chrome'
}

/**
 * 小红书 L1 专属解析：解析 window.__INITIAL_STATE__（参考 XHS-Downloader 思路，免 Cookie 可用）
 */
export function parseXiaohongshuHtml(html: string, finalUrl: string): ParsedWebPage | null {
  const stateMatch = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*(?:<\/script>|;\s*(?:window\.|var\s|let\s|const\s))/i)
  if (stateMatch?.[1]) {
    try {
      const safeJson = stateMatch[1].replace(/:\s*undefined\b/g, ':null')
      const state = JSON.parse(safeJson) as {
        note?: {
          noteDetailMap?: Record<string, {
            note?: {
              title?: string
              desc?: string
              time?: number
              user?: { nickname?: string }
              tagList?: Array<{ name?: string }>
              imageList?: Array<{ urlDefault?: string; url?: string; infoList?: Array<{ url?: string }> }>
            }
          }>
        }
      }
      const detailMap = state.note?.noteDetailMap
      const firstEntry = detailMap ? Object.values(detailMap).find(e => e?.note) : undefined
      const note = firstEntry?.note
      if (note && (note.title || note.desc || (note.imageList && note.imageList.length > 0))) {
        const images: string[] = []
        for (const img of note.imageList ?? []) {
          const u = img.urlDefault || img.infoList?.[0]?.url || img.url
          if (u) {
            const abs = resolveImageUrl(u.replace(/^http:\/\//i, 'https://'), finalUrl)
            if (abs && !images.includes(abs)) images.push(abs)
          }
        }
        const tags = (note.tagList ?? []).map(t => t.name?.trim()).filter((x): x is string => Boolean(x))
        const title = (note.title || '').trim() || (note.desc || '').split(/\n/)[0]?.slice(0, 40) || '小红书笔记'
        const desc = (note.desc || '').trim()
        const publishedAt = note.time ? new Date(note.time).toISOString().slice(0, 10) : undefined
        return {
          title,
          author: note.user?.nickname?.trim() || '小红书博主',
          markdown: [
            `# ${title}`,
            '',
            desc,
            tags.length ? `\n标签：${tags.map(t => `#${t}`).join(' ')}` : '',
          ].filter(Boolean).join('\n'),
          images,
          tags,
          publishedAt,
          canonicalUrl: finalUrl,
          sourceEngine: 'l1-direct',
        }
      }
    } catch {
      // Fall through to og: meta fallback
    }
  }

  const ogTitle = extractMeta(html, 'og:title').replace(/\s*[-–|]\s*小红书\s*$/, '').trim()
  const ogDesc = extractMeta(html, 'og:description') || extractMeta(html, 'description')
  const ogImg = resolveImageUrl(extractMeta(html, 'og:image'), finalUrl)
  if (ogTitle || ogDesc || ogImg) {
    return {
      title: ogTitle || '小红书笔记',
      author: extractMeta(html, 'author') || '小红书博主',
      markdown: [ogTitle ? `# ${ogTitle}` : '', ogDesc].filter(Boolean).join('\n\n'),
      images: ogImg ? [ogImg] : [],
      tags: [],
      canonicalUrl: finalUrl,
      sourceEngine: 'l1-direct',
    }
  }
  return null
}

/**
 * 知乎 L1 专属解析：解析 <script id="js-initialData"> 中的专栏文章或问答回答
 */
export function parseZhihuHtml(html: string, finalUrl: string): ParsedWebPage | null {
  const initMatch = html.match(/<script[^>]+id=["']js-initialData["'][^>]*>([\s\S]*?)<\/script>/i)
  if (initMatch?.[1]) {
    try {
      const data = JSON.parse(initMatch[1]) as {
        initialState?: {
          entities?: {
            articles?: Record<string, {
              title?: string
              content?: string
              created?: number
              author?: { name?: string }
            }>
            answers?: Record<string, {
              content?: string
              createdTime?: number
              author?: { name?: string }
              question?: { title?: string }
            }>
            questions?: Record<string, { title?: string; detail?: string }>
          }
        }
      }
      const entities = data.initialState?.entities
      const article = entities?.articles ? Object.values(entities.articles)[0] : undefined
      if (article?.content) {
        const parsed = htmlToReadableMarkdown(article.content, finalUrl)
        return {
          title: article.title?.trim() || parsed.title || '知乎专栏文章',
          author: article.author?.name?.trim() || '知乎作者',
          markdown: parsed.markdown,
          images: parsed.images,
          tags: [],
          publishedAt: article.created ? new Date(article.created * 1000).toISOString().slice(0, 10) : undefined,
          canonicalUrl: finalUrl,
          sourceEngine: 'l1-direct',
        }
      }
      const answer = entities?.answers ? Object.values(entities.answers)[0] : undefined
      const question = entities?.questions ? Object.values(entities.questions)[0] : undefined
      if (answer?.content) {
        const parsed = htmlToReadableMarkdown(answer.content, finalUrl)
        const title = answer.question?.title?.trim() || question?.title?.trim() || parsed.title || '知乎回答'
        return {
          title,
          author: answer.author?.name?.trim() || '知乎答主',
          markdown: parsed.markdown,
          images: parsed.images,
          tags: [],
          publishedAt: answer.createdTime ? new Date(answer.createdTime * 1000).toISOString().slice(0, 10) : undefined,
          canonicalUrl: finalUrl,
          sourceEngine: 'l1-direct',
        }
      }
    } catch {
      // Fall through
    }
  }
  return null
}

/**
 * 微信公众号 L1 专属解析
 */
function parseWechatArticleHtml(html: string, finalUrl: string): ParsedWebPage | null {
  if (!/mp\.weixin\.qq\.com/i.test(finalUrl)) return null
  const titleMatch = html.match(/<h1[^>]+id=["']activity-name["'][^>]*>([\s\S]*?)<\/h1>/i)
  const authorMatch = html.match(/<a[^>]+id=["']js_name["'][^>]*>([\s\S]*?)<\/a>/i)
  const contentMatch = html.match(/<div[^>]+id=["']js_content["'][^>]*>([\s\S]*?)<\/div>/i)
  if (!contentMatch?.[1]) return null
  const parsed = htmlToReadableMarkdown(contentMatch[1], finalUrl)
  const title = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')).trim()
    : (extractMeta(html, 'og:title') || parsed.title || '微信公众号文章')
  const author = authorMatch?.[1]
    ? decodeHtmlEntities(authorMatch[1].replace(/<[^>]+>/g, '')).trim()
    : '微信公众号'
  return {
    title,
    author,
    markdown: parsed.markdown,
    images: parsed.images,
    tags: [],
    canonicalUrl: finalUrl,
    sourceEngine: 'l1-direct',
  }
}

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((x): x is string => Boolean(x))
  return candidates.find(p => fs.existsSync(p)) ?? null
}

export class WebArticleCollector {
  private readonly config: VideoKbConfig
  private readonly getOptions?: () => WebCollectorOptions

  constructor(config: VideoKbConfig, getOptions?: () => WebCollectorOptions) {
    this.config = config
    this.getOptions = getOptions
  }

  async collect(req: CollectRequest): Promise<CollectedMediaItem[]> {
    const rawUrl = extractFirstHttpUrl(req.url ?? '')
    if (!rawUrl) {
      fail('INVALID_INPUT', '请提供有效的网页链接（支持小红书、知乎、微信公众号或任意 http/https 网址）')
    }
    const platform = detectPlatformFromUrl(rawUrl, req.platform === 'douyin' || req.platform === 'bilibili' ? 'web' : req.platform)
    const opts = this.getOptions?.() ?? {}

    // Special fast-path: GitHub repository root URL → GitHub REST API + README
    let parsed: ParsedWebPage | null = await this.tryGithubRepoFastPath(rawUrl)

    // L1: Direct fetch + site-specific structured extraction
    if (!parsed) {
      parsed = await this.tryL1DirectFetch(rawUrl, platform, opts)
    }

    // L2: Jina Reader fallback when L1 failed or returned thin/blocked content
    const l1TextLen = parsed?.markdown.replace(/\s+/g, '').length ?? 0
    const isRichXhsImageNote = platform === 'xiaohongshu' && (parsed?.images.length ?? 0) >= 2
    const needsFallback = !parsed || (l1TextLen < 120 && !isRichXhsImageNote)

    if (needsFallback && opts.enableJinaFallback !== false) {
      const jinaParsed = await this.tryL2JinaReader(parsed?.canonicalUrl || rawUrl, opts)
      if (jinaParsed && jinaParsed.markdown.replace(/\s+/g, '').length > l1TextLen) {
        parsed = {
          ...jinaParsed,
          images: [...new Set([...(parsed?.images ?? []), ...jinaParsed.images])],
          tags: parsed?.tags?.length ? parsed.tags : jinaParsed.tags,
          author: parsed?.author && parsed.author !== '网页来源' ? parsed.author : jinaParsed.author,
        }
      }
    }

    // L3: Local Headless Chrome DOM render fallback
    const curTextLen = parsed?.markdown.replace(/\s+/g, '').length ?? 0
    if ((!parsed || (curTextLen < 100 && (parsed.images.length === 0))) && opts.enableChromeFallback !== false) {
      const chromeParsed = await this.tryL3HeadlessChrome(parsed?.canonicalUrl || rawUrl, platform)
      if (chromeParsed && chromeParsed.markdown.replace(/\s+/g, '').length > curTextLen) {
        parsed = {
          ...chromeParsed,
          images: [...new Set([...(parsed?.images ?? []), ...chromeParsed.images])],
        }
      }
    }

    if (!parsed || (parsed.markdown.replace(/\s+/g, '').length < 15 && parsed.images.length === 0)) {
      fail(
        'COLLECT_FAILED',
        `未能从该链接提取到有效正文或图片（可能触发了站点登录墙或反爬限制）。可在「⚙ 配置 → 高级网页采集」填入对应站点的 Cookie，或直接截图上传解析。`,
      )
    }

    const externalId = `${platform}-${crypto.createHash('sha1').update(parsed.canonicalUrl).digest('hex').slice(0, 12)}`
    const mediaDir = path.join(this.config.mediaRoot, platform, externalId)
    const localImages = await this.downloadImagesLocally(parsed.images.slice(0, 12), mediaDir, parsed.canonicalUrl, platform, opts)

    let hostAuthor = parsed.author
    if (!hostAuthor) {
      try {
        hostAuthor = new URL(parsed.canonicalUrl).hostname.replace(/^www\./, '')
      } catch {
        hostAuthor = '网页来源'
      }
    }
    const accountName = req.accountName?.trim() || hostAuthor

    return [{
      platform,
      externalVideoId: externalId,
      accountExternalId: `${platform}-${crypto.createHash('sha1').update(accountName).digest('hex').slice(0, 10)}`,
      accountName,
      accountProfileUrl: parsed.canonicalUrl,
      title: parsed.title || '网页知识笔记',
      description: parsed.markdown.slice(0, 320),
      pinnedComments: parsed.tags.length ? `标签：${parsed.tags.join(' ')}` : '',
      sourceUrl: parsed.canonicalUrl,
      publishedAt: parsed.publishedAt || new Date().toISOString().slice(0, 10),
      durationSec: 0,
      captureMode: 'direct-url',
      usedFallbackScrcpy: false,
      localVideoPath: null,
      keyframes: localImages,
      prebuiltTranscript: parsed.markdown.slice(0, 28_000),
    }]
  }

  private async tryGithubRepoFastPath(rawUrl: string): Promise<ParsedWebPage | null> {
    const m = rawUrl.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/?(?:#.*|\?.*)?$/i)
    if (!m) return null
    const owner = m[1]!
    const repo = m[2]!.replace(/\.git$/i, '')
    try {
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'dsh-video-kb/1.0',
      }
      if (this.config.github.token) headers.Authorization = `Bearer ${this.config.github.token}`
      const [metaRes, readmeRes] = await Promise.all([
        fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers, signal: AbortSignal.timeout(8000) }),
        fetch(`https://api.github.com/repos/${owner}/${repo}/readme`, {
          headers: { ...headers, Accept: 'application/vnd.github.raw+json' },
          signal: AbortSignal.timeout(8000),
        }),
      ])
      if (!metaRes.ok) return null
      const meta = await metaRes.json() as {
        full_name?: string
        description?: string
        stargazers_count?: number
        language?: string
        topics?: string[]
        html_url?: string
      }
      const readme = readmeRes.ok ? await readmeRes.text() : ''
      const markdown = [
        `# ${meta.full_name || `${owner}/${repo}`}`,
        meta.description ? `> ${meta.description}` : '',
        `- GitHub: ${meta.html_url || rawUrl}`,
        meta.stargazers_count ? `- Stars: ${meta.stargazers_count}${meta.language ? ` · Language: ${meta.language}` : ''}` : '',
        '',
        readme.slice(0, 24_000),
      ].filter(Boolean).join('\n')
      return {
        title: `${meta.full_name || `${owner}/${repo}`} 开源项目解析`,
        author: owner,
        markdown,
        images: [],
        tags: (meta.topics ?? []).slice(0, 6),
        canonicalUrl: meta.html_url || rawUrl,
        sourceEngine: 'l1-direct',
      }
    } catch {
      return null
    }
  }

  private async tryL1DirectFetch(
    rawUrl: string,
    platform: Platform,
    opts: WebCollectorOptions,
  ): Promise<ParsedWebPage | null> {
    try {
      const headers: Record<string, string> = {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      }
      if (platform === 'xiaohongshu' && opts.xiaohongshuCookie) {
        headers.Cookie = opts.xiaohongshuCookie
      } else if (platform === 'zhihu' && opts.zhihuCookie) {
        headers.Cookie = opts.zhihuCookie
      }

      const resp = await fetch(rawUrl, {
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(12_000),
      })
      if (!resp.ok) return null
      const finalUrl = resp.url || rawUrl
      const contentType = resp.headers.get('content-type') || ''
      if (!/text\/html|text\/plain|application\/xhtml|text\/markdown/i.test(contentType) && contentType !== '') {
        return null
      }
      const html = await resp.text()
      if (!html || html.length < 40) return null

      if (/text\/(?:plain|markdown)/i.test(contentType)) {
        return {
          title: path.basename(new URL(finalUrl).pathname) || '纯文本网页',
          author: new URL(finalUrl).hostname.replace(/^www\./, ''),
          markdown: html.trim(),
          images: [],
          tags: [],
          canonicalUrl: finalUrl,
          sourceEngine: 'l1-direct',
        }
      }

      if (platform === 'xiaohongshu') {
        const xhs = parseXiaohongshuHtml(html, finalUrl)
        if (xhs) return xhs
      }
      if (platform === 'zhihu') {
        const zh = parseZhihuHtml(html, finalUrl)
        if (zh) return zh
      }
      const wx = parseWechatArticleHtml(html, finalUrl)
      if (wx) return wx

      const general = htmlToReadableMarkdown(html, finalUrl)
      return {
        title: general.title || new URL(finalUrl).hostname.replace(/^www\./, ''),
        author: general.author || new URL(finalUrl).hostname.replace(/^www\./, ''),
        markdown: general.markdown,
        images: general.images,
        tags: [],
        canonicalUrl: finalUrl,
        sourceEngine: 'l1-direct',
      }
    } catch {
      return null
    }
  }

  private async tryL2JinaReader(targetUrl: string, opts: WebCollectorOptions): Promise<ParsedWebPage | null> {
    try {
      const base = (opts.jinaBaseUrl || 'https://r.jina.ai').replace(/\/+$/, '')
      const jinaUrl = `${base}/${targetUrl}`
      const headers: Record<string, string> = {
        Accept: 'text/plain',
        'User-Agent': BROWSER_UA,
      }
      if (opts.jinaApiKey) {
        headers.Authorization = `Bearer ${opts.jinaApiKey}`
      }
      const resp = await fetch(jinaUrl, {
        headers,
        signal: AbortSignal.timeout(16_000),
      })
      if (!resp.ok) return null
      const text = (await resp.text()).trim()
      if (!text || text.length < 40) return null

      const titleMatch = text.match(/^Title:\s*(.+)$/m)
      const contentSplit = text.split(/^Markdown Content:\s*$/m)
      const markdown = (contentSplit.length > 1 ? contentSplit.slice(1).join('\n') : text).trim()
      const images: string[] = []
      const seen = new Set<string>()
      for (const m of markdown.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)) {
        const abs = resolveImageUrl(m[1]!, targetUrl)
        if (abs && !seen.has(abs)) {
          seen.add(abs)
          images.push(abs)
        }
      }
      return {
        title: titleMatch?.[1]?.trim() || new URL(targetUrl).hostname.replace(/^www\./, ''),
        author: new URL(targetUrl).hostname.replace(/^www\./, ''),
        markdown,
        images,
        tags: [],
        canonicalUrl: targetUrl,
        sourceEngine: 'l2-jina',
      }
    } catch {
      return null
    }
  }

  private async tryL3HeadlessChrome(targetUrl: string, platform: Platform): Promise<ParsedWebPage | null> {
    const chrome = findChromeBinary()
    if (!chrome) return null
    try {
      const { stdout } = await execFileAsync(
        chrome,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-sandbox',
          '--virtual-time-budget=8000',
          '--dump-dom',
          targetUrl,
        ],
        { timeout: 18_000, maxBuffer: 12 * 1024 * 1024, env: buildChildProcessEnv() },
      )
      if (!stdout || stdout.length < 100) return null
      if (platform === 'xiaohongshu') {
        const xhs = parseXiaohongshuHtml(stdout, targetUrl)
        if (xhs) return { ...xhs, sourceEngine: 'l3-chrome' }
      }
      if (platform === 'zhihu') {
        const zh = parseZhihuHtml(stdout, targetUrl)
        if (zh) return { ...zh, sourceEngine: 'l3-chrome' }
      }
      const general = htmlToReadableMarkdown(stdout, targetUrl)
      return {
        title: general.title || new URL(targetUrl).hostname.replace(/^www\./, ''),
        author: general.author || new URL(targetUrl).hostname.replace(/^www\./, ''),
        markdown: general.markdown,
        images: general.images,
        tags: [],
        canonicalUrl: targetUrl,
        sourceEngine: 'l3-chrome',
      }
    } catch {
      return null
    }
  }

  private async downloadImagesLocally(
    urls: string[],
    targetDir: string,
    refererUrl: string,
    platform: Platform,
    opts: WebCollectorOptions,
  ): Promise<string[]> {
    if (urls.length === 0) return []
    fs.mkdirSync(targetDir, { recursive: true })
    const saved: string[] = []
    for (let i = 0; i < urls.length; i++) {
      const imgUrl = urls[i]!
      try {
        const headers: Record<string, string> = {
          'User-Agent': BROWSER_UA,
          Referer: refererUrl,
        }
        if (platform === 'xiaohongshu' && opts.xiaohongshuCookie) headers.Cookie = opts.xiaohongshuCookie
        if (platform === 'zhihu' && opts.zhihuCookie) headers.Cookie = opts.zhihuCookie

        const resp = await fetch(imgUrl, {
          headers,
          redirect: 'follow',
          signal: AbortSignal.timeout(8000),
        })
        if (!resp.ok) continue
        const ct = (resp.headers.get('content-type') || '').toLowerCase()
        if (ct && !ct.includes('image/')) continue
        const buf = Buffer.from(await resp.arrayBuffer())
        if (buf.length < 2_500 || buf.length > 12 * 1024 * 1024) continue
        const ext = ct.includes('png') ? '.png' : ct.includes('webp') ? '.webp' : '.jpg'
        const outPath = path.join(targetDir, `img-${String(saved.length + 1).padStart(2, '0')}${ext}`)
        fs.writeFileSync(outPath, buf)
        saved.push(outPath)
      } catch {
        // Ignore single broken image
      }
    }
    return saved
  }
}
