import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildChildProcessEnv } from '../shared/env.ts'
import { fail } from '../shared/errors.ts'
import type { AsrProvider, AsrSegment, AsrTranscriptResult, VideoKbConfig } from '../shared/types.ts'

const execFileAsync = promisify(execFile)

export class LocalCliAsrProvider implements AsrProvider {
  readonly name: string
  private readonly command: string
  private readonly model: string
  private readonly kind: 'local-whisper' | 'local-funasr'

  constructor(kind: 'local-whisper' | 'local-funasr', model: string, command?: string) {
    this.kind = kind
    this.name = kind
    this.model = model
    this.command = command ?? (kind === 'local-whisper' ? 'faster-whisper' : 'funasr')
  }

  async transcribe(audioPath: string): Promise<string> {
    if (!fs.existsSync(audioPath)) {
      fail('ASR_FAILED', `音频文件不存在：${audioPath}`)
    }
    const outDir = path.dirname(audioPath)
    const args = this.kind === 'local-whisper'
      ? [audioPath, '--model', this.model, '--output_format', 'txt', '--output_dir', outDir]
      : ['--input', audioPath, '--model', this.model]
    try {
      const { stdout } = await execFileAsync(this.command, args, {
        timeout: 2_400_000,
        env: buildChildProcessEnv(),
      })
      const txtFile = path.join(outDir, `${path.basename(audioPath, path.extname(audioPath))}.txt`)
      if (fs.existsSync(txtFile)) {
        return fs.readFileSync(txtFile, 'utf8').trim()
      }
      return stdout.trim()
    } catch (cause) {
      fail('ASR_FAILED', `本地 ASR (${this.name}) 转写失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }
}

export class CloudOpenAiAsrProvider implements AsrProvider {
  readonly name = 'cloud-openai'
  private readonly apiBaseUrl: string
  private readonly apiKey: string
  private readonly model: string

  constructor(options: { apiBaseUrl?: string; apiKey?: string; model?: string }) {
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
    this.apiKey = options.apiKey ?? ''
    this.model = options.model ?? 'whisper-1'
  }

  async transcribe(audioPath: string): Promise<string> {
    const res = await this.transcribeWithSegments(audioPath)
    return res.text
  }

  async transcribeWithSegments(audioPath: string): Promise<AsrTranscriptResult> {
    if (!this.apiKey && /api\.openai\.com/i.test(this.apiBaseUrl)) {
      fail('CONFIG_ERROR', 'OpenAI 官方 ASR 需要配置 apiKey（自建远程服务器可留空）')
    }
    const buf = fs.readFileSync(audioPath)
    const headers: Record<string, string> = {}
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`

    const sendRequest = async (verbose: boolean) => {
      const form = new FormData()
      form.append('model', this.model)
      form.append('language', 'zh')
      form.append('prompt', '以下是普通话简体中文的口播内容，请使用简体中文和标准中文标点符号（逗号、句号、问号）输出。')
      if (verbose) form.append('response_format', 'verbose_json')
      form.append('file', new Blob([buf], { type: 'audio/wav' }), path.basename(audioPath))
      return fetch(`${this.apiBaseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers,
        body: form,
        signal: AbortSignal.timeout(2_400_000),
      })
    }

    let resp = await sendRequest(true)
    // Auto-pull model once for speaches / faster-whisper-server when model is not installed yet
    if (resp.status === 404) {
      const errText = await resp.text()
      if (/not installed/i.test(errText)) {
        const pullResp = await fetch(`${this.apiBaseUrl}/models/${encodeURIComponent(this.model)}`, {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(300_000),
        })
        if (pullResp.ok) {
          resp = await sendRequest(true)
        } else {
          fail('ASR_FAILED', `远程 ASR 自动下载模型 ${this.model} 失败 (${pullResp.status})：${await pullResp.text()}`)
        }
      } else {
        fail('ASR_FAILED', `云端/远程 ASR 请求失败 (404)：${errText}`)
      }
    }
    if (!resp.ok) {
      // Some endpoints do not support verbose_json; retry plain json once
      resp = await sendRequest(false)
    }
    if (!resp.ok) {
      fail('ASR_FAILED', `云端/远程 ASR 请求失败 (${resp.status})：${await resp.text()}`)
    }
    const data = await resp.json() as {
      text?: string
      segments?: Array<{ start?: number; end?: number; text?: string }>
    }
    const segments: AsrSegment[] = Array.isArray(data.segments)
      ? data.segments
        .filter(s => typeof s.text === 'string' && s.text.trim().length > 0)
        .map(s => ({
          start: Number(s.start ?? 0),
          end: Number(s.end ?? 0),
          text: String(s.text).trim(),
        }))
      : []
    const text = (data.text ?? segments.map(s => s.text).join(' ')).trim()
    return { text, segments }
  }
}

export class MockAsrProvider implements AsrProvider {
  readonly name = 'mock'
  private readonly fixedText?: string

  constructor(fixedText?: string) {
    this.fixedText = fixedText
  }

  async transcribe(audioPath: string): Promise<string> {
    return this.fixedText ?? `[mock transcript for ${path.basename(audioPath)}]`
  }
}

export function createAsrProvider(config: VideoKbConfig['asr']): AsrProvider {
  switch (config.provider) {
    case 'cloud-openai':
      return new CloudOpenAiAsrProvider(config)
    case 'local-funasr':
      return new LocalCliAsrProvider('local-funasr', config.model, config.command)
    case 'mock':
      return new MockAsrProvider()
    case 'local-whisper':
    default:
      return new LocalCliAsrProvider('local-whisper', config.model, config.command)
  }
}
