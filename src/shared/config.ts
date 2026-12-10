import os from 'node:os'
import path from 'node:path'
import type { CaptureMode, VideoKbConfig } from './types.ts'

export const DEFAULT_CATEGORIES = [
  { id: 'ai-agent', name: 'AI 与 Agent', description: '大模型、Agent 框架、MCP、自动化工作流', keepVideoByDefault: false },
  { id: 'dev-tools', name: '开发工具与开源项目', description: 'CLI、IDE 插件、效率工具、GitHub 热门项目', keepVideoByDefault: false },
  { id: 'mobile-automation', name: '手机与硬件自动化', description: 'ADB、scrcpy、ESP32、GUI Agent、RPA', keepVideoByDefault: false },
  { id: 'multimedia', name: '音视频与多模态', description: 'ASR、TTS、视频生成、ComfyUI、剪辑', keepVideoByDefault: false },
  { id: 'engineering', name: '系统架构与工程实践', description: '后端、前端、数据库、性能优化、测试', keepVideoByDefault: false },
  { id: 'other', name: '其他知识', description: '未归类的泛科技与效率内容', keepVideoByDefault: false },
] as const

export function resolveConfig(raw?: Partial<VideoKbConfig> & Record<string, unknown>): VideoKbConfig {
  const dataRoot =
    (typeof raw?.dataRoot === 'string' && raw.dataRoot.trim() !== '' ? raw.dataRoot : undefined)
    ?? process.env.VKB_DATA_ROOT
    ?? path.join(os.homedir(), '.dsh', 'video-kb')

  const vaultRoot =
    (typeof raw?.vaultRoot === 'string' && raw.vaultRoot.trim() !== '' ? raw.vaultRoot : undefined)
    ?? process.env.VKB_VAULT_ROOT
    ?? path.join(dataRoot, 'vault')

  const mediaRoot =
    (typeof raw?.mediaRoot === 'string' && raw.mediaRoot.trim() !== '' ? raw.mediaRoot : undefined)
    ?? process.env.VKB_MEDIA_ROOT
    ?? path.join(dataRoot, 'media')

  const dbPath =
    (typeof raw?.dbPath === 'string' && raw.dbPath.trim() !== '' ? raw.dbPath : undefined)
    ?? process.env.VKB_DB_PATH
    ?? path.join(dataRoot, 'video-kb.sqlite')

  const defaultCaptureMode = (raw?.defaultCaptureMode
    ?? (process.env.VKB_CAPTURE_MODE as CaptureMode | undefined)
    ?? 'hybrid')

  return {
    dataRoot,
    vaultRoot,
    mediaRoot,
    dbPath,
    defaultCaptureMode,
    keepVideoByDefault: raw?.keepVideoByDefault ?? false,
    android: {
      adbPath: raw?.android?.adbPath ?? process.env.VKB_ADB_PATH ?? 'adb',
      scrcpyPath: raw?.android?.scrcpyPath ?? process.env.VKB_SCRCPY_PATH ?? 'scrcpy',
      deviceSerial: raw?.android?.deviceSerial ?? process.env.VKB_ANDROID_SERIAL,
      defaultRecordSec: raw?.android?.defaultRecordSec ?? 900,
    },
    media: {
      ffmpegPath: raw?.media?.ffmpegPath ?? process.env.VKB_FFMPEG_PATH ?? 'ffmpeg',
      ytDlpPath: raw?.media?.ytDlpPath ?? process.env.VKB_YTDLP_PATH ?? 'yt-dlp',
      maxKeyframes: raw?.media?.maxKeyframes ?? 8,
      visualMaxKeyframes: raw?.media?.visualMaxKeyframes ?? 24,
    },
    asr: {
      provider: raw?.asr?.provider ?? (process.env.VKB_ASR_PROVIDER as VideoKbConfig['asr']['provider'] | undefined) ?? 'local-whisper',
      command: raw?.asr?.command ?? process.env.VKB_ASR_COMMAND,
      model: raw?.asr?.model ?? process.env.VKB_ASR_MODEL ?? 'small',
      apiBaseUrl: raw?.asr?.apiBaseUrl ?? process.env.VKB_ASR_API_BASE,
      apiKey: raw?.asr?.apiKey ?? process.env.VKB_ASR_API_KEY ?? process.env.OPENAI_API_KEY,
    },
    llm: {
      provider: raw?.llm?.provider ?? (process.env.VKB_LLM_PROVIDER as VideoKbConfig['llm']['provider'] | undefined) ?? 'dsh',
      model: raw?.llm?.model ?? process.env.VKB_LLM_MODEL ?? 'deepseek-chat',
      apiBaseUrl: raw?.llm?.apiBaseUrl ?? process.env.VKB_LLM_API_BASE,
      apiKey: raw?.llm?.apiKey ?? process.env.VKB_LLM_API_KEY ?? process.env.OPENAI_API_KEY,
    },
    embedding: {
      provider: raw?.embedding?.provider ?? (process.env.VKB_EMBEDDING_PROVIDER as VideoKbConfig['embedding']['provider'] | undefined) ?? 'local-hash',
      model: raw?.embedding?.model ?? process.env.VKB_EMBEDDING_MODEL ?? 'text-embedding-3-small',
      dimensions: raw?.embedding?.dimensions ?? 256,
      apiBaseUrl: raw?.embedding?.apiBaseUrl ?? process.env.VKB_EMBEDDING_API_BASE,
      apiKey: raw?.embedding?.apiKey ?? process.env.VKB_EMBEDDING_API_KEY ?? process.env.OPENAI_API_KEY,
    },
    github: {
      enrichOnline: raw?.github?.enrichOnline ?? (process.env.VKB_GITHUB_ENRICH !== '0'),
      token: raw?.github?.token ?? process.env.GITHUB_TOKEN,
      apiBaseUrl: raw?.github?.apiBaseUrl ?? 'https://api.github.com',
    },
    sqliteVecExtensionPath: raw?.sqliteVecExtensionPath ?? process.env.VKB_SQLITE_VEC_PATH,
    port: raw?.port ?? Number(process.env.VKB_PORT ?? 4318),
  }
}
