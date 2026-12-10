import crypto from 'node:crypto'
import type {
  AnalysisMode,
  CaptureMode,
  EntityKind,
  GraphNodeType,
  Platform,
  SynthesisFormat,
} from '../shared/types.ts'
import type { VideoKbApplication } from './application.ts'

export interface DshToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render(args: unknown, value: unknown): Array<{ type: 'text'; text: string }>
  }
  execute(args: unknown, exec?: { signal?: AbortSignal; agent?: unknown }): Promise<unknown>
}

async function envelope<T>(fn: () => Promise<T>): Promise<{
  requestId: string
  ok: boolean
  data?: T
  error?: { code: string; message: string }
}> {
  const requestId = crypto.randomUUID()
  try {
    const data = await fn()
    return { requestId, ok: true, data }
  } catch (cause) {
    const code = (cause as { code?: string })?.code ?? 'INTERNAL_ERROR'
    const message = cause instanceof Error ? cause.message : String(cause)
    return { requestId, ok: false, error: { code, message } }
  }
}

const OUTPUT_SCHEMA = {
  type: 'object',
  required: ['requestId', 'ok'],
  properties: {
    requestId: { type: 'string' },
    ok: { type: 'boolean' },
    data: {},
    error: { type: 'object' },
  },
}

const renderJson = (_args: unknown, value: unknown) => [
  { type: 'text' as const, text: JSON.stringify(value, null, 2) },
]

export function createVideoKbTools(app: VideoKbApplication): DshToolDefinition[] {
  return [
    {
      name: 'vkb_collect',
      description: '采集抖音、B站视频或小红书、知乎、微信公众号及任意互联网网址，支持自动多模态解析入库与同步蒸馏 Agent Skill。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['platform'],
        properties: {
          platform: { type: 'string', enum: ['douyin', 'bilibili', 'xiaohongshu', 'zhihu', 'web'] },
          mode: { type: 'string', enum: ['hybrid', 'scrcpy-only', 'direct-url'] },
          accountName: { type: 'string' },
          url: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
          recordDurationSec: { type: 'integer', minimum: 3, maximum: 3600 },
          autoAnalyze: { type: 'boolean' },
          analysisMode: { type: 'string', enum: ['audio-visual', 'visual-only', 'auto'] },
          keepVideo: { type: 'boolean' },
          customPrompt: { type: 'string', description: '可选：网页/小红书/知乎的自定义分析重点' },
          analyzeImages: { type: 'boolean', description: '可选：强制对网页/小红书配图调用视觉模型识图' },
          distillSkill: { type: 'boolean', description: '是否在入库后自动蒸馏生成标准 Agent Skill' },
          distillSkillPrompt: { type: 'string', description: '可选：蒸馏 Skill 的侧重点或命名要求' },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        const res = await app.collectAndOptionallyAnalyze({
          platform: args.platform as Platform,
          mode: args.mode as CaptureMode | undefined,
          accountName: typeof args.accountName === 'string' ? args.accountName : undefined,
          url: typeof args.url === 'string' ? args.url : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
          recordDurationSec: typeof args.recordDurationSec === 'number' ? args.recordDurationSec : undefined,
          autoAnalyze: typeof args.autoAnalyze === 'boolean' ? args.autoAnalyze : true,
          analysisMode: args.analysisMode as AnalysisMode | undefined,
          keepVideo: typeof args.keepVideo === 'boolean' ? args.keepVideo : undefined,
          customPrompt: typeof args.customPrompt === 'string' ? args.customPrompt : undefined,
          analyzeImages: args.analyzeImages === true,
        })
        if (args.distillSkill === true && res.analyzed[0]?.video.id) {
          const skill = await app.skillDistiller.distill({
            videoIds: [res.analyzed[0].video.id],
            prompt: typeof args.distillSkillPrompt === 'string' ? args.distillSkillPrompt : undefined,
          })
          return { ...res, skill }
        }
        return res
      }),
    },
    {
      name: 'vkb_analyze',
      description: '对已采集视频（按 videoId）或传入的视频素材执行多模态分析、GitHub项目提取、知识图谱建边、向量入库与 Obsidian Markdown 同步。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          videoId: { type: 'string' },
          transcript: { type: 'string' },
          analysisMode: { type: 'string', enum: ['audio-visual', 'visual-only', 'auto'] },
          item: { type: 'object' },
          keepVideo: { type: 'boolean' },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        const analysisMode = args.analysisMode as AnalysisMode | undefined
        if (typeof args.videoId === 'string') {
          return app.analyzeExistingVideo(
            args.videoId,
            typeof args.transcript === 'string' ? args.transcript : undefined,
            analysisMode,
          )
        }
        return app.ingestItem(args.item as Parameters<VideoKbApplication['ingestItem']>[0], {
          keepVideo: typeof args.keepVideo === 'boolean' ? args.keepVideo : undefined,
          prebuiltTranscript: typeof args.transcript === 'string' ? args.transcript : undefined,
          analysisMode,
        })
      }),
    },
    {
      name: 'vkb_search',
      description: '在多媒体知识库中执行混合检索（FTS5 全文 + 向量语义 RRF 融合），支持按平台、账号、分类、标签、GitHub 项目实体过滤。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string' },
          mode: { type: 'string', enum: ['hybrid', 'fts', 'vector'] },
          platform: { type: 'string', enum: ['douyin', 'bilibili'] },
          accountId: { type: 'string' },
          categoryId: { type: 'string' },
          tag: { type: 'string' },
          entityId: { type: 'string' },
          keepVideoOnly: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        return app.repo.hybridSearch(
          {
            query: typeof args.query === 'string' ? args.query : undefined,
            mode: (args.mode as 'hybrid' | 'fts' | 'vector' | undefined) ?? 'hybrid',
            platform: args.platform as Platform | undefined,
            accountId: typeof args.accountId === 'string' ? args.accountId : undefined,
            categoryId: typeof args.categoryId === 'string' ? args.categoryId : undefined,
            tag: typeof args.tag === 'string' ? args.tag : undefined,
            entityId: typeof args.entityId === 'string' ? args.entityId : undefined,
            keepVideoOnly: typeof args.keepVideoOnly === 'boolean' ? args.keepVideoOnly : undefined,
            limit: typeof args.limit === 'number' ? args.limit : 20,
          },
          app.embedding,
        )
      }),
    },
    {
      name: 'vkb_graph',
      description: '查询视频知识图谱：查看账号-视频-项目/知识点关联，或查看同一项目被多个账号/视频从不同角度或分集讲解的完整图谱。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          centerType: { type: 'string', enum: ['account', 'video', 'entity', 'category'] },
          centerId: { type: 'string' },
          depth: { type: 'integer', minimum: 1, maximum: 4 },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        const graph = app.repo.getGraphView({
          centerType: args.centerType as GraphNodeType | undefined,
          centerId: typeof args.centerId === 'string' ? args.centerId : undefined,
          depth: typeof args.depth === 'number' ? args.depth : 2,
        })
        const coveredBy = args.centerType === 'entity' && typeof args.centerId === 'string'
          ? app.repo.getVideosForEntity(args.centerId)
          : undefined
        return { graph, coveredBy }
      }),
    },
    {
      name: 'vkb_entities',
      description: '列出或搜索知识库中抽取沉淀的 GitHub 项目、资源链接与知识点实体库。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', enum: ['github_repo', 'resource_link', 'topic'] },
          query: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        return app.repo.listEntities({
          kind: args.kind as EntityKind | undefined,
          query: typeof args.query === 'string' ? args.query : undefined,
          limit: typeof args.limit === 'number' ? args.limit : 50,
        })
      }),
    },
    {
      name: 'vkb_retention',
      description: '管理原视频留存策略：为单条视频或一级分类开启/关闭永久保留本地 MP4，或执行一次按策略清理。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['set_video', 'set_category', 'sweep'] },
          videoId: { type: 'string' },
          categoryId: { type: 'string' },
          keep: { type: 'boolean' },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        if (args.action === 'set_video' && typeof args.videoId === 'string') {
          const updated = app.repo.setVideoKeepVideo(args.videoId, Boolean(args.keep))
          app.mdSync.syncForVideo(args.videoId)
          return updated
        }
        if (args.action === 'set_category' && typeof args.categoryId === 'string') {
          return app.repo.setCategoryKeepVideo(args.categoryId, Boolean(args.keep))
        }
        return app.retention.sweepAllAnalyzed()
      }),
    },
    {
      name: 'vkb_export_md',
      description: '将 SQLite 多媒体知识库同步导出为 Obsidian 友好的双向链接 Markdown 笔记（含 YAML Frontmatter 与 [[WikiLink]]）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          videoId: { type: 'string' },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        if (typeof args.videoId === 'string') {
          return app.mdSync.syncForVideo(args.videoId)
        }
        return app.mdSync.syncAll()
      }),
    },
    {
      name: 'vkb_synthesize',
      description: '按账号、标签、分类、开源项目或专题筛选知识，自动合成结构化知识讲解与总结文档，并导出 Markdown / PDF / PPTX 文件。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          accountId: { type: 'string' },
          categoryId: { type: 'string' },
          tag: { type: 'string' },
          entityId: { type: 'string' },
          topicId: { type: 'string' },
          formats: { type: 'array', items: { type: 'string', enum: ['markdown', 'pdf', 'pptx'] } },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        return app.synthesizeKnowledge({
          title: typeof args.title === 'string' ? args.title : undefined,
          accountId: typeof args.accountId === 'string' ? args.accountId : undefined,
          categoryId: typeof args.categoryId === 'string' ? args.categoryId : undefined,
          tag: typeof args.tag === 'string' ? args.tag : undefined,
          entityId: typeof args.entityId === 'string' ? args.entityId : undefined,
          topicId: typeof args.topicId === 'string' ? args.topicId : undefined,
          formats: Array.isArray(args.formats) ? args.formats as SynthesisFormat[] : ['markdown', 'pdf', 'pptx'],
        })
      }),
    },
    {
      name: 'vkb_ask',
      description: '基于多媒体知识库（支持按专题、领域、博主、标签或项目过滤）进行多源 RAG 知识问答，返回带 [来源1] 引用的回答。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['question'],
        properties: {
          question: { type: 'string' },
          topicId: { type: 'string' },
          categoryId: { type: 'string' },
          accountId: { type: 'string' },
          tag: { type: 'string' },
          entityId: { type: 'string' },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        return app.askKnowledge({
          question: String(args.question ?? ''),
          topicId: typeof args.topicId === 'string' ? args.topicId : undefined,
          categoryId: typeof args.categoryId === 'string' ? args.categoryId : undefined,
          accountId: typeof args.accountId === 'string' ? args.accountId : undefined,
          tag: typeof args.tag === 'string' ? args.tag : undefined,
          entityId: typeof args.entityId === 'string' ? args.entityId : undefined,
        })
      }),
    },
    {
      name: 'vkb_ingest_images',
      description: '分析 1 张或多张本地图片/截图的内容，提取文字、代码命令、网址与开源项目并自动联网扩展推荐，生成结构化图文知识笔记入库。支持传入自定义分析要求 prompt。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['imagePaths'],
        properties: {
          imagePaths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20 },
          title: { type: 'string' },
          accountName: { type: 'string' },
          prompt: { type: 'string', description: '用户指定的分析重点、格式或资源提取要求' },
          splitPerImage: { type: 'boolean', description: '是否每张图单独生成一篇笔记（默认 false，合并成 1 篇图文笔记）' },
          distillSkill: { type: 'boolean', description: '是否在入库后自动蒸馏生成标准 Agent Skill' },
          distillSkillPrompt: { type: 'string', description: '可选：蒸馏 Skill 的侧重点或命名要求' },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        const paths = Array.isArray(args.imagePaths) ? args.imagePaths.map(String).filter(Boolean) : []
        const jobs = app.startImageIngestJob({
          imagePaths: paths,
          title: typeof args.title === 'string' ? args.title : undefined,
          accountName: typeof args.accountName === 'string' ? args.accountName : undefined,
          prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
          splitPerImage: args.splitPerImage === true,
          distillSkill: args.distillSkill === true,
          distillSkillPrompt: typeof args.distillSkillPrompt === 'string' ? args.distillSkillPrompt : undefined,
        })
        return { jobs, queuedCount: jobs.length }
      }),
    },
    {
      name: 'vkb_consolidate_kb',
      description: '扫描或执行知识库防膨胀巩固整理（发现同义实体合并、知识森林上下位 BT/NT 补全与孤立噪点词清理）。默认 mode=scan 返回预览建议。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['scan', 'apply'], description: 'scan=仅扫描预览（默认），apply=执行自动高置信度整理' },
          useAi: { type: 'boolean', description: '是否启用 AI 语义巩固（默认 true）' },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        const plan = await app.consolidator.scanPlan({ useAi: args.useAi !== false })
        if (args.mode === 'apply') {
          const result = app.consolidator.applyPlan({
            merges: plan.merges.map(m => ({ sourceEntityId: m.sourceEntityId, targetEntityId: m.targetEntityId })),
            hierarchies: plan.hierarchies.map(h => ({
              childEntityId: h.childEntityId,
              parentEntityId: h.parentEntityId,
              parentName: h.parentName,
              reason: h.reason,
            })),
            pruneEntityIds: [],
          })
          return { plan, applied: result }
        }
        return { plan }
      }),
    },
    {
      name: 'vkb_evergreen_wiki',
      description: '查看或生成指定核心知识点的常青主题 Wiki 汇总页（自动聚合该主题及所有下位子知识点下的笔记并同步到 Obsidian 02_Evergreen_Wiki/）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['entityId'],
        properties: {
          entityId: { type: 'string', description: '核心知识点实体 ID（如 topic:昇腾）' },
          generate: { type: 'boolean', description: '是否立即生成或增量融合更新（默认 true）' },
          force: { type: 'boolean', description: '是否强制全量重新生成' },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        const entityId = String(args.entityId ?? '')
        if (args.generate === false) {
          return { wiki: app.repo.getEvergreenWiki(entityId) }
        }
        return { wiki: await app.evergreenWiki.generateOrUpdate(entityId, { force: args.force === true }) }
      }),
    },
    {
      name: 'vkb_distill_skill',
      description: '从指定视频/图文笔记、专题或核心知识点蒸馏生成标准 Agent Skill（SKILL.md + references/sources.md），或增量融合升级已有 Skill。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          videoIds: { type: 'array', items: { type: 'string' }, description: '要蒸馏的一篇或多篇笔记 ID' },
          topicId: { type: 'string', description: '按专题整组蒸馏' },
          entityId: { type: 'string', description: '按核心知识点（含所有下位子知识点）蒸馏' },
          prompt: { type: 'string', description: '可选：蒸馏侧重点或命名要求' },
          existingSkillId: { type: 'string', description: '可选：传入已有 Skill ID 执行增量演化升级' },
          preferredSlug: { type: 'string', description: '可选：自定义英文短横线 slug' },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        const skill = await app.skillDistiller.distill({
          videoIds: Array.isArray(args.videoIds) ? args.videoIds.map(String).filter(Boolean) : undefined,
          topicId: typeof args.topicId === 'string' ? args.topicId : undefined,
          entityId: typeof args.entityId === 'string' ? args.entityId : undefined,
          prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
          existingSkillId: typeof args.existingSkillId === 'string' ? args.existingSkillId : undefined,
          preferredSlug: typeof args.preferredSlug === 'string' ? args.preferredSlug : undefined,
        })
        return { skill }
      }),
    },
    {
      name: 'vkb_skills',
      description: '列出、查看、一键安装到 ~/.dsh/skills/ 或卸载 Skill 库中的标准 Agent Skill。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'install', 'uninstall'], description: '默认 list' },
          skillId: { type: 'string', description: 'get/install/uninstall 时必填' },
          slug: { type: 'string', description: 'install 时可选重命名 slug 以避开同名冲突' },
          status: { type: 'string', enum: ['draft', 'installed'] },
          query: { type: 'string' },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        const action = typeof args.action === 'string' ? args.action : 'list'
        if (action === 'get' && typeof args.skillId === 'string') {
          return { skill: app.repo.getSkillById(args.skillId) }
        }
        if (action === 'install' && typeof args.skillId === 'string') {
          return { skill: app.skillDistiller.installToDsh(args.skillId, typeof args.slug === 'string' ? args.slug : undefined) }
        }
        if (action === 'uninstall' && typeof args.skillId === 'string') {
          return { skill: app.skillDistiller.uninstallFromDsh(args.skillId) }
        }
        return {
          skills: app.repo.listSkills({
            status: args.status === 'draft' || args.status === 'installed' ? args.status : undefined,
            query: typeof args.query === 'string' ? args.query : undefined,
          }),
          dshSkillsRoot: app.skillDistiller.getDshSkillsRoot(),
        }
      }),
    },
    {
      name: 'vkb_ingest_url',
      description: '解析小红书笔记、知乎专栏/回答、微信公众号文章或任意互联网网址，自动本地化配图、按需多模态识图并构建多媒体知识库笔记与知识图谱。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['url'],
        properties: {
          url: { type: 'string', description: '小红书/知乎/公众号/GitHub 或任意互联网网址' },
          customPrompt: { type: 'string', description: '可选：自定义分析重点或提取要求' },
          analyzeImages: { type: 'boolean', description: '可选：是否强制调用视觉模型识别网页配图中的文字与步骤' },
          distillSkill: { type: 'boolean', description: '是否在入库后自动蒸馏生成标准 Agent Skill' },
          distillSkillPrompt: { type: 'string', description: '可选：蒸馏 Skill 的侧重点或命名要求' },
        },
      },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        const args = (raw ?? {}) as Record<string, unknown>
        const url = String(args.url ?? '').trim()
        const job = app.startCollectJob({
          platform: 'web',
          url,
          customPrompt: typeof args.customPrompt === 'string' ? args.customPrompt : undefined,
          analyzeImages: args.analyzeImages === true,
          distillSkill: args.distillSkill === true,
          distillSkillPrompt: typeof args.distillSkillPrompt === 'string' ? args.distillSkillPrompt : undefined,
        })
        return { job }
      }),
    },
    {
      name: 'vkb_doctor',
      description: '诊断当前环境的 ADB、在线安卓设备、scrcpy、ffmpeg、yt-dlp、SQLite/向量引擎以及各模型 Provider 状态。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: { schema: OUTPUT_SCHEMA, render: renderJson },
      execute: (_raw, exec) => envelope(async () => {
        exec?.signal?.throwIfAborted()
        return app.doctor()
      }),
    },
  ]
}
