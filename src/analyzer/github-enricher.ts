import type { GitHubRepoInfo, VideoKbConfig } from '../shared/types.ts'

const GITHUB_URL_RE = /(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/gi
const URL_RE = /https?:\/\/[^\s"'<>()[\]，。；！？]+/gi

const IGNORED_OWNERS = new Set([
  'features', 'topics', 'explore', 'marketplace', 'pricing', 'enterprise',
  'orgs', 'settings', 'notifications', 'pulls', 'issues', 'login', 'signup',
])

export function normalizeGithubRepo(raw: string): string | null {
  const trimmed = raw.trim()
  const urlMatch = trimmed.match(/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i)
  const candidate = urlMatch ? `${urlMatch[1]}/${urlMatch[2]}` : trimmed
  const pairMatch = candidate.match(/^([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9][A-Za-z0-9_.-]*)$/)
  if (!pairMatch) return null
  const owner = pairMatch[1]!.toLowerCase()
  const repo = pairMatch[2]!.replace(/\.git$/i, '').replace(/[.,;!?]+$/, '').toLowerCase()
  if (!owner || !repo || IGNORED_OWNERS.has(owner) || owner.includes('.')) return null
  return `${owner}/${repo}`
}

export function extractGithubReposFromText(text: string): string[] {
  const repos = new Set<string>()
  let m: RegExpExecArray | null
  GITHUB_URL_RE.lastIndex = 0
  while ((m = GITHUB_URL_RE.exec(text)) !== null) {
    const normalized = normalizeGithubRepo(`${m[1]}/${m[2]}`)
    if (normalized) repos.add(normalized)
  }

  // Strip full github.com URLs before matching contextual "仓库：owner/repo" patterns
  const withoutGithubUrls = text.replace(GITHUB_URL_RE, ' ')
  const contextualRe = /(?:github|仓库|开源项目|repo)[^\nA-Za-z0-9]{0,12}([A-Za-z0-9][A-Za-z0-9_-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)/gi
  while ((m = contextualRe.exec(withoutGithubUrls)) !== null) {
    const normalized = normalizeGithubRepo(m[1] ?? '')
    if (normalized) repos.add(normalized)
  }
  return [...repos]
}

export function extractResourceUrlsFromText(text: string): string[] {
  const urls = new Set<string>()
  let m: RegExpExecArray | null
  URL_RE.lastIndex = 0
  while ((m = URL_RE.exec(text)) !== null) {
    const cleaned = m[0].replace(/[.,;!?)]+$/, '')
    if (/douyin\.com|iesdouyin\.com|bilibili\.com\/video|b23\.tv/i.test(cleaned)) continue
    urls.add(cleaned)
  }
  return [...urls]
}

export interface IGitHubEnricher {
  fetchRepoInfo(repoFullName: string): Promise<GitHubRepoInfo | null>
  searchRepos?(query: string, limit?: number): Promise<GitHubRepoInfo[]>
}

export class GitHubApiEnricher implements IGitHubEnricher {
  private readonly enrichOnline: boolean
  private readonly token?: string
  private readonly apiBaseUrl: string
  private readonly cache = new Map<string, GitHubRepoInfo | null>()

  constructor(config: VideoKbConfig['github']) {
    this.enrichOnline = config.enrichOnline
    this.token = config.token
    this.apiBaseUrl = config.apiBaseUrl.replace(/\/+$/, '')
  }

  async fetchRepoInfo(repoFullName: string): Promise<GitHubRepoInfo | null> {
    const normalized = normalizeGithubRepo(repoFullName)
    if (!normalized) return null
    if (this.cache.has(normalized)) return this.cache.get(normalized) ?? null
    if (!this.enrichOnline) return null

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'dsh-video-kb/0.1.0',
    }
    if (this.token) headers.Authorization = `Bearer ${this.token}`

    try {
      const resp = await fetch(`${this.apiBaseUrl}/repos/${normalized}`, {
        headers,
        signal: AbortSignal.timeout(8_000),
      })
      if (!resp.ok) {
        this.cache.set(normalized, null)
        return null
      }
      const data = await resp.json() as {
        full_name?: string
        html_url?: string
        description?: string | null
        language?: string | null
        stargazers_count?: number
        topics?: string[]
      }
      const info: GitHubRepoInfo = {
        fullName: (data.full_name ?? normalized).toLowerCase(),
        htmlUrl: data.html_url ?? `https://github.com/${normalized}`,
        description: data.description ?? '',
        language: data.language ?? '',
        stars: Number(data.stargazers_count ?? 0),
        topics: Array.isArray(data.topics) ? data.topics : [],
      }
      this.cache.set(normalized, info)
      return info
    } catch {
      this.cache.set(normalized, null)
      return null
    }
  }

  async searchRepos(query: string, limit = 2): Promise<GitHubRepoInfo[]> {
    const q = query.trim()
    if (!q || !this.enrichOnline) return []
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'dsh-video-kb/0.1.0',
    }
    if (this.token) headers.Authorization = `Bearer ${this.token}`

    try {
      const url = `${this.apiBaseUrl}/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${Math.min(Math.max(limit, 1), 5)}`
      const resp = await fetch(url, { headers, signal: AbortSignal.timeout(7_000) })
      if (!resp.ok) return []
      const data = await resp.json() as {
        items?: Array<{
          full_name?: string
          html_url?: string
          description?: string | null
          language?: string | null
          stargazers_count?: number
          topics?: string[]
        }>
      }
      const items = Array.isArray(data.items) ? data.items : []
      return items
        .filter(it => it.full_name && Number(it.stargazers_count ?? 0) >= 20)
        .map(it => {
          const fullName = String(it.full_name).toLowerCase()
          const info: GitHubRepoInfo = {
            fullName,
            htmlUrl: it.html_url || `https://github.com/${fullName}`,
            description: it.description ?? '',
            language: it.language ?? '',
            stars: Number(it.stargazers_count ?? 0),
            topics: Array.isArray(it.topics) ? it.topics : [],
          }
          this.cache.set(fullName, info)
          return info
        })
    } catch {
      return []
    }
  }
}
