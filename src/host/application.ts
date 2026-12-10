import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { createAsrProvider } from '../analyzer/asr-provider.ts'
import { AutoCurator } from '../analyzer/auto-curator.ts'
import { KnowledgeConsolidator } from '../analyzer/consolidator.ts'
import { DigestService } from '../analyzer/digest-service.ts'
import { DirectionResearcher } from '../analyzer/direction-researcher.ts'
import { createEmbeddingProvider } from '../analyzer/embedding-provider.ts'
import { EvergreenWikiBuilder } from '../analyzer/evergreen-wiki.ts'
import { GitHubApiEnricher, type IGitHubEnricher } from '../analyzer/github-enricher.ts'
import { LearningService } from '../analyzer/learning-service.ts'
import { SkillDistiller } from '../analyzer/skill-distiller.ts'
import { searchDuckDuckGoWeb, WebKnowledgeEnricher } from '../analyzer/web-enricher.ts'
import {
  createLlmProvider,
  createVisionLlmProvider,
  type DshAttachmentStoreLike,
  type DshLlmServiceLike,
  type DshModelSelection,
} from '../analyzer/llm-provider.ts'
import { AnalysisPipeline, type PipelineRunResult } from '../analyzer/pipeline.ts'
import { KnowledgeRagChat } from '../analyzer/rag-chat.ts'
import { AdbScrcpyAndroidDriver, type IAndroidDriver } from '../collector/android-driver.ts'
import { VideoCollector } from '../collector/collector.ts'
import { YtDlpFfmpegMediaDownloader, type IMediaDownloader } from '../collector/media-downloader.ts'
import { parseImportedNoteOrMindMap } from '../collector/mindmap-parser.ts'
import { detectPlatformFromUrl, WebArticleCollector } from '../collector/web-collector.ts'
import { KnowledgeSynthesizer } from '../exporter/knowledge-synthesizer.ts'
import { resolveConfig } from '../shared/config.ts'
import { buildChildProcessEnv, resolveBinaryPath } from '../shared/env.ts'
import { fail } from '../shared/errors.ts'
import type {
  AnalysisMode,
  AsrProvider,
  AutomationSettings,
  CaptureMode,
  CollectedMediaItem,
  CollectRequest,
  EmbeddingProvider,
  GraphChatMessage,
  GraphNodeType,
  LibraryStatus,
  LlmVisionProvider,
  RagChatRequest,
  RagChatResult,
  TopicKind,
  SynthesisRequest,
  SynthesisResult,
  VideoKbConfig,
} from '../shared/types.ts'
import { VideoKbDatabase } from '../storage/database.ts'
import { MarkdownSync } from '../storage/markdown-sync.ts'
import { VideoKbRepository } from '../storage/repository.ts'
import { RetentionManager } from '../storage/retention.ts'

const execFileAsync = promisify(execFile)

async function probeBinary(cmd: string, args: string[] = ['--version']): Promise<{ available: boolean; version: string }> {
  try {
    const resolved = resolveBinaryPath(cmd)
    const { stdout, stderr } = await execFileAsync(resolved, args, { timeout: 5000, env: buildChildProcessEnv() })
    const line = (stdout || stderr).trim().split(/\r?\n/)[0] ?? ''
    return { available: true, version: line.slice(0, 120) }
  } catch {
    return { available: false, version: '' }
  }
}

export interface ModelStageSettings {
  summaryModel: { provider: string; model: string } | null
  graphModel: { provider: string; model: string } | null
  visionProvider: 'follow-llm' | 'dsh' | 'openai-compatible' | 'ollama'
  visionDshModel: { provider: string; model: string } | null
  visionModel?: string
  visionApiBaseUrl?: string
  visionApiKey?: string
  defaultAnalysisMode: AnalysisMode
  visualMaxKeyframes: number
  asrProvider: VideoKbConfig['asr']['provider']
  asrModel?: string
  asrCommand?: string
  asrApiBaseUrl?: string
  asrApiKey?: string
  embeddingProvider: VideoKbConfig['embedding']['provider']
  embeddingModel?: string
  embeddingApiBaseUrl?: string
  embeddingApiKey?: string
  githubEnrichOnline?: boolean
  githubToken?: string
  xiaohongshuCookie?: string
  zhihuCookie?: string
  jinaApiKey?: string
}

export interface PublicModelStageSettings extends Omit<ModelStageSettings, 'asrApiKey' | 'embeddingApiKey' | 'githubToken' | 'visionApiKey' | 'xiaohongshuCookie' | 'zhihuCookie' | 'jinaApiKey'> {
  hasAsrApiKey: boolean
  hasEmbeddingApiKey: boolean
  hasGithubToken: boolean
  hasVisionApiKey: boolean
  hasXiaohongshuCookie: boolean
  hasZhihuCookie: boolean
  hasJinaApiKey: boolean
}

export interface DshModelGroup {
  id: string
  name: string
  models: Array<{ id: string; name: string; description?: string }>
}

export interface ApplicationOverrides {
  android?: IAndroidDriver
  downloader?: IMediaDownloader
  asr?: AsrProvider
  llm?: LlmVisionProvider
  visionLlm?: LlmVisionProvider
  embedding?: EmbeddingProvider
  github?: IGitHubEnricher
  dshLlm?: DshLlmServiceLike
  dshDefaultModel?: { currentSelection?(): DshModelSelection }
  dshAttachments?: DshAttachmentStoreLike
  getDshLlm?: () => DshLlmServiceLike | undefined
  getDshDefaultModel?: () => { currentSelection?(): DshModelSelection } | undefined
  getDshAttachments?: () => DshAttachmentStoreLike | undefined
}

const MODEL_SETTINGS_KEY = 'model_settings'
const STORAGE_SETTINGS_KEY = 'storage_settings'
const JOB_HISTORY_KEY = 'job_history'

export interface StorageSettings {
  vaultRoot: string
}

export interface BackgroundCollectJob {
  id: string
  kind?: 'collect' | 'upload' | 'image-upload'
  platform: CollectRequest['platform']
  mode: CaptureMode
  analysisMode?: AnalysisMode
  label: string
  status: 'queued' | 'running' | 'done' | 'error'
  stage: string
  startedAt: string
  finishedAt?: string
  videoCount: number
  videoTitle?: string
  distillSkill?: boolean
  distillSkillPrompt?: string
  generatedSkillId?: string
  generatedSkillSlug?: string
  generatedSkillName?: string
  error?: string
  retryable?: boolean
  retryPayload?: Record<string, unknown>
}

function expandHomePath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2))
  return path.resolve(trimmed)
}

export class VideoKbApplication {
  readonly config: VideoKbConfig
  db: VideoKbDatabase
  repo: VideoKbRepository
  mdSync: MarkdownSync
  retention: RetentionManager
  readonly android: IAndroidDriver
  readonly downloader: IMediaDownloader
  readonly collector: VideoCollector
  github: IGitHubEnricher
  webEnricher: WebKnowledgeEnricher
  private readonly overrides?: ApplicationOverrides
  private readonly getDshLlmFn: () => DshLlmServiceLike | undefined
  private readonly getDshDefaultModelFn: () => { currentSelection?(): DshModelSelection } | undefined
  private readonly getDshAttachmentsFn: () => DshAttachmentStoreLike | undefined
  private readonly jobs: BackgroundCollectJob[] = []
  private readonly pendingQueue: Array<{
    job: BackgroundCollectJob
    runner: () => Promise<PipelineRunResult | undefined>
    onSettled?: (job: BackgroundCollectJob, result?: PipelineRunResult) => void | Promise<void>
  }> = []
  private queueRunning = false
  asr: AsrProvider
  llm: LlmVisionProvider
  visionLlm: LlmVisionProvider
  embedding: EmbeddingProvider
  pipeline: AnalysisPipeline
  synthesizer: KnowledgeSynthesizer
  ragChat: KnowledgeRagChat
  consolidator: KnowledgeConsolidator
  evergreenWiki: EvergreenWikiBuilder
  skillDistiller: SkillDistiller
  autoCurator: AutoCurator
  digestService: DigestService
  directionResearcher: DirectionResearcher
  learningService: LearningService
  private autoExpandTimer: ReturnType<typeof setInterval> | null = null
  private wechatProactiveReply?: (text: string) => Promise<boolean>

  constructor(rawConfig?: Partial<VideoKbConfig> & Record<string, unknown>, overrides?: ApplicationOverrides) {
    this.overrides = overrides
    this.getDshLlmFn = () => overrides?.getDshLlm?.() ?? overrides?.dshLlm
    this.getDshDefaultModelFn = () => overrides?.getDshDefaultModel?.() ?? overrides?.dshDefaultModel
    this.getDshAttachmentsFn = () => overrides?.getDshAttachments?.() ?? overrides?.dshAttachments
    this.config = resolveConfig(rawConfig)
    this.db = new VideoKbDatabase(this.config.dbPath, this.config.sqliteVecExtensionPath)
    this.repo = new VideoKbRepository(this.db)
    const savedStorage = this.getStorageSettings()
    this.config.vaultRoot = savedStorage.vaultRoot
    this.mdSync = new MarkdownSync(this.config.vaultRoot, this.repo)
    this.retention = new RetentionManager(this.repo, this.config.keepVideoByDefault)

    this.android = overrides?.android ?? new AdbScrcpyAndroidDriver(this.config.android)
    this.downloader = overrides?.downloader ?? new YtDlpFfmpegMediaDownloader(this.config.media)
    const webCollector = new WebArticleCollector(this.config, () => {
      const s = this.getModelSettings()
      return {
        xiaohongshuCookie: s.xiaohongshuCookie || undefined,
        zhihuCookie: s.zhihuCookie || undefined,
        jinaApiKey: s.jinaApiKey || undefined,
      }
    })
    this.collector = new VideoCollector(this.config, this.android, this.downloader, webCollector)
    const saved = this.getModelSettings()
    this.github = overrides?.github ?? new GitHubApiEnricher({
      ...this.config.github,
      enrichOnline: saved.githubEnrichOnline ?? this.config.github.enrichOnline,
      token: saved.githubToken || this.config.github.token,
    })
    this.webEnricher = new WebKnowledgeEnricher({
      github: this.github,
      enabled: () => this.getModelSettings().githubEnrichOnline !== false,
      getDshLlm: this.getDshLlmFn,
      getModelSelection: () => this.resolveDefaultSummaryModel(),
    })
    this.asr = overrides?.asr ?? createAsrProvider({
      ...this.config.asr,
      provider: saved.asrProvider,
      model: saved.asrModel || this.config.asr.model,
      command: saved.asrCommand || this.config.asr.command,
      apiBaseUrl: saved.asrApiBaseUrl || this.config.asr.apiBaseUrl,
      apiKey: saved.asrApiKey || this.config.asr.apiKey,
    })
    const resolveSummaryModel = (): DshModelSelection | null => {
      const s = this.getModelSettings()
      if (s.summaryModel?.provider && s.summaryModel?.model) return s.summaryModel
      if (s.graphModel?.provider && s.graphModel?.model) return s.graphModel
      try {
        const def = this.getDshDefaultModelFn()?.currentSelection?.()
        if (def?.provider && def?.model) return { provider: def.provider, model: def.model }
      } catch { /* ignore */ }
      return null
    }
    const resolveVisionModel = (): DshModelSelection | null => {
      const s = this.getModelSettings()
      if (s.visionDshModel?.provider && s.visionDshModel?.model) return s.visionDshModel
      return resolveSummaryModel()
    }

    this.llm = overrides?.llm ?? createLlmProvider(
      this.config.llm,
      this.getDshLlmFn,
      resolveSummaryModel,
      this.getDshAttachmentsFn,
    )
    this.visionLlm = overrides?.visionLlm ?? createVisionLlmProvider(
      {
        provider: saved.visionProvider,
        model: saved.visionModel,
        apiBaseUrl: saved.visionApiBaseUrl,
        apiKey: saved.visionApiKey,
      },
      this.llm,
      this.getDshLlmFn,
      resolveVisionModel,
      this.getDshAttachmentsFn,
    )
    this.embedding = overrides?.embedding ?? createEmbeddingProvider({
      ...this.config.embedding,
      provider: saved.embeddingProvider,
      model: saved.embeddingModel || this.config.embedding.model,
      apiBaseUrl: saved.embeddingApiBaseUrl || this.config.embedding.apiBaseUrl,
      apiKey: saved.embeddingApiKey || this.config.embedding.apiKey,
    })

    this.pipeline = this.buildPipeline()
    this.synthesizer = new KnowledgeSynthesizer({
      repo: this.repo,
      getVaultRoot: () => this.config.vaultRoot,
      getDshLlm: this.getDshLlmFn,
      getModelSelection: resolveSummaryModel,
    })
    this.ragChat = new KnowledgeRagChat({
      repo: this.repo,
      getEmbedding: () => this.embedding,
      getDshLlm: this.getDshLlmFn,
      getModelSelection: resolveSummaryModel,
    })
    this.consolidator = new KnowledgeConsolidator({
      repo: this.repo,
      getMdSync: () => this.mdSync,
      getDshLlm: this.getDshLlmFn,
      getModelSelection: resolveSummaryModel,
    })
    this.evergreenWiki = new EvergreenWikiBuilder({
      repo: this.repo,
      getMdSync: () => this.mdSync,
      getDshLlm: this.getDshLlmFn,
      getModelSelection: resolveSummaryModel,
    })
    this.skillDistiller = new SkillDistiller({
      repo: this.repo,
      getMdSync: () => this.mdSync,
      getDshLlm: this.getDshLlmFn,
      getModelSelection: resolveSummaryModel,
    })
    this.autoCurator = new AutoCurator({
      db: this.db,
      repo: this.repo,
      getMdSync: () => this.mdSync,
      getSettings: () => this.getAutomationSettings(),
      getSkillDistiller: () => this.skillDistiller,
    })
    // Rebuild pipeline now that autoCurator is initialized
    this.pipeline = this.buildPipeline()
    this.digestService = new DigestService({
      repo: this.repo,
      getSettings: () => this.getAutomationSettings(),
      pushWechat: text => this.pushProactiveWechat(text),
    })
    this.digestService.startScheduler()
    const completer = (sys: string, usr: string) => this.completeTextWithDshLlm(sys, usr)
    this.directionResearcher = new DirectionResearcher({
      repo: this.repo,
      mdSync: this.mdSync,
      synthesizer: this.synthesizer,
      completeText: completer,
    })
    this.learningService = new LearningService({
      repo: this.repo,
      completeText: completer,
    })
    this.autoExpandTimer = setInterval(() => {
      void this.directionResearcher.runAutoExpandTick().catch(() => {})
    }, 60 * 60 * 1000)
    this.autoExpandTimer.unref?.()
    this.loadPersistedJobs()
  }

  async askKnowledge(req: RagChatRequest): Promise<RagChatResult> {
    return this.ragChat.ask(req)
  }

  async importBackupZip(zipPath: string): Promise<{ restoredVideos: number; restoredFiles: number }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkb-restore-'))
    try {
      await execFileAsync(
        'python3',
        [
          '-c',
          'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "r") as zf:\n  zf.extractall(sys.argv[2])\n',
          zipPath,
          tmpDir,
        ],
        { timeout: 120_000, env: buildChildProcessEnv() },
      )
      const restoredDb = path.join(tmpDir, 'video-kb.sqlite')
      if (!fs.existsSync(restoredDb)) {
        fail('INVALID_INPUT', '无效的备份包：缺少 video-kb.sqlite')
      }

      if (this.config.dbPath !== ':memory:') {
        this.db.close()
        fs.mkdirSync(path.dirname(this.config.dbPath), { recursive: true })
        for (const ext of ['', '-wal', '-shm']) {
          const p = this.config.dbPath + ext
          if (fs.existsSync(p)) {
            try { fs.unlinkSync(p) } catch { /* ignore */ }
          }
        }
        fs.copyFileSync(restoredDb, this.config.dbPath)
        this.db = new VideoKbDatabase(this.config.dbPath, this.config.sqliteVecExtensionPath)
        this.repo = new VideoKbRepository(this.db)
        this.mdSync = new MarkdownSync(this.config.vaultRoot, this.repo)
        this.retention = new RetentionManager(this.repo, this.config.keepVideoByDefault)
        this.pipeline = this.buildPipeline()
        this.synthesizer = new KnowledgeSynthesizer({
          repo: this.repo,
          getVaultRoot: () => this.config.vaultRoot,
          getDshLlm: this.getDshLlmFn,
          getModelSelection: () => this.resolveDefaultSummaryModel(),
        })
        this.ragChat = new KnowledgeRagChat({
          repo: this.repo,
          getEmbedding: () => this.embedding,
          getDshLlm: this.getDshLlmFn,
          getModelSelection: () => this.resolveDefaultSummaryModel(),
        })
      }

      let restoredFiles = 0
      const copyTree = (src: string, dst: string) => {
        if (!fs.existsSync(src)) return
        fs.mkdirSync(dst, { recursive: true })
        for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
          const s = path.join(src, entry.name)
          const d = path.join(dst, entry.name)
          if (entry.isDirectory()) copyTree(s, d)
          else { fs.copyFileSync(s, d); restoredFiles++ }
        }
      }
      copyTree(path.join(tmpDir, 'vault'), this.config.vaultRoot)
      copyTree(path.join(tmpDir, 'media', 'frames'), path.join(this.config.mediaRoot, 'frames'))

      return { restoredVideos: this.repo.getStats().videos, restoredFiles }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  async synthesizeKnowledge(req: SynthesisRequest): Promise<SynthesisResult> {
    return this.synthesizer.synthesize(req)
  }

  private buildPipeline(): AnalysisPipeline {
    return new AnalysisPipeline({
      config: this.config,
      repo: this.repo,
      downloader: this.downloader,
      asr: this.asr,
      llm: this.llm,
      visionLlm: this.visionLlm,
      embedding: this.embedding,
      github: this.github,
      webEnricher: this.webEnricher,
      mdSync: this.mdSync,
      retention: this.retention,
      autoCurator: this.autoCurator,
    })
  }

  getAutomationSettings(): AutomationSettings {
    const stored = this.repo.getSetting<Partial<AutomationSettings>>('automation_settings')
    return {
      autoCurateEnabled: stored?.autoCurateEnabled !== false,
      autoDistillL3Skill: stored?.autoDistillL3Skill !== false,
      autoDistillMinScore: typeof stored?.autoDistillMinScore === 'number' ? stored.autoDistillMinScore : 4.0,
      autoArchiveMaxScore: typeof stored?.autoArchiveMaxScore === 'number' ? stored.autoArchiveMaxScore : 2.5,
      digestSchedule: (stored?.digestSchedule === 'daily' || stored?.digestSchedule === 'weekly' || stored?.digestSchedule === 'both' || stored?.digestSchedule === 'off')
        ? stored.digestSchedule
        : 'daily',
      digestTime: typeof stored?.digestTime === 'string' && /^\d{1,2}:\d{2}$/.test(stored.digestTime)
        ? stored.digestTime
        : '21:00',
    }
  }

  updateAutomationSettings(patch: Partial<AutomationSettings>): AutomationSettings {
    const cur = this.getAutomationSettings()
    const next: AutomationSettings = {
      autoCurateEnabled: patch.autoCurateEnabled !== undefined ? Boolean(patch.autoCurateEnabled) : cur.autoCurateEnabled,
      autoDistillL3Skill: patch.autoDistillL3Skill !== undefined ? Boolean(patch.autoDistillL3Skill) : cur.autoDistillL3Skill,
      autoDistillMinScore: typeof patch.autoDistillMinScore === 'number' ? Math.min(5, Math.max(2, patch.autoDistillMinScore)) : cur.autoDistillMinScore,
      autoArchiveMaxScore: typeof patch.autoArchiveMaxScore === 'number' ? Math.min(4, Math.max(1, patch.autoArchiveMaxScore)) : cur.autoArchiveMaxScore,
      digestSchedule: (patch.digestSchedule === 'daily' || patch.digestSchedule === 'weekly' || patch.digestSchedule === 'both' || patch.digestSchedule === 'off')
        ? patch.digestSchedule
        : cur.digestSchedule,
      digestTime: typeof patch.digestTime === 'string' && /^\d{1,2}:\d{2}$/.test(patch.digestTime)
        ? patch.digestTime
        : cur.digestTime,
    }
    this.repo.setSetting('automation_settings', next)
    return next
  }

  recordWechatTarget(userId: string, contextToken: string, replyFn?: (text: string) => Promise<void>): void {
    if (userId) {
      this.repo.setSetting('last_wechat_target', { userId, contextToken: contextToken || '', updatedAt: new Date().toISOString() })
    }
    if (replyFn) {
      this.wechatProactiveReply = async (text: string) => {
        try { await replyFn(text); return true } catch { return false }
      }
    }
  }

  async pushProactiveWechat(text: string): Promise<boolean> {
    const router = (globalThis as Record<symbol, unknown>)[Symbol.for('dsh-link:router')] as {
      sendProactiveText?(userId: string, contextToken: string, text: string): Promise<boolean>
    } | undefined
    const target = this.repo.getSetting<{ userId?: string; contextToken?: string }>('last_wechat_target')
    if (router && typeof router.sendProactiveText === 'function' && target?.userId) {
      const ok = await router.sendProactiveText(target.userId, target.contextToken || '', text).catch(() => false)
      if (ok) return true
    }
    if (this.wechatProactiveReply) {
      return this.wechatProactiveReply(text)
    }
    return false
  }

  /**
   * DSH 会话页面右侧「知识伴侣面板」低延迟检索与操作建议接口。
   */
  async suggestForCompanion(queryRaw: string, limit = 3): Promise<{
    query: string
    notes: Array<{
      id: string
      title: string
      platform: string
      qualityScore: number
      valueTier: string
      summary: string
      keyPoints: string[]
      actionableSteps: string[]
      pitfalls: string[]
    }>
    wikis: Array<{ entityId: string; entityName: string; title: string; sourceCount: number; excerpt: string }>
    skills: Array<{ id: string; slug: string; name: string; status: string; description: string }>
    topicDocs: Array<{ id: string; topicId: string; topicName: string; docKind: string; title: string; excerpt: string }>
    learningHints: Array<{ kind: 'wrong-question' | 'learning-step'; topicId: string; topicName: string; title: string; detail: string }>
    suggestions: Array<{
      kind: 'inject-notes' | 'inject-wiki' | 'use-skill' | 'install-skill' | 'web-search'
      label: string
      description: string
      insertText: string
      skillId?: string
    }>
  }> {
    const query = queryRaw.trim().slice(0, 300)
    if (!query) {
      return { query: '', notes: [], wikis: [], skills: [], topicDocs: [], learningHints: [], suggestions: [] }
    }
    const qLower = query.toLowerCase()
    const hits = await this.repo.hybridSearch(
      { query, mode: 'hybrid', libraryStatus: 'verified', limit: Math.min(Math.max(limit, 1), 6) },
      this.embedding,
    ).catch(() => [])

    const notes = hits.slice(0, limit).map(h => ({
      id: h.video.id,
      title: h.video.title,
      platform: h.video.platform,
      qualityScore: h.video.qualityScore ?? 3.5,
      valueTier: h.video.valueTier ?? 'L2',
      summary: (h.video.summary || '').slice(0, 140),
      keyPoints: (h.video.keyPoints ?? []).slice(0, 3),
      actionableSteps: (h.video.actionableSteps ?? []).slice(0, 3),
      pitfalls: (h.video.pitfalls ?? []).slice(0, 2),
    }))

    const wikis = this.repo.listEvergreenWikis()
      .filter(w => {
        const hay = `${w.entityName} ${w.title} ${w.markdownBody.slice(0, 400)}`.toLowerCase()
        return qLower.split(/\s+/).some(tok => tok.length >= 2 && hay.includes(tok))
          || hay.includes(qLower.slice(0, 6))
      })
      .slice(0, 2)
      .map(w => ({
        entityId: w.entityId,
        entityName: w.entityName,
        title: w.title,
        sourceCount: w.sourceCount,
        excerpt: w.markdownBody.replace(/^#.*$/gm, '').trim().slice(0, 160),
      }))

    const allSkills = this.repo.listSkills()
    const skills = allSkills
      .filter(s => {
        const hay = `${s.name} ${s.slug} ${s.description} ${(s.tags ?? []).join(' ')}`.toLowerCase()
        return qLower.split(/\s+/).some(tok => tok.length >= 2 && hay.includes(tok))
          || hay.includes(qLower.slice(0, 6))
      })
      .slice(0, 2)
      .map(s => ({
        id: s.id,
        slug: s.slug,
        name: s.name,
        status: s.status,
        description: s.description.slice(0, 120),
      }))

    const suggestions: Array<{
      kind: 'inject-notes' | 'inject-wiki' | 'use-skill' | 'install-skill' | 'web-search'
      label: string
      description: string
      insertText: string
      skillId?: string
    }> = []

    if (skills[0]) {
      const sk = skills[0]
      if (sk.status === 'installed') {
        suggestions.push({
          kind: 'use-skill',
          label: `🧪 调用 Skill：${sk.name}`,
          description: `已安装技能（${sk.slug}），一键填入标准执行指令`,
          insertText: `请使用我已安装的「${sk.name}」Skill（${sk.slug}）来协助完成：${query}`,
          skillId: sk.id,
        })
      } else {
        suggestions.push({
          kind: 'install-skill',
          label: `🚀 安装并使用草稿 Skill：${sk.name}`,
          description: `匹配到草稿技能（${sk.slug}），可一键安装到 ~/.dsh/skills/ 并填入指令`,
          insertText: `请参考我知识库中的「${sk.name}」Skill 流程来协助完成：${query}`,
          skillId: sk.id,
        })
      }
    }

    if (wikis[0]) {
      const wk = wikis[0]
      suggestions.push({
        kind: 'inject-wiki',
        label: `📖 引用常青 Wiki：《${wk.entityName}》`,
        description: `已聚合 ${wk.sourceCount} 篇笔记的主题综述，填入对话作为上下文`,
        insertText: `请先调用 vkb_evergreen_wiki(entityId="${wk.entityId}") 或参考我多媒体知识库中关于「${wk.entityName}」的常青总结，结合以下问题回答：\n${query}`,
      })
    }

    if (notes.length > 0) {
      const topTitles = notes.slice(0, 2).map(n => `《${n.title}》`).join('、')
      const compactContext = notes.slice(0, 2).map(n =>
        `- 《${n.title}》(${n.valueTier} ${n.qualityScore}★)：${n.summary}${n.pitfalls[0] ? ` 避坑：${n.pitfalls[0]}` : ''}`,
      ).join('\n')
      suggestions.push({
        kind: 'inject-notes',
        label: `📎 注入 ${notes.length} 篇相关知识笔记`,
        description: `命中 ${topTitles}，把精华要点与避坑直接带入当前对话`,
        insertText: `${query}\n\n【参考我多媒体知识库已收录要点】：\n${compactContext}`,
      })
    } else {
      suggestions.push({
        kind: 'web-search',
        label: `🌐 知识库暂无收录，让 AI 联网调研`,
        description: `本地库未命中「${query.slice(0, 18)}」，填入联网深度调研指令`,
        insertText: `我的本地多媒体知识库暂未收录相关内容，请你联网搜索最新资料、GitHub 优质项目与实战避坑方案来回答：${query}`,
      })
    }

    const topicDocs = this.repo.searchTopicDocuments(query, 2)
    const learningHints = this.repo.searchLearningHints(query, 2)

    if (topicDocs[0] && suggestions.length < 3) {
      const td = topicDocs[0]
      suggestions.push({
        kind: 'inject-notes',
        label: `📄 引用专题文档：《${td.title}》`,
        description: `来自专题「${td.topicName}」，把专业文档要点带入当前对话`,
        insertText: `${query}\n\n【参考我专题库文档《${td.title}》】：\n${td.excerpt}`,
      })
    }
    if (learningHints[0] && suggestions.length < 3) {
      const lh = learningHints[0]
      suggestions.push({
        kind: 'inject-notes',
        label: `🎓 ${lh.title}`,
        description: `来自学习库「${lh.topicName}」：${lh.detail}`,
        insertText: `请结合我在学习库「${lh.topicName}」中的${lh.kind === 'wrong-question' ? '薄弱错题' : '待学任务'}（${lh.title}：${lh.detail}），为我深入讲解：${query}`,
      })
    }

    return { query, notes, wikis, skills, topicDocs, learningHints, suggestions: suggestions.slice(0, 3) }
  }

  getStorageSettings(): StorageSettings {
    const stored = this.repo.getSetting<Partial<StorageSettings>>(STORAGE_SETTINGS_KEY)
    const vaultRoot = typeof stored?.vaultRoot === 'string' && stored.vaultRoot.trim()
      ? expandHomePath(stored.vaultRoot)
      : this.config.vaultRoot
    return { vaultRoot }
  }

  updateStorageSettings(patch: { vaultRoot: string }): StorageSettings {
    const raw = patch.vaultRoot?.trim()
    if (!raw) fail('INVALID_INPUT', '知识目录路径不能为空')
    const resolved = expandHomePath(raw)
    this.repo.setSetting(STORAGE_SETTINGS_KEY, { vaultRoot: resolved })
    this.config.vaultRoot = resolved
    this.mdSync = new MarkdownSync(resolved, this.repo)
    this.pipeline = this.buildPipeline()
    return { vaultRoot: resolved }
  }

  async exportBackupZip(options?: { includeVideos?: boolean }): Promise<{ zipPath: string; filename: string }> {
    // Flush WAL checkpoint so the sqlite file snapshot is self-contained
    try { this.db.db.exec('PRAGMA wal_checkpoint(TRUNCATE);') } catch { /* ignore */ }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const filename = `dsh-video-kb-backup-${stamp}.zip`
    const zipPath = path.join(os.tmpdir(), filename)
    const manifest = JSON.stringify({
      exportedAt: new Date().toISOString(),
      plugin: 'dsh-video-kb',
      stats: this.repo.getStats(),
      paths: { dataRoot: this.config.dataRoot, vaultRoot: this.config.vaultRoot, mediaRoot: this.config.mediaRoot },
    }, null, 2)

    const pyScript = [
      'import os, sys, zipfile',
      'zip_path, db_path, vault_root, frames_dir, media_root, inc_videos, manifest = sys.argv[1:8]',
      'managed = ("videos", "accounts", "entities", "topics", "exports")',
      'with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:',
      '  zf.writestr("manifest.json", manifest)',
      '  if db_path != ":memory:" and os.path.isfile(db_path):',
      '    zf.write(db_path, "video-kb.sqlite")',
      '  for sub in managed:',
      '    d = os.path.join(vault_root, sub)',
      '    if os.path.isdir(d):',
      '      for r, _, files in os.walk(d):',
      '        for f in files:',
      '          full = os.path.join(r, f)',
      '          zf.write(full, os.path.join("vault", os.path.relpath(full, vault_root)))',
      '  if os.path.isdir(frames_dir):',
      '    for r, _, files in os.walk(frames_dir):',
      '      for f in files:',
      '        full = os.path.join(r, f)',
      '        zf.write(full, os.path.join("media/frames", os.path.relpath(full, frames_dir)))',
      '  if inc_videos == "1" and os.path.isdir(media_root):',
      '    for sub in ("douyin", "bilibili", "uploads"):',
      '      d = os.path.join(media_root, sub)',
      '      if os.path.isdir(d):',
      '        for r, _, files in os.walk(d):',
      '          for f in files:',
      '            full = os.path.join(r, f)',
      '            zf.write(full, os.path.join("media", os.path.relpath(full, media_root)))',
    ].join('\n')

    await execFileAsync(
      'python3',
      [
        '-c',
        pyScript,
        zipPath,
        this.config.dbPath,
        this.config.vaultRoot,
        path.join(this.config.mediaRoot, 'frames'),
        this.config.mediaRoot,
        options?.includeVideos ? '1' : '0',
        manifest,
      ],
      { timeout: 120_000, env: buildChildProcessEnv() },
    )
    return { zipPath, filename }
  }

  clearKnowledgeStorage(scope: 'vault-only' | 'all-data'): {
    scope: 'vault-only' | 'all-data'
    removedDirs: string[]
    databaseCleared: boolean
  } {
    const removedDirs: string[] = []
    // Safety: only remove plugin-managed subdirectories inside vaultRoot, never delete unrelated user files
    const managedVaultSubs = ['videos', 'accounts', 'entities', 'topics', 'exports']
    for (const sub of managedVaultSubs) {
      const target = path.join(this.config.vaultRoot, sub)
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true })
        removedDirs.push(target)
      }
    }

    let databaseCleared = false
    if (scope === 'all-data') {
      // Clear knowledge records while preserving kv_settings (AI models & storage paths) and default categories
      this.db.db.exec(`
        DELETE FROM skills;
        DELETE FROM evergreen_wikis;
        DELETE FROM topic_videos;
        DELETE FROM topics;
        DELETE FROM video_tags;
        DELETE FROM tags;
        DELETE FROM graph_edges;
        DELETE FROM entities;
        DELETE FROM video_embeddings;
        DELETE FROM videos_fts;
        DELETE FROM videos;
        DELETE FROM accounts;
      `)
      databaseCleared = true

      const managedMediaSubs = ['frames', 'douyin', 'bilibili', 'uploads']
      for (const sub of managedMediaSubs) {
        const target = path.join(this.config.mediaRoot, sub)
        if (fs.existsSync(target)) {
          fs.rmSync(target, { recursive: true, force: true })
          removedDirs.push(target)
        }
      }
    }

    return { scope, removedDirs, databaseCleared }
  }

  resolveDefaultSummaryModel(): DshModelSelection | null {
    const s = this.getModelSettings()
    if (s.summaryModel?.provider && s.summaryModel?.model) return s.summaryModel
    if (s.graphModel?.provider && s.graphModel?.model) return s.graphModel
    try {
      const def = this.getDshDefaultModelFn()?.currentSelection?.()
      if (def?.provider && def?.model) return { provider: def.provider, model: def.model }
    } catch { /* ignore */ }
    return null
  }

  getModelSettings(): ModelStageSettings {
    const stored = this.repo.getSetting<Partial<ModelStageSettings>>(MODEL_SETTINGS_KEY)
    return {
      summaryModel: stored?.summaryModel?.provider && stored?.summaryModel?.model
        ? { provider: stored.summaryModel.provider, model: stored.summaryModel.model }
        : null,
      graphModel: stored?.graphModel?.provider && stored?.graphModel?.model
        ? { provider: stored.graphModel.provider, model: stored.graphModel.model }
        : null,
      visionProvider: stored?.visionProvider ?? 'follow-llm',
      visionDshModel: stored?.visionDshModel?.provider && stored?.visionDshModel?.model
        ? { provider: stored.visionDshModel.provider, model: stored.visionDshModel.model }
        : null,
      visionModel: stored?.visionModel ?? '',
      visionApiBaseUrl: stored?.visionApiBaseUrl ?? '',
      visionApiKey: stored?.visionApiKey ?? '',
      defaultAnalysisMode: stored?.defaultAnalysisMode ?? 'audio-visual',
      visualMaxKeyframes: Number.isFinite(Number(stored?.visualMaxKeyframes))
        ? Math.min(Math.max(Number(stored!.visualMaxKeyframes), 4), 48)
        : (this.config.media.visualMaxKeyframes ?? 24),
      asrProvider: stored?.asrProvider ?? this.config.asr.provider,
      asrModel: stored?.asrModel ?? this.config.asr.model,
      asrCommand: stored?.asrCommand ?? this.config.asr.command ?? '',
      asrApiBaseUrl: stored?.asrApiBaseUrl ?? this.config.asr.apiBaseUrl ?? '',
      asrApiKey: stored?.asrApiKey ?? this.config.asr.apiKey ?? '',
      embeddingProvider: stored?.embeddingProvider ?? this.config.embedding.provider,
      embeddingModel: stored?.embeddingModel ?? this.config.embedding.model,
      embeddingApiBaseUrl: stored?.embeddingApiBaseUrl ?? this.config.embedding.apiBaseUrl ?? '',
      embeddingApiKey: stored?.embeddingApiKey ?? this.config.embedding.apiKey ?? '',
      githubEnrichOnline: stored?.githubEnrichOnline ?? this.config.github.enrichOnline,
      githubToken: stored?.githubToken ?? this.config.github.token ?? '',
      xiaohongshuCookie: stored?.xiaohongshuCookie ?? '',
      zhihuCookie: stored?.zhihuCookie ?? '',
      jinaApiKey: stored?.jinaApiKey ?? '',
    }
  }

  getPublicModelSettings(): PublicModelStageSettings {
    const s = this.getModelSettings()
    return {
      summaryModel: s.summaryModel,
      graphModel: s.graphModel,
      visionProvider: s.visionProvider,
      visionDshModel: s.visionDshModel,
      visionModel: s.visionModel,
      visionApiBaseUrl: s.visionApiBaseUrl,
      defaultAnalysisMode: s.defaultAnalysisMode,
      visualMaxKeyframes: s.visualMaxKeyframes,
      asrProvider: s.asrProvider,
      asrModel: s.asrModel,
      asrCommand: s.asrCommand,
      asrApiBaseUrl: s.asrApiBaseUrl,
      embeddingProvider: s.embeddingProvider,
      embeddingModel: s.embeddingModel,
      embeddingApiBaseUrl: s.embeddingApiBaseUrl,
      githubEnrichOnline: s.githubEnrichOnline,
      hasAsrApiKey: Boolean(s.asrApiKey),
      hasEmbeddingApiKey: Boolean(s.embeddingApiKey),
      hasGithubToken: Boolean(s.githubToken),
      hasVisionApiKey: Boolean(s.visionApiKey),
      hasXiaohongshuCookie: Boolean(s.xiaohongshuCookie),
      hasZhihuCookie: Boolean(s.zhihuCookie),
      hasJinaApiKey: Boolean(s.jinaApiKey),
    }
  }

  updateModelSettings(patch: Partial<ModelStageSettings>): PublicModelStageSettings {
    const current = this.getModelSettings()
    const next: ModelStageSettings = {
      summaryModel: patch.summaryModel === undefined ? current.summaryModel : patch.summaryModel,
      graphModel: patch.graphModel === undefined ? current.graphModel : patch.graphModel,
      visionProvider: patch.visionProvider ?? current.visionProvider,
      visionDshModel: patch.visionDshModel === undefined ? current.visionDshModel : patch.visionDshModel,
      visionModel: patch.visionModel !== undefined ? patch.visionModel.trim() : current.visionModel,
      visionApiBaseUrl: patch.visionApiBaseUrl !== undefined ? patch.visionApiBaseUrl.trim() : current.visionApiBaseUrl,
      visionApiKey: patch.visionApiKey !== undefined && patch.visionApiKey.trim() !== '' ? patch.visionApiKey.trim() : current.visionApiKey,
      defaultAnalysisMode: patch.defaultAnalysisMode ?? current.defaultAnalysisMode,
      visualMaxKeyframes: patch.visualMaxKeyframes !== undefined && Number.isFinite(Number(patch.visualMaxKeyframes))
        ? Math.min(Math.max(Number(patch.visualMaxKeyframes), 4), 48)
        : current.visualMaxKeyframes,
      asrProvider: patch.asrProvider ?? current.asrProvider,
      asrModel: patch.asrModel !== undefined ? patch.asrModel.trim() : current.asrModel,
      asrCommand: patch.asrCommand !== undefined ? patch.asrCommand.trim() : current.asrCommand,
      asrApiBaseUrl: patch.asrApiBaseUrl !== undefined ? patch.asrApiBaseUrl.trim() : current.asrApiBaseUrl,
      asrApiKey: patch.asrApiKey !== undefined && patch.asrApiKey.trim() !== '' ? patch.asrApiKey.trim() : current.asrApiKey,
      embeddingProvider: patch.embeddingProvider ?? current.embeddingProvider,
      embeddingModel: patch.embeddingModel !== undefined ? patch.embeddingModel.trim() : current.embeddingModel,
      embeddingApiBaseUrl: patch.embeddingApiBaseUrl !== undefined ? patch.embeddingApiBaseUrl.trim() : current.embeddingApiBaseUrl,
      embeddingApiKey: patch.embeddingApiKey !== undefined && patch.embeddingApiKey.trim() !== '' ? patch.embeddingApiKey.trim() : current.embeddingApiKey,
      githubEnrichOnline: patch.githubEnrichOnline !== undefined ? patch.githubEnrichOnline : current.githubEnrichOnline,
      githubToken: patch.githubToken !== undefined && patch.githubToken.trim() !== '' ? patch.githubToken.trim() : current.githubToken,
      xiaohongshuCookie: patch.xiaohongshuCookie !== undefined ? patch.xiaohongshuCookie.trim() : current.xiaohongshuCookie,
      zhihuCookie: patch.zhihuCookie !== undefined ? patch.zhihuCookie.trim() : current.zhihuCookie,
      jinaApiKey: patch.jinaApiKey !== undefined && patch.jinaApiKey.trim() !== '' ? patch.jinaApiKey.trim() : current.jinaApiKey,
    }
    this.repo.setSetting(MODEL_SETTINGS_KEY, next)

    if (!this.overrides?.asr) {
      this.asr = createAsrProvider({
        ...this.config.asr,
        provider: next.asrProvider,
        model: next.asrModel || this.config.asr.model,
        command: next.asrCommand || undefined,
        apiBaseUrl: next.asrApiBaseUrl || undefined,
        apiKey: next.asrApiKey || undefined,
      })
    }
    if (!this.overrides?.embedding) {
      this.embedding = createEmbeddingProvider({
        ...this.config.embedding,
        provider: next.embeddingProvider,
        model: next.embeddingModel || this.config.embedding.model,
        apiBaseUrl: next.embeddingApiBaseUrl || undefined,
        apiKey: next.embeddingApiKey || undefined,
      })
    }
    if (!this.overrides?.github) {
      this.github = new GitHubApiEnricher({
        ...this.config.github,
        enrichOnline: next.githubEnrichOnline ?? this.config.github.enrichOnline,
        token: next.githubToken || undefined,
      })
      this.webEnricher = new WebKnowledgeEnricher({
        github: this.github,
        enabled: () => this.getModelSettings().githubEnrichOnline !== false,
        getDshLlm: this.getDshLlmFn,
        getModelSelection: () => this.resolveDefaultSummaryModel(),
      })
    }
    if (!this.overrides?.visionLlm) {
      this.visionLlm = createVisionLlmProvider(
        {
          provider: next.visionProvider,
          model: next.visionModel,
          apiBaseUrl: next.visionApiBaseUrl,
          apiKey: next.visionApiKey,
        },
        this.llm,
        this.getDshLlmFn,
        () => this.getModelSettings().visionDshModel ?? this.resolveDefaultSummaryModel(),
        this.getDshAttachmentsFn,
      )
    }
    this.pipeline = this.buildPipeline()
    return this.getPublicModelSettings()
  }

  async listDshModels(): Promise<{
    dshConnected: boolean
    defaultModel: DshModelSelection | null
    groups: DshModelGroup[]
    failures: Array<{ id: string; name: string; message: string }>
    settings: PublicModelStageSettings
  }> {
    const settings = this.getPublicModelSettings()
    const dshDefaultModel = this.getDshDefaultModelFn()
    let defaultModel: DshModelSelection | null = null
    try {
      const sel = dshDefaultModel?.currentSelection?.()
      if (sel?.provider && sel?.model) defaultModel = { provider: sel.provider, model: sel.model }
    } catch {
      defaultModel = null
    }

    const dshLlm = this.getDshLlmFn()
    if (!dshLlm || typeof dshLlm.listProviders !== 'function' || typeof dshLlm.listModels !== 'function') {
      return {
        dshConnected: Boolean(dshLlm),
        defaultModel,
        groups: [],
        failures: [],
        settings,
      }
    }

    const providers = dshLlm.listProviders()
    const groups: DshModelGroup[] = []
    const failures: Array<{ id: string; name: string; message: string }> = []

    await Promise.all(providers.map(async (provider) => {
      try {
        const models = await dshLlm.listModels!(provider.id)
        if (models.length > 0) {
          groups.push({
            id: provider.id,
            name: provider.name,
            models: models.map(m => ({
              id: m.id,
              name: m.name || m.id,
              ...(m.description ? { description: m.description } : {}),
            })),
          })
        }
      } catch (err) {
        failures.push({
          id: provider.id,
          name: provider.name,
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }))

    groups.sort((a, b) => a.name.localeCompare(b.name))
    return { dshConnected: true, defaultModel, groups, failures, settings }
  }

  private loadPersistedJobs(): void {
    try {
      const saved = this.repo.getSetting<BackgroundCollectJob[]>(JOB_HISTORY_KEY)
      if (!Array.isArray(saved)) return
      let dirty = false
      for (const j of saved.slice(0, 50)) {
        if (j.status === 'running' || j.status === 'queued') {
          j.status = 'error'
          j.stage = '上次运行因重启中断'
          j.error = j.error || '插件重启导致任务中断，可点击重试继续'
          j.finishedAt = j.finishedAt || new Date().toISOString()
          dirty = true
        }
        this.jobs.push(j)
      }
      if (dirty) this.persistJobs()
    } catch {
      /* ignore corrupt history */
    }
  }

  private persistJobs(): void {
    try {
      this.repo.setSetting(JOB_HISTORY_KEY, this.jobs.slice(0, 50))
    } catch {
      /* ignore storage errors */
    }
  }

  listJobs(): BackgroundCollectJob[] {
    return this.jobs.slice(0, 50).map(j => ({
      ...j,
      retryable: Boolean(j.retryPayload),
    }))
  }

  deleteJob(jobId: string): boolean {
    const idx = this.jobs.findIndex(j => j.id === jobId)
    if (idx === -1) return false
    if (this.jobs[idx]!.status === 'running' || this.jobs[idx]!.status === 'queued') {
      fail('INVALID_INPUT', '进行中或排队中的任务无法删除')
    }
    this.jobs.splice(idx, 1)
    this.persistJobs()
    return true
  }

  clearFinishedJobs(): number {
    const before = this.jobs.length
    const kept = this.jobs.filter(j => j.status === 'running' || j.status === 'queued' || j.status === 'error')
    this.jobs.length = 0
    this.jobs.push(...kept)
    this.persistJobs()
    return before - kept.length
  }

  getQueueSummary(): { running: number; queued: number; failed: number; totalVideos: number } {
    let running = 0
    let queued = 0
    let failed = 0
    for (const j of this.jobs) {
      if (j.status === 'running') running += 1
      else if (j.status === 'queued') queued += 1
      else if (j.status === 'error') failed += 1
    }
    return { running, queued, failed, totalVideos: this.repo.getStats().videos }
  }

  retryLatestFailedJob(hooks?: {
    onSettled?: (job: BackgroundCollectJob, result?: PipelineRunResult) => void | Promise<void>
  }): BackgroundCollectJob | null {
    const failed = this.jobs.find(j => j.status === 'error' && j.retryPayload)
    if (!failed) return null
    return this.retryJob(failed.id, undefined, hooks)
  }

  retryJob(
    jobId: string,
    overrideAnalysisMode?: AnalysisMode,
    hooks?: { onSettled?: (job: BackgroundCollectJob, result?: PipelineRunResult) => void | Promise<void> },
  ): BackgroundCollectJob {
    const target = this.jobs.find(j => j.id === jobId)
    if (!target) fail('NOT_FOUND', `未找到任务记录：${jobId}`)
    if (!target.retryPayload) fail('INVALID_INPUT', '该任务没有可重试的原始参数')

    if (target.kind === 'upload') {
      const p = target.retryPayload as {
        localVideoPath: string
        originalFilename: string
        title?: string
        accountName?: string
        keepVideo?: boolean
        analysisMode?: AnalysisMode
      }
      if (!p.localVideoPath || !fs.existsSync(p.localVideoPath)) {
        fail('MEDIA_PROCESS_FAILED', '原上传视频文件已不存在，请重新选择本地视频上传')
      }
      const nextJob = this.startUploadIngestJob({
        ...p,
        analysisMode: overrideAnalysisMode ?? p.analysisMode,
      })
      const idx = this.jobs.findIndex(j => j.id === jobId)
      if (idx !== -1) this.jobs.splice(idx, 1)
      this.persistJobs()
      return nextJob
    }

    if (target.kind === 'image-upload') {
      const p = target.retryPayload as {
        imagePaths: string[]
        title?: string
        accountName?: string
        prompt?: string
      }
      const existingPaths = (p.imagePaths ?? []).filter(fp => fp && fs.existsSync(fp))
      if (existingPaths.length === 0) {
        fail('MEDIA_PROCESS_FAILED', '原图片文件已不存在，请重新上传图片')
      }
      const nextJobs = this.startImageIngestJob({
        imagePaths: existingPaths,
        title: p.title,
        accountName: p.accountName,
        prompt: p.prompt,
        splitPerImage: false,
      })
      const idx = this.jobs.findIndex(j => j.id === jobId)
      if (idx !== -1) this.jobs.splice(idx, 1)
      this.persistJobs()
      return nextJobs[0]!
    }

    const req = target.retryPayload as unknown as CollectRequest
    const nextJob = this.startCollectJob(
      {
        ...req,
        analysisMode: overrideAnalysisMode ?? req.analysisMode,
      },
      hooks,
    )
    const idx = this.jobs.findIndex(j => j.id === jobId)
    if (idx !== -1) this.jobs.splice(idx, 1)
    this.persistJobs()
    return nextJob
  }

  private enqueueJob(
    job: BackgroundCollectJob,
    runner: () => Promise<PipelineRunResult | undefined>,
    onSettled?: (job: BackgroundCollectJob, result?: PipelineRunResult) => void | Promise<void>,
  ): BackgroundCollectJob {
    this.jobs.unshift(job)
    if (this.jobs.length > 50) this.jobs.length = 50
    this.persistJobs()
    this.pendingQueue.push({ job, runner, onSettled })
    void this.drainJobQueue()
    return job
  }

  private async drainJobQueue(): Promise<void> {
    if (this.queueRunning) return
    this.queueRunning = true
    try {
      while (this.pendingQueue.length > 0) {
        const entry = this.pendingQueue.shift()!
        entry.job.status = 'running'
        entry.job.stage = '正在后台采集与转写分析...'
        this.persistJobs()
        let runResult: PipelineRunResult | undefined
        try {
          runResult = await entry.runner()
          this.persistJobs()
        } catch (cause) {
          entry.job.status = 'error'
          entry.job.stage = '执行失败'
          entry.job.error = cause instanceof Error ? cause.message : String(cause)
          entry.job.finishedAt = new Date().toISOString()
          this.persistJobs()
        }
        if (entry.onSettled) {
          try {
            await entry.onSettled(entry.job, runResult)
          } catch {
            /* callback failure must never break queue processing */
          }
        }
      }
    } finally {
      this.queueRunning = false
    }
  }

  startCollectJob(
    req: CollectRequest,
    hooks?: { onSettled?: (job: BackgroundCollectJob, result?: PipelineRunResult) => void | Promise<void> },
  ): BackgroundCollectJob {
    const resolvedPlatform = req.url ? detectPlatformFromUrl(req.url, req.platform) : req.platform
    const normalizedReq: CollectRequest = { ...req, platform: resolvedPlatform }
    const mode: CaptureMode = normalizedReq.mode ?? this.config.defaultCaptureMode
    const analysisMode: AnalysisMode = normalizedReq.analysisMode ?? this.getModelSettings().defaultAnalysisMode
    const job: BackgroundCollectJob = {
      id: crypto.randomUUID(),
      kind: 'collect',
      platform: resolvedPlatform,
      mode,
      analysisMode,
      label: (normalizedReq.url || normalizedReq.accountName || resolvedPlatform).slice(0, 80),
      status: 'queued',
      stage: '排队等待中...',
      startedAt: new Date().toISOString(),
      videoCount: 0,
      distillSkill: normalizedReq.distillSkill === true,
      distillSkillPrompt: normalizedReq.distillSkillPrompt,
      retryable: true,
      retryPayload: { ...normalizedReq, mode, analysisMode },
    }

    return this.enqueueJob(
      job,
      async () => {
        const res = await this.collectAndOptionallyAnalyze(normalizedReq)
        const primary = res.analyzed[0]
        if (req.distillSkill && primary?.video.id) {
          job.stage = '正在蒸馏生成标准 Agent Skill...'
          try {
            const skill = await this.skillDistiller.distill({
              videoIds: [primary.video.id],
              prompt: req.distillSkillPrompt,
            })
            job.generatedSkillId = skill.id
            job.generatedSkillSlug = skill.slug
            job.generatedSkillName = skill.name
          } catch {
            /* Skill distillation failure must not erase the saved knowledge note */
          }
        }
        job.status = 'done'
        job.stage = job.generatedSkillName ? `已完成并蒸馏 Skill：${job.generatedSkillName}` : '已完成并入库'
        job.videoCount = res.analyzed.length || res.collected.length
        job.videoTitle = primary?.video.title ?? res.collected[0]?.title
        job.finishedAt = new Date().toISOString()
        return primary
      },
      hooks?.onSettled,
    )
  }

  startUploadIngestJob(input: {
    localVideoPath: string
    originalFilename: string
    title?: string
    accountName?: string
    keepVideo?: boolean
    analysisMode?: AnalysisMode
    distillSkill?: boolean
    distillSkillPrompt?: string
  }): BackgroundCollectJob {
    const baseTitle = input.title?.trim()
      || path.basename(input.originalFilename, path.extname(input.originalFilename))
      || '本地上传视频'
    const accountName = input.accountName?.trim() || '本地上传'
    const externalVideoId = `upload-${crypto.randomBytes(6).toString('hex')}`
    const modeToUse = input.analysisMode ?? this.getModelSettings().defaultAnalysisMode

    const job: BackgroundCollectJob = {
      id: crypto.randomUUID(),
      kind: 'upload',
      platform: 'local',
      mode: 'local-upload',
      analysisMode: modeToUse,
      label: baseTitle.slice(0, 80),
      status: 'queued',
      stage: '已上传，排队等待解析...',
      startedAt: new Date().toISOString(),
      videoCount: 0,
      retryable: true,
      retryPayload: { ...input, analysisMode: modeToUse },
    }

    return this.enqueueJob(job, async () => {
      job.stage = modeToUse === 'visual-only'
        ? '正在智能抽帧并由视觉模型逐帧解析...'
        : '正在抽帧与语音转写分析...'
      let durationSec = 0
      try {
        const ffprobeBin = this.config.media.ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')
        const { stdout } = await execFileAsync(
          ffprobeBin,
          ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', input.localVideoPath],
          { timeout: 15_000, env: buildChildProcessEnv() },
        )
        const parsedDur = Math.round(Number.parseFloat(stdout.trim()))
        if (Number.isFinite(parsedDur) && parsedDur > 0) durationSec = parsedDur
      } catch {
        /* ignore ffprobe failure for dummy/non-media files */
      }

      const res = await this.ingestItem(
        {
          platform: 'local',
          externalVideoId,
          accountExternalId: `local-${accountName}`,
          accountName,
          title: baseTitle,
          description: `本地上传文件：${input.originalFilename}`,
          pinnedComments: '',
          sourceUrl: `file://${input.localVideoPath}`,
          publishedAt: new Date().toISOString().slice(0, 10),
          durationSec,
          captureMode: 'local-upload',
          localVideoPath: input.localVideoPath,
        },
        {
          keepVideo: input.keepVideo,
          analysisMode: modeToUse,
          visualMaxKeyframes: this.getModelSettings().visualMaxKeyframes,
        },
      )
      if (input.distillSkill) {
        job.stage = '正在蒸馏生成标准 Agent Skill...'
        try {
          const skill = await this.skillDistiller.distill({
            videoIds: [res.video.id],
            prompt: input.distillSkillPrompt,
          })
          job.generatedSkillId = skill.id
          job.generatedSkillSlug = skill.slug
          job.generatedSkillName = skill.name
        } catch {
          /* best effort */
        }
      }
      job.status = 'done'
      job.stage = job.generatedSkillName ? `已完成并蒸馏 Skill：${job.generatedSkillName}` : '已完成并入库'
      job.videoCount = 1
      job.videoTitle = res.video.title
      job.finishedAt = new Date().toISOString()
      return res
    })
  }

  startImageIngestJob(
    input: {
      imagePaths: string[]
      title?: string
      accountName?: string
      prompt?: string
      splitPerImage?: boolean
      distillSkill?: boolean
      distillSkillPrompt?: string
    },
    hooks?: {
      onSettled?: (job: BackgroundCollectJob, result?: PipelineRunResult) => Promise<void> | void
    },
  ): BackgroundCollectJob[] {
    const allowedRoots = [path.resolve(this.config.mediaRoot), path.resolve(this.config.vaultRoot)]
    const ensureManagedImagePath = (rawPath: string): string => {
      const resolved = path.resolve(rawPath)
      const isManaged = allowedRoots.some(base => {
        const rel = path.relative(base, resolved)
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
      })
      if (isManaged) return resolved
      const uploadDir = path.join(this.config.mediaRoot, 'uploads', 'images')
      fs.mkdirSync(uploadDir, { recursive: true })
      const safeName = `${Date.now()}_${path.basename(resolved).replace(/[^a-zA-Z0-9._-]/g, '_')}`
      const dest = path.join(uploadDir, safeName)
      fs.copyFileSync(resolved, dest)
      return dest
    }
    const validPaths = input.imagePaths
      .filter(p => p && fs.existsSync(p))
      .map(ensureManagedImagePath)
    if (validPaths.length === 0) {
      fail('INVALID_INPUT', '请至少上传 1 张有效图片（支持 PNG/JPG/WebP/GIF）')
    }
    const accountName = input.accountName?.trim() || '图文笔记'
    const groups: Array<{ paths: string[]; title: string }> = input.splitPerImage
      ? validPaths.map((p, idx) => ({
          paths: [p],
          title: input.title?.trim()
            ? (validPaths.length > 1 ? `${input.title.trim()} (${idx + 1})` : input.title.trim())
            : path.basename(p, path.extname(p)) || `图片笔记 ${idx + 1}`,
        }))
      : [{
          paths: validPaths,
          title: input.title?.trim()
            || path.basename(validPaths[0]!, path.extname(validPaths[0]!))
            || `图文知识笔记 (${validPaths.length}张)`,
        }]

    const created: BackgroundCollectJob[] = []
    for (const grp of groups) {
      const externalVideoId = `img-${crypto.randomBytes(6).toString('hex')}`
      const job: BackgroundCollectJob = {
        id: crypto.randomUUID(),
        kind: 'image-upload',
        platform: 'image',
        mode: 'image-upload',
        analysisMode: 'visual-only',
        label: grp.title.slice(0, 80),
        status: 'queued',
        stage: `已上传 ${grp.paths.length} 张图片，排队等待视觉解析...`,
        startedAt: new Date().toISOString(),
        videoCount: 0,
        retryable: true,
        retryPayload: {
          imagePaths: grp.paths,
          title: grp.title,
          accountName,
          prompt: input.prompt,
        },
      }
      this.enqueueJob(job, async () => {
        job.stage = `正在用视觉模型分析 ${grp.paths.length} 张图片并提取资源...`
        const res = await this.ingestItem(
          {
            platform: 'image',
            externalVideoId,
            accountExternalId: `image-${accountName}`,
            accountName,
            title: grp.title,
            description: input.prompt?.trim()
              ? `图片上传解析（${grp.paths.length} 张） · 用户要求：${input.prompt.trim()}`
              : `图片上传解析（共 ${grp.paths.length} 张图片）`,
            pinnedComments: '',
            sourceUrl: '',
            publishedAt: new Date().toISOString().slice(0, 10),
            durationSec: 0,
            captureMode: 'image-upload',
            localVideoPath: null,
            keyframes: grp.paths,
          },
          {
            keepVideo: true,
            analysisMode: 'visual-only',
            customPrompt: input.prompt?.trim() || undefined,
          },
        )
        if (input.distillSkill) {
          job.stage = '正在蒸馏生成标准 Agent Skill...'
          try {
            const skill = await this.skillDistiller.distill({
              videoIds: [res.video.id],
              prompt: input.distillSkillPrompt || input.prompt,
            })
            job.generatedSkillId = skill.id
            job.generatedSkillSlug = skill.slug
            job.generatedSkillName = skill.name
          } catch {
            /* best effort */
          }
        }
        job.status = 'done'
        job.stage = job.generatedSkillName ? `已完成并蒸馏 Skill：${job.generatedSkillName}` : '已完成图片解析与资源提取'
        job.videoCount = 1
        job.videoTitle = res.video.title
        job.finishedAt = new Date().toISOString()
        return res
      }, hooks?.onSettled)
      created.push(job)
    }
    return created
  }

  async expandVideoWithPrompt(
    videoId: string,
    instruction: string,
    options?: { enrichOnline?: boolean },
  ): Promise<{
    video: NonNullable<ReturnType<VideoKbRepository['getVideoById']>>
    chapter: NonNullable<ReturnType<VideoKbRepository['getVideoById']>>['chapters'][number]
    enrichmentsCount: number
  }> {
    const trimmed = instruction.trim()
    if (!trimmed) fail('INVALID_INPUT', '请输入扩展分析要求')
    const video = this.repo.getVideoById(videoId)
    if (!video) fail('NOT_FOUND', `未找到笔记：${videoId}`)

    const existingEntities = this.repo.getEntitiesForVideo(videoId)
    const contextText = [
      `笔记标题：${video.title}`,
      `核心摘要：${video.summary}`,
      video.keyPoints.length ? `已有要点：\n${video.keyPoints.map(k => `- ${k}`).join('\n')}` : '',
      video.transcript ? `原始解析内容：\n${video.transcript.slice(0, 3500)}` : '',
      existingEntities.length ? `已关联实体：${existingEntities.map(e => e.entity.name).join('、')}` : '',
    ].filter(Boolean).join('\n\n')

    const sysPrompt = [
      '你是专业的知识扩展与资源整合专家。请结合原笔记内容、附图以及用户的具体扩展要求，输出高密度、结构化的简体中文扩展讲解。',
      '严格返回合法 JSON（不要代码块外多余说明）：',
      '{"title":"扩展专题标题","summary":"2-5句详尽扩展解析（可直接包含命令/步骤/对比结论）","bullets":["可执行干货条目1","条目2","条目3"],"searchTerms":["适合去 GitHub 或全网搜索的新关键词1","关键词2"]}',
    ].join('\n')
    const userPrompt = `${contextText}\n\n【用户扩展分析要求】：${trimmed}`

    let expTitle = `✨ 扩展分析：${trimmed.slice(0, 26)}`
    let expSummary = ''
    let expBullets: string[] = []
    let extraSearchTerms: string[] = []

    const dshLlm = this.getDshLlmFn()
    const sel = this.resolveDefaultSummaryModel()
    if (dshLlm && typeof dshLlm.prepareCall === 'function' && sel?.provider && sel?.model) {
      const blocks: Array<Record<string, unknown>> = [{ type: 'text', text: userPrompt }]
      for (const fp of (video.keyframes ?? []).slice(0, 4)) {
        if (fs.existsSync(fp)) {
          try {
            const b64 = fs.readFileSync(fp).toString('base64')
            const ext = path.extname(fp).toLowerCase()
            const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
            blocks.push({ type: 'image', data: b64, mimeType })
          } catch { /* ignore */ }
        }
      }
      const runDsh = async (contentBlocks: Array<Record<string, unknown>>): Promise<string | null> => {
        const call = await dshLlm.prepareCall!({ provider: sel.provider, model: sel.model })
        let out = ''
        for await (const chunk of call.stream({
          ...call.config,
          system: sysPrompt,
          messages: [{ role: 'user', content: contentBlocks }],
        })) {
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
          if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) return null
        }
        return out
      }
      let rawText: string | null = null
      try { rawText = await runDsh(blocks) } catch { rawText = null }
      if (rawText === null && blocks.length > 1) {
        try { rawText = await runDsh([{ type: 'text', text: userPrompt }]) } catch { rawText = null }
      }
      if (rawText) {
        const m = rawText.match(/\{[\s\S]*\}/)
        if (m) {
          try {
            const parsed = JSON.parse(m[0]) as {
              title?: string
              summary?: string
              bullets?: unknown[]
              searchTerms?: unknown[]
            }
            if (typeof parsed.title === 'string' && parsed.title.trim()) expTitle = `✨ ${parsed.title.trim()}`
            if (typeof parsed.summary === 'string' && parsed.summary.trim()) expSummary = parsed.summary.trim()
            if (Array.isArray(parsed.bullets)) expBullets = parsed.bullets.map(String).filter(Boolean)
            if (Array.isArray(parsed.searchTerms)) extraSearchTerms = parsed.searchTerms.map(String).filter(Boolean)
          } catch {
            expSummary = rawText.trim()
          }
        } else {
          expSummary = rawText.trim()
        }
      }
    }

    if (!expSummary) {
      expSummary = `已按要求「${trimmed}」基于原笔记《${video.title}》整理扩展要点。`
      expBullets = video.keyPoints.slice(0, 3)
    }

    const newChapter = {
      title: expTitle,
      startSec: video.durationSec || 0,
      endSec: video.durationSec || 0,
      summary: expSummary,
      bullets: expBullets,
      ...(video.keyframes?.[0] ? { keyframePath: video.keyframes[0] } : {}),
    }
    const mergedChapters = [...(video.chapters ?? []), newChapter]
    this.repo.updateVideoContent(videoId, { chapters: mergedChapters })

    let mergedEnrichments = [...(video.enrichments ?? [])]
    if (options?.enrichOnline !== false) {
      try {
        const out = await this.webEnricher.enrich({
          title: `${video.title} ${trimmed}`,
          summary: `${expSummary}\n${video.summary}`,
          transcript: video.transcript,
          tags: [...(video.tags ?? []), ...extraSearchTerms],
          mentionNames: [...existingEntities.map(e => e.entity.name), ...extraSearchTerms],
        })
        const seenUrl = new Set(mergedEnrichments.map(e => e.url.toLowerCase()))
        for (const item of out.enrichments) {
          if (item.url && !seenUrl.has(item.url.toLowerCase())) {
            seenUrl.add(item.url.toLowerCase())
            mergedEnrichments.push(item)
          }
        }
        for (const repoInfo of out.discoveredRepos) {
          const entity = this.repo.upsertEntity({
            kind: 'github_repo',
            name: repoInfo.fullName,
            canonicalUrl: repoInfo.htmlUrl || `https://github.com/${repoInfo.fullName}`,
            repoFullName: repoInfo.fullName,
            description: repoInfo.description,
            language: repoInfo.language,
            stars: repoInfo.stars,
            topics: repoInfo.topics,
            enrichedAt: new Date().toISOString(),
          })
          this.repo.upsertEdge({
            sourceType: 'video',
            sourceId: video.id,
            relation: 'RELATED',
            targetType: 'entity',
            targetId: entity.id,
            aspect: '按要求联网扩展',
            note: repoInfo.description || `按要求「${trimmed}」推荐的开源仓库`,
          })
        }
        this.repo.updateVideoEnrichments(videoId, mergedEnrichments.slice(0, 12))
      } catch {
        /* enrichment is best-effort */
      }
    }

    this.mdSync.syncForVideo(videoId)
    const updated = this.repo.getVideoById(videoId)!
    return {
      video: updated,
      chapter: newChapter,
      enrichmentsCount: (updated.enrichments ?? []).length,
    }
  }

  async collectAndOptionallyAnalyze(req: CollectRequest): Promise<{
    collected: CollectedMediaItem[]
    analyzed: PipelineRunResult[]
  }> {
    const collected = await this.collector.collect(req)
    const analyzed: PipelineRunResult[] = []
    const settings = this.getModelSettings()
    const analysisMode = req.analysisMode ?? settings.defaultAnalysisMode
    if (req.autoAnalyze !== false) {
      for (const item of collected) {
        const res = await this.pipeline.processCollectedItem(item, {
          keepVideo: req.keepVideo,
          analysisMode,
          visualMaxKeyframes: settings.visualMaxKeyframes,
          customPrompt: req.customPrompt,
          analyzeImages: req.analyzeImages,
          forceVerify: req.distillSkill === true,
          skipAutoDistill: req.distillSkill === true,
        })
        analyzed.push(res)
      }
    } else {
      for (const item of collected) {
        const account = this.repo.upsertAccount({
          platform: item.platform,
          externalId: item.accountExternalId || item.accountName,
          name: item.accountName,
          profileUrl: item.accountProfileUrl ?? '',
        })
        this.repo.upsertVideo({
          platform: item.platform,
          externalVideoId: item.externalVideoId,
          accountId: account.id,
          title: item.title,
          description: item.description,
          pinnedComments: item.pinnedComments,
          sourceUrl: item.sourceUrl,
          publishedAt: item.publishedAt,
          durationSec: item.durationSec,
          captureMode: item.captureMode,
          localVideoPath: item.localVideoPath,
          keepVideo: req.keepVideo ?? false,
          status: 'collected',
        })
      }
    }
    return { collected, analyzed }
  }

  async ingestItem(
    item: CollectedMediaItem,
    options?: {
      keepVideo?: boolean
      prebuiltTranscript?: string
      analysisMode?: AnalysisMode
      visualMaxKeyframes?: number
      customPrompt?: string
    },
  ): Promise<PipelineRunResult> {
    const settings = this.getModelSettings()
    return this.pipeline.processCollectedItem(item, {
      ...options,
      analysisMode: options?.analysisMode ?? settings.defaultAnalysisMode,
      visualMaxKeyframes: options?.visualMaxKeyframes ?? settings.visualMaxKeyframes,
    })
  }

  async enrichExistingVideo(videoId: string): Promise<{ video: NonNullable<ReturnType<VideoKbRepository['getVideoById']>>; enrichmentsCount: number; discoveredReposCount: number }> {
    const video = this.repo.getVideoById(videoId)
    if (!video) fail('NOT_FOUND', `未找到视频：${videoId}`)
    const existingEntities = this.repo.getEntitiesForVideo(videoId)
    const out = await this.webEnricher.enrich({
      title: video.title,
      summary: video.summary,
      transcript: video.transcript,
      tags: video.tags ?? [],
      mentionNames: existingEntities.map(e => e.entity.name),
      existingRepoFullNames: existingEntities.map(e => e.entity.repoFullName).filter((x): x is string => Boolean(x)),
    })

    for (const repoInfo of out.discoveredRepos) {
      const entity = this.repo.upsertEntity({
        kind: 'github_repo',
        name: repoInfo.fullName,
        canonicalUrl: repoInfo.htmlUrl || `https://github.com/${repoInfo.fullName}`,
        repoFullName: repoInfo.fullName,
        description: repoInfo.description,
        language: repoInfo.language,
        stars: repoInfo.stars,
        topics: repoInfo.topics,
        enrichedAt: new Date().toISOString(),
      })
      this.repo.upsertEdge({
        sourceType: 'video',
        sourceId: video.id,
        relation: 'RELATED',
        targetType: 'entity',
        targetId: entity.id,
        aspect: '联网推荐开源项目',
        note: repoInfo.description || `与视频相关的开源仓库 ${repoInfo.fullName}`,
      })
    }

    const updated = this.repo.updateVideoEnrichments(videoId, out.enrichments) ?? video
    this.mdSync.syncForVideo(videoId)
    return {
      video: updated,
      enrichmentsCount: out.enrichments.length,
      discoveredReposCount: out.discoveredRepos.length,
    }
  }

  async analyzeExistingVideo(
    videoId: string,
    prebuiltTranscript?: string,
    analysisMode?: AnalysisMode,
  ): Promise<PipelineRunResult> {
    const video = this.repo.getVideoById(videoId)
    if (!video) fail('NOT_FOUND', `未找到视频：${videoId}`)
    const account = this.repo.getAccountById(video.accountId)
    const settings = this.getModelSettings()
    const resolvedMode = analysisMode ?? video.analysisMode ?? settings.defaultAnalysisMode
    const effectivePrebuilt = prebuiltTranscript !== undefined
      ? prebuiltTranscript
      : (resolvedMode === 'visual-only' && video.analysisMode !== 'visual-only'
        ? undefined
        : (video.transcript || undefined))
    return this.pipeline.processCollectedItem(
      {
        platform: video.platform,
        externalVideoId: video.externalVideoId,
        accountExternalId: account?.externalId ?? video.accountId,
        accountName: account?.name ?? '未知博主',
        accountProfileUrl: account?.profileUrl ?? '',
        title: video.title,
        description: video.description,
        pinnedComments: video.pinnedComments,
        sourceUrl: video.sourceUrl,
        publishedAt: video.publishedAt,
        durationSec: video.durationSec,
        captureMode: video.captureMode,
        localVideoPath: video.localVideoPath,
        keyframes: video.keyframes,
      },
      {
        keepVideo: video.keepVideo,
        prebuiltTranscript: effectivePrebuilt,
        analysisMode: resolvedMode,
        visualMaxKeyframes: settings.visualMaxKeyframes,
      },
    )
  }

  async doctor(): Promise<Record<string, unknown>> {
    const [adb, scrcpy, ffmpeg, ytDlp, python3, devices] = await Promise.all([
      probeBinary(this.config.android.adbPath, ['version']),
      probeBinary(this.config.android.scrcpyPath, ['--version']),
      probeBinary(this.config.media.ffmpegPath, ['-version']),
      probeBinary(this.config.media.ytDlpPath, ['--version']),
      probeBinary('python3', ['--version']),
      this.android.listDevices(),
    ])
    return {
      ok: true,
      paths: {
        dataRoot: this.config.dataRoot,
        vaultRoot: this.config.vaultRoot,
        mediaRoot: this.config.mediaRoot,
        dbPath: this.config.dbPath,
      },
      binaries: { adb, scrcpy, ffmpeg, ytDlp, python3 },
      androidDevices: devices,
      providers: {
        captureMode: this.config.defaultCaptureMode,
        asr: this.asr.name,
        llm: this.llm.name,
        embedding: this.embedding.name,
        embeddingDims: this.embedding.dimensions,
        githubOnlineEnrich: this.config.github.enrichOnline,
        sqliteVecLoaded: this.db.sqliteVecLoaded,
      },
      stats: this.repo.getStats(),
      hints: [
        ...(!adb.available ? ['建议安装 ADB：brew install android-platform-tools'] : []),
        ...(!scrcpy.available ? ['建议安装 scrcpy：brew install scrcpy'] : []),
        ...(devices.length === 0 ? ['暂未检测到在线安卓设备，请开启 USB 调试后连接数据线，或使用 direct-url 模式'] : []),
      ],
    }
  }

  detectObsidianApp(): { installed: boolean; appPath: string | null } {
    const candidates = process.platform === 'darwin'
      ? ['/Applications/Obsidian.app', path.join(os.homedir(), 'Applications', 'Obsidian.app')]
      : process.platform === 'win32'
        ? [path.join(process.env.LOCALAPPDATA || '', 'Obsidian', 'Obsidian.exe')]
        : ['/usr/bin/obsidian', '/usr/local/bin/obsidian', '/opt/Obsidian/obsidian', '/snap/bin/obsidian']
    const found = candidates.find(p => p && fs.existsSync(p)) ?? null
    return { installed: Boolean(found), appPath: found }
  }

  async openInObsidian(absPath?: string): Promise<{ opened: boolean; target: string; uri: string }> {
    const obs = this.detectObsidianApp()
    if (!obs.installed) {
      fail(
        'OBSIDIAN_NOT_INSTALLED',
        '本机尚未安装 Obsidian 桌面端。你可以先前往 https://obsidian.md/download 安装，或点击「在访达/文件夹中打开」直接查看 Markdown 知识库。',
      )
    }
    this.mdSync.syncObsidianGraphConfig()
    const target = absPath && absPath.trim() ? path.resolve(absPath.trim()) : path.resolve(this.config.vaultRoot)
    const uri = `obsidian://open?path=${encodeURIComponent(target)}`
    if (process.platform === 'darwin') {
      await execFileAsync('open', [uri], { timeout: 6000, env: buildChildProcessEnv() })
    } else if (process.platform === 'win32') {
      await execFileAsync('cmd', ['/c', 'start', '', uri], { timeout: 6000, env: buildChildProcessEnv() })
    } else {
      await execFileAsync('xdg-open', [uri], { timeout: 6000, env: buildChildProcessEnv() })
    }
    return { opened: true, target, uri }
  }

  async revealInFinder(absPath?: string): Promise<{ opened: boolean; target: string }> {
    const raw = absPath && absPath.trim() ? path.resolve(absPath.trim()) : path.resolve(this.config.vaultRoot)
    const target = fs.existsSync(raw) ? raw : path.resolve(this.config.vaultRoot)
    fs.mkdirSync(path.resolve(this.config.vaultRoot), { recursive: true })
    if (process.platform === 'darwin') {
      const args = fs.existsSync(target) && fs.statSync(target).isFile() ? ['-R', target] : [target]
      await execFileAsync('open', args, { timeout: 6000, env: buildChildProcessEnv() })
    } else if (process.platform === 'win32') {
      await execFileAsync('explorer', [target], { timeout: 6000, env: buildChildProcessEnv() })
    } else {
      await execFileAsync('xdg-open', [target], { timeout: 6000, env: buildChildProcessEnv() })
    }
    return { opened: true, target }
  }

  /**
   * 知识图谱右侧检查器 AI Agent 深度剖析：检索本地知识库并可选叠加互联网（GitHub + DuckDuckGo）搜索，综合输出结构化简报。
   */
  async analyzeGraphNodeBrief(input: {
    nodeType: GraphNodeType
    nodeId: string
    label?: string
    includeWeb?: boolean
  }): Promise<{
    title: string
    nodeType: GraphNodeType
    nodeId: string
    overview: string
    localSynthesis: string
    webInsights: string
    actionableTips: string[]
    relatedVideos: Array<{ id: string; title: string; accountName: string; summary: string; platform: string }>
    webSources: Array<{ name: string; url: string; reason: string; stars?: number; kind: string }>
    usedWeb: boolean
    usedAi: boolean
  }> {
    let resolvedTitle = input.label?.trim() || input.nodeId
    let localVideoList: ReturnType<VideoKbRepository['listVideos']> = []
    let wikiExcerpt = ''

    if (input.nodeType === 'entity') {
      const entity = this.repo.getEntityById(input.nodeId)
      if (entity) resolvedTitle = entity.name
      localVideoList = this.repo.getVideosForEntityTree(input.nodeId).map(x => x.video)
      const wiki = this.repo.getEvergreenWiki(input.nodeId)
      if (wiki?.markdownBody) wikiExcerpt = wiki.markdownBody.slice(0, 1200)
    } else if (input.nodeType === 'category') {
      const cat = this.repo.listCategories().find(c => c.id === input.nodeId)
      if (cat) resolvedTitle = cat.name
      localVideoList = this.repo.listVideos({ categoryId: input.nodeId, limit: 12 })
    } else if (input.nodeType === 'video') {
      const v = this.repo.getVideoById(input.nodeId)
      if (v) {
        resolvedTitle = v.title
        localVideoList = [v]
      }
    } else if (input.nodeType === 'account') {
      const acc = this.repo.getAccountById(input.nodeId)
      if (acc) resolvedTitle = acc.name
      localVideoList = this.repo.listVideos({ accountId: input.nodeId, limit: 12 })
    }

    // Supplement with hybrid RAG search across the entire local knowledge base
    const ragHits = await this.repo.hybridSearch({ query: resolvedTitle, mode: 'hybrid', limit: 6 }, this.embedding).catch(() => [])
    const videoMap = new Map<string, (typeof localVideoList)[number]>()
    for (const v of localVideoList) videoMap.set(v.id, v)
    for (const h of ragHits) {
      if (!videoMap.has(h.video.id)) videoMap.set(h.video.id, h.video)
    }
    const mergedVideos = [...videoMap.values()].slice(0, 10)

    const localContextLines = mergedVideos.map((v, idx) =>
      `[笔记${idx + 1}] 《${v.title}》（${v.accountName || v.accountId}）\n摘要：${v.summary}\n要点：${(v.keyPoints || []).slice(0, 4).join('；')}`,
    )

    // Optional live internet enrichment (GitHub + DuckDuckGo)
    let webSources: Array<{ name: string; url: string; reason: string; stars?: number; kind: string }> = []
    if (input.includeWeb) {
      try {
        const enriched = await this.webEnricher.enrich({
          title: resolvedTitle,
          summary: mergedVideos[0]?.summary || resolvedTitle,
          transcript: mergedVideos.flatMap(v => v.keyPoints || []).slice(0, 6).join('；'),
          tags: [resolvedTitle],
          mentionNames: [resolvedTitle],
        })
        webSources = (enriched.enrichments ?? []).slice(0, 6).map(e => ({
          name: e.name,
          url: e.url,
          reason: e.reason || e.description || '',
          stars: e.stars,
          kind: e.kind,
        }))
      } catch {
        webSources = []
      }
    }

    const fallbackOverview = mergedVideos.length > 0
      ? `「${resolvedTitle}」在你的本地多媒体知识库中共关联 ${mergedVideos.length} 篇笔记，涵盖 ${mergedVideos.slice(0, 3).map(v => `《${v.title}》`).join('、')} 等核心内容。`
      : `「${resolvedTitle}」是知识图谱中的节点，目前本地直接关联笔记较少，建议结合联网检索或收藏相关内容扩充。`
    const fallbackLocal = mergedVideos.length > 0
      ? mergedVideos.slice(0, 5).map((v, i) => `${i + 1}. **${v.title}**：${v.summary || (v.keyPoints || [])[0] || ''}`).join('\n')
      : '暂无本地笔记摘要。'
    const fallbackWeb = webSources.length > 0
      ? webSources.map(w => `- **${w.name}**${w.stars ? ` (★${w.stars})` : ''}：${w.reason}`).join('\n')
      : (input.includeWeb ? '本次联网检索未返回新的公开扩展资源。' : '')
    const fallbackTips = [
      ...(mergedVideos[0]?.keyPoints?.slice(0, 2) ?? []),
      `可在图谱中双击「${resolvedTitle}」下钻查看关联子网络，或一键生成常青主题 Wiki 沉淀长期笔记。`,
    ].slice(0, 3)

    let usedAi = false
    let overview = fallbackOverview
    let localSynthesis = fallbackLocal
    let webInsights = fallbackWeb
    let actionableTips = fallbackTips

    const llm = this.getDshLlmFn?.()
    const selector = this.resolveDefaultSummaryModel()
    if (llm && typeof llm.prepareCall === 'function' && selector?.provider && selector?.model) {
      try {
        const system = [
          '你是多媒体知识库的 AI 知识研究 Agent。请综合用户本地知识库笔记与（可选的）互联网检索结果，对目标知识点/项目生成一份高密度、结构化、简体中文的深度剖析简报。',
          '严格返回 JSON（不要 markdown 代码块包裹）：',
          '{"overview":"2-3句精准定义与核心定位","localSynthesis":"提炼本地多篇笔记的共识、核心干货与脉络（支持简短分点）","webInsights":"结合联网检索补充的前沿趋势、推荐开源项目或对比视角（若无联网结果返回空字符串）","actionableTips":["可执行建议1","可执行建议2","可执行建议3"]}',
        ].join('\n')
        const user = [
          `目标节点：${resolvedTitle}（类型：${input.nodeType}）`,
          wikiExcerpt ? `【已有常青 Wiki 节选】：\n${wikiExcerpt}` : '',
          `【本地知识库关联笔记（${mergedVideos.length} 篇）】：\n${localContextLines.join('\n\n') || '无'}`,
          input.includeWeb
            ? `【实时互联网检索结果（GitHub + 全网）】：\n${webSources.map(w => `- ${w.name} (${w.url}): ${w.reason}`).join('\n') || '未检索到额外结果'}`
            : '【联网检索】：未开启',
        ].filter(Boolean).join('\n\n')

        const call = await llm.prepareCall(selector)
        let raw = ''
        for await (const chunk of call.stream({
          ...call.config,
          system,
          messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        })) {
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
          if (chunk.type === 'finish' && chunk.reason?.kind === 'error') break
        }
        const stripped = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
        const s = stripped.indexOf('{')
        const e = stripped.lastIndexOf('}')
        if (s !== -1 && e > s) {
          const parsed = JSON.parse(stripped.slice(s, e + 1)) as {
            overview?: string
            localSynthesis?: string
            webInsights?: string
            actionableTips?: string[]
          }
          if (parsed.overview) overview = String(parsed.overview).trim()
          if (parsed.localSynthesis) localSynthesis = String(parsed.localSynthesis).trim()
          if (typeof parsed.webInsights === 'string') webInsights = parsed.webInsights.trim()
          if (Array.isArray(parsed.actionableTips) && parsed.actionableTips.length > 0) {
            actionableTips = parsed.actionableTips.map(String).filter(Boolean).slice(0, 4)
          }
          usedAi = true
        }
      } catch {
        // Fallback to structured heuristic summary
      }
    }

    return {
      title: resolvedTitle,
      nodeType: input.nodeType,
      nodeId: input.nodeId,
      overview,
      localSynthesis,
      webInsights,
      actionableTips,
      relatedVideos: mergedVideos.slice(0, 6).map(v => ({
        id: v.id,
        title: v.title,
        accountName: v.accountName || v.accountId,
        summary: v.summary || '',
        platform: v.platform,
      })),
      webSources,
      usedWeb: Boolean(input.includeWeb),
      usedAi,
    }
  }

  async completeTextWithDshLlm(system: string, user: string): Promise<string | null> {
    const llm = this.getDshLlmFn?.()
    const selector = this.resolveDefaultSummaryModel()
    if (!llm || typeof llm.prepareCall !== 'function' || !selector?.provider || !selector?.model) {
      return null
    }
    try {
      const call = await llm.prepareCall(selector)
      let raw = ''
      for await (const chunk of call.stream({
        ...call.config,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      })) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
        if (chunk.type === 'finish' && chunk.reason?.kind === 'error') break
      }
      return raw.trim() || null
    } catch {
      return null
    }
  }

  /**
   * 图谱节点右侧检查器：基于本地知识 + 可选实时联网搜索的多轮 Agent 追问。
   */
  async chatWithGraphNode(input: {
    nodeType: GraphNodeType
    nodeId: string
    label?: string
    brief?: string
    history?: GraphChatMessage[]
    question: string
    includeWeb?: boolean
  }): Promise<{
    answer: string
    usedWeb: boolean
    webRefs: Array<{ title: string; url: string; snippet: string }>
    usedAi: boolean
  }> {
    const question = input.question.trim()
    if (!question) fail('INVALID_INPUT', '追问内容不能为空')

    const title = (input.label || input.nodeId).trim()
    const hits = await this.repo.hybridSearch(
      { query: `${title} ${question}`, mode: 'hybrid', libraryStatus: 'verified', limit: 5 },
      this.embedding,
    ).catch(() => [])

    const webRefs: Array<{ title: string; url: string; snippet: string }> = []
    if (input.includeWeb) {
      try {
        const res = await searchDuckDuckGoWeb(`${title} ${question}`, 4)
        for (const r of res) webRefs.push({ title: r.title, url: r.url, snippet: r.snippet })
      } catch {
        // Ignore network errors
      }
    }

    const localCtx = hits.map((h, i) => (
      `[本地笔记${i + 1}] 《${h.video.title}》：${h.video.summary.slice(0, 180)}${h.video.keyPoints[0] ? `；要点：${h.video.keyPoints.slice(0, 3).join('；')}` : ''}`
    )).join('\n')

    const historyBlock = (input.history ?? []).slice(-6).map(m => (
      `${m.role === 'user' ? '用户' : 'Agent'}：${m.content}`
    )).join('\n')

    const system = [
      '你是多媒体知识库的图谱研究 Agent。请基于当前图谱节点的本地知识库资料、历史对话上下文及（可选的）互联网检索结果，精准、深入地回答用户的追问。',
      '使用清晰的简体中文 Markdown 分点作答，必要时给出对比、命令/配置示例或行动建议。',
    ].join('\n')
    const user = [
      `当前研究节点：${title}（类型：${input.nodeType}）`,
      input.brief ? `【节点初始剖析】：\n${input.brief.slice(0, 1000)}` : '',
      localCtx ? `【本地知识库相关笔记】：\n${localCtx}` : '',
      webRefs.length > 0 ? `【实时联网参考】：\n${webRefs.map(w => `- ${w.title} (${w.url}): ${w.snippet}`).join('\n')}` : '',
      historyBlock ? `【前序追问历史】：\n${historyBlock}` : '',
      `【本轮用户追问】：${question}`,
    ].filter(Boolean).join('\n\n')

    const aiReply = await this.completeTextWithDshLlm(system, user)
    if (aiReply) {
      return { answer: aiReply, usedWeb: webRefs.length > 0, webRefs, usedAi: true }
    }

    const fallbackLines = [
      `围绕节点「${title}」与问题「${question}」，基于本地知识库整理如下：`,
      ...(hits.length > 0
        ? hits.slice(0, 3).map((h, i) => `${i + 1}. **《${h.video.title}》**：${h.video.summary.slice(0, 160)}`)
        : ['- 当前本地知识库暂无直接命中该细分问题的笔记，建议开启联网检索或补充相关资料。']),
      ...(webRefs.length > 0
        ? ['', '**🌐 联网参考**：', ...webRefs.map(w => `- [${w.title}](${w.url})：${w.snippet}`)]
        : []),
    ]
    return {
      answer: fallbackLines.join('\n'),
      usedWeb: webRefs.length > 0,
      webRefs,
      usedAi: false,
    }
  }

  /**
   * 将图谱节点初始剖析 + 多轮追问对话由 AI 润色提炼为结构化正式文章入库，挂回原节点并可选归入专题/学习课程。
   */
  async saveGraphNodeChatAsArticle(input: {
    nodeType: GraphNodeType
    nodeId: string
    label?: string
    brief?: string
    messages: GraphChatMessage[]
    title?: string
    targetTopicId?: string
  }) {
    const nodeLabel = (input.label || input.nodeId).trim()
    const transcriptRaw = [
      input.brief ? `【节点剖析】\n${input.brief}` : '',
      ...input.messages.map(m => `${m.role === 'user' ? '### 追问' : '### 解答'}\n${m.content}`),
    ].filter(Boolean).join('\n\n')

    const defaultTitle = input.title?.trim() || `${nodeLabel} · 图谱深度追问沉淀`
    let title = defaultTitle
    let summary = `围绕知识图谱节点「${nodeLabel}」展开 ${Math.max(1, Math.ceil(input.messages.length / 2))} 轮深度追问后沉淀的结构化研究文章。`
    let keyPoints = input.messages
      .filter(m => m.role === 'user')
      .map(m => `探讨问题：${m.content.slice(0, 60)}`)
      .slice(0, 6)
    let markdown = `# ${title}\n\n${transcriptRaw}`

    const system = [
      '你是知识沉淀编辑专家。请将图谱节点的初始剖析与多轮追问对话，润色整理成一篇逻辑严密、可直接入库的简体中文结构化知识文章。',
      '严格输出 JSON（不要 markdown 代码块）：',
      '{"title":"精炼文章标题","summary":"120-200字摘要","keyPoints":["要点1","要点2","要点3"],"markdown":"结构化 Markdown 正文"}',
    ].join('\n')
    const aiRaw = await this.completeTextWithDshLlm(system, `节点：${nodeLabel}\n\n对话记录：\n${transcriptRaw.slice(0, 6000)}`)
    if (aiRaw) {
      try {
        const stripped = aiRaw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
        const s = stripped.indexOf('{')
        const e = stripped.lastIndexOf('}')
        if (s !== -1 && e > s) {
          const parsed = JSON.parse(stripped.slice(s, e + 1)) as Record<string, unknown>
          if (typeof parsed.title === 'string' && parsed.title.trim()) title = parsed.title.trim()
          if (typeof parsed.summary === 'string' && parsed.summary.trim()) summary = parsed.summary.trim()
          if (Array.isArray(parsed.keyPoints) && parsed.keyPoints.length > 0) keyPoints = parsed.keyPoints.map(String).slice(0, 8)
          if (typeof parsed.markdown === 'string' && parsed.markdown.trim()) markdown = parsed.markdown.trim()
        }
      } catch {
        // Fallback to structured transcript
      }
    }

    const account = this.repo.upsertAccount({
      platform: 'note',
      externalId: 'graph-agent-research',
      name: '图谱追问 Agent',
    })
    const video = this.repo.upsertVideo({
      platform: 'note',
      externalVideoId: `graph-chat-${crypto.randomBytes(5).toString('hex')}`,
      accountId: account.id,
      categoryId: input.nodeType === 'category' ? input.nodeId : 'other',
      title,
      description: `由图谱节点「${nodeLabel}」多轮追问沉淀`,
      sourceUrl: '',
      publishedAt: new Date().toISOString(),
      durationSec: 0,
      captureMode: 'direct-url',
      analysisMode: 'auto',
      transcript: markdown,
      summary,
      keyPoints: keyPoints.length > 0 ? keyPoints : [summary],
      status: 'analyzed',
      libraryStatus: 'verified',
      qualityScore: 4.2,
      valueTier: 'L2',
      curationNote: `图谱节点「${nodeLabel}」Agent 多轮追问沉淀`,
    })

    if (input.nodeType === 'entity') {
      this.repo.upsertEdge({
        sourceType: 'video',
        sourceId: video.id,
        relation: 'COVERS',
        targetType: 'entity',
        targetId: input.nodeId,
        note: '图谱多轮追问沉淀',
      })
    } else if (input.nodeType === 'video') {
      this.repo.upsertEdge({
        sourceType: 'video',
        sourceId: video.id,
        relation: 'RELATED',
        targetType: 'video',
        targetId: input.nodeId,
        note: '图谱追问延伸',
      })
    }

    if (input.targetTopicId) {
      this.repo.addVideoToTopic(input.targetTopicId, video.id, '图谱追问沉淀')
      this.mdSync.syncTopicFolder(input.targetTopicId)
    }

    this.mdSync.syncForVideo(video.id)
    return this.repo.getVideoById(video.id) ?? video
  }

  /**
   * 专题库 / 学习库：导入 .md / .txt / .xmind / .mm 笔记或思维导图并落入原子库 + 挂入当前专题/课程。
   */
  importNoteOrMindMapToTopic(topicId: string, input: {
    filename?: string
    title?: string
    contentText?: string
    contentBase64?: string
    saveAsTopicMindMap?: boolean
  }) {
    const topic = this.repo.getTopicById(topicId)
    if (!topic) fail('NOT_FOUND', `专题/课程不存在：${topicId}`)

    const parsed = parseImportedNoteOrMindMap(input)
    const account = this.repo.upsertAccount({
      platform: 'note',
      externalId: 'local-note-import',
      name: '本地笔记/导图导入',
    })
    const video = this.repo.upsertVideo({
      platform: 'note',
      externalVideoId: `import-${crypto.randomBytes(5).toString('hex')}`,
      accountId: account.id,
      categoryId: 'other',
      title: parsed.title,
      description: `导入自 ${input.filename || parsed.format}（所属：${topic.name}）`,
      sourceUrl: '',
      publishedAt: new Date().toISOString(),
      durationSec: 0,
      captureMode: 'local-upload',
      analysisMode: 'auto',
      transcript: parsed.markdown,
      summary: parsed.summary,
      keyPoints: parsed.keyPoints,
      status: 'analyzed',
      libraryStatus: 'verified',
      qualityScore: 4.0,
      valueTier: 'L2',
      curationNote: `导入 ${parsed.format.toUpperCase()} 至「${topic.name}」`,
    })
    this.repo.addVideoToTopic(topicId, video.id, `导入(${parsed.format})`)
    if (parsed.format === 'xmind' || parsed.format === 'mm' || input.saveAsTopicMindMap) {
      this.repo.updateTopic(topicId, { mindmap: parsed.mindmap })
    }
    this.mdSync.syncForVideo(video.id)
    this.mdSync.syncTopicFolder(topicId)
    return { video: this.repo.getVideoById(video.id) ?? video, parsed }
  }

  /**
   * 专题库 ↔ 学习库一键互转/共享笔记（零复制原子笔记，自动防重名冲突）。
   */
  cloneTopicToKind(sourceTopicId: string, targetKind: TopicKind, customName?: string) {
    const src = this.repo.getTopicById(sourceTopicId)
    if (!src) fail('NOT_FOUND', `源专题/课程不存在：${sourceTopicId}`)
    const suffix = targetKind === 'learning' ? ' · 学习课程' : ' · 专题研究'
    const baseName = customName?.trim() || `${src.name}${suffix}`
    const existingNames = new Set(this.repo.listTopics().map(t => t.name))
    let finalName = baseName
    let idx = 2
    while (existingNames.has(finalName)) {
      finalName = `${baseName} (${idx++})`
    }
    const created = this.repo.upsertTopic({
      name: finalName,
      description: src.description,
      kind: targetKind,
      goal: src.goal,
    })
    const videos = this.repo.getTopicVideos(sourceTopicId)
    for (const v of videos) {
      this.repo.addVideoToTopic(created.id, v.id, `关联自「${src.name}」`)
    }
    if (src.mindmap) {
      this.repo.updateTopic(created.id, { mindmap: src.mindmap })
    }
    this.mdSync.syncTopicFolder(created.id)
    return this.repo.getTopicById(created.id) ?? created
  }

  close(): void {
    this.digestService?.stopScheduler()
    if (this.autoExpandTimer) {
      clearInterval(this.autoExpandTimer)
      this.autoExpandTimer = null
    }
    this.db.close()
  }
}
