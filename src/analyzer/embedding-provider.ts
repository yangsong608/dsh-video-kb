import { fail } from '../shared/errors.ts'
import type { EmbeddingProvider, VideoKbConfig } from '../shared/types.ts'

function fnv1a32(str: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

export class LocalHashEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'local-hash'
  readonly dimensions: number

  constructor(dimensions = 256) {
    this.dimensions = Math.max(dimensions, 32)
  }

  async embed(text: string): Promise<Float32Array> {
    const vec = new Float32Array(this.dimensions)
    const clean = text.toLowerCase().replace(/\s+/g, ' ').trim()
    if (!clean) return vec

    const features: string[] = []
    const words = clean.match(/[a-z0-9_/-]{2,}/g) ?? []
    for (const w of words) features.push(`w:${w}`)

    const cjkChars = clean.match(/[\u4e00-\u9fff]/g) ?? []
    for (let i = 0; i < cjkChars.length; i++) {
      features.push(`c1:${cjkChars[i]}`)
      if (i + 1 < cjkChars.length) {
        features.push(`c2:${cjkChars[i]}${cjkChars[i + 1]}`)
      }
    }

    for (const f of features) {
      const h = fnv1a32(f)
      const idx = h % this.dimensions
      const sign = (h & 1) === 0 ? 1 : -1
      vec[idx] = (vec[idx] ?? 0) + sign
    }

    let norm = 0
    for (let i = 0; i < vec.length; i++) {
      const v = vec[i] ?? 0
      norm += v * v
    }
    norm = Math.sqrt(norm)
    if (norm > 0) {
      for (let i = 0; i < vec.length; i++) {
        vec[i] = (vec[i] ?? 0) / norm
      }
    }
    return vec
  }
}

export class OpenAiCompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly name: string
  readonly dimensions: number
  private readonly apiBaseUrl: string
  private readonly apiKey: string
  private readonly model: string

  constructor(name: string, options: { apiBaseUrl?: string; apiKey?: string; model: string; dimensions: number }) {
    this.name = name
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
    this.apiKey = options.apiKey ?? ''
    this.model = options.model
    this.dimensions = options.dimensions
  }

  async embed(text: string): Promise<Float32Array> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`

    const resp = await fetch(`${this.apiBaseUrl}/embeddings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: this.model, input: text.slice(0, 8000) }),
      signal: AbortSignal.timeout(60_000),
    })
    if (!resp.ok) {
      fail('EMBEDDING_FAILED', `${this.name} Embedding 请求失败 (${resp.status})`)
    }
    const body = await resp.json() as { data?: Array<{ embedding?: number[] }> }
    const arr = body.data?.[0]?.embedding
    if (!Array.isArray(arr) || arr.length === 0) {
      fail('EMBEDDING_FAILED', `${this.name} 返回了空的向量数据`)
    }
    return new Float32Array(arr)
  }
}

export function createEmbeddingProvider(config: VideoKbConfig['embedding']): EmbeddingProvider {
  switch (config.provider) {
    case 'openai-compatible':
      return new OpenAiCompatibleEmbeddingProvider('openai-compatible', config)
    case 'ollama':
      return new OpenAiCompatibleEmbeddingProvider('ollama', {
        apiBaseUrl: config.apiBaseUrl ?? 'http://127.0.0.1:11434/v1',
        apiKey: config.apiKey ?? 'ollama',
        model: config.model,
        dimensions: config.dimensions,
      })
    case 'local-hash':
    default:
      return new LocalHashEmbeddingProvider(config.dimensions)
  }
}
