import fs from 'node:fs'
import path from 'node:path'
import type { PipelineRunResult } from '../analyzer/pipeline.ts'
import { detectPlatformFromUrl, extractFirstHttpUrl, isWebArticlePlatform } from '../collector/web-collector.ts'
import type { AnalysisMode } from '../shared/types.ts'
import type { BackgroundCollectJob, VideoKbApplication } from './application.ts'

export interface InboundImImageLike {
  readonly id: string
  readonly mimeType: string
  readonly filename: string
  readonly dataBase64: string
  readonly sizeBytes: number
}

export interface InboundImMessageLike {
  readonly channel: string
  readonly messageId: string
  readonly fromUserId: string
  readonly contextToken: string
  readonly text: string
  readonly urls: readonly string[]
  readonly images?: readonly InboundImImageLike[]
  readonly receivedAt: string
  reply(text: string): Promise<void>
}

export interface LinkDispatchHandlerLike {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly priority: number
  match(msg: InboundImMessageLike): boolean
  handle(msg: InboundImMessageLike): Promise<{ handled: boolean; immediateReply?: string }>
}

export interface DshLinkRouterLike {
  registerHandler(handler: LinkDispatchHandlerLike): () => void
}

export interface VideoKbBotHandlerOptions {
  /** 先发 /kb 再发图时的多图聚合防抖等待时间（毫秒，默认 10000） */
  armedDebounceMs?: number
  /** 先发 /kb 进入待图模式的有效期（毫秒，默认 120000） */
  armedTtlMs?: number
  /** 单用户暂存箱最大图片数（默认 20） */
  maxPendingImages?: number
}

interface PendingImageRecord {
  path: string
  filename: string
  savedAt: number
}

interface ArmedKbSession {
  prompt?: string
  splitPerImage: boolean
  distillSkill: boolean
  expiresAt: number
  timer?: NodeJS.Timeout
  reply: (text: string) => Promise<void>
}

const AUTO_CONTENT_LINK_RE = /(?:douyin\.com|iesdouyin\.com|bilibili\.com|b23\.tv|xiaohongshu\.com|xhslink\.com|zhihu\.com|zhuanlan\.zhihu\.com|mp\.weixin\.qq\.com)/i
const ANY_HTTP_URL_RE = /https?:\/\/[^\s<>"'，。！？）】》]+/i
const KB_CMD_RE = /^\/(?:kb|skill)(?:\s+([\s\S]*))?$/i
const SKILL_CMD_RE = /^\/skill(?:\s+([\s\S]*))?$/i
const SKILL_TAG_RE = /#(?:skill|技能|蒸馏)/gi
const VISION_TAG_RE = /#(?:看图|识图|分析图片)/gi
const SPLIT_TAG_RE = /#(?:拆单篇|拆开|逐张|分开)/gi
const DURATION_TAG_RE = /#(\d+(?:\.\d+)?)\s*(小时|h|分钟|分|m|秒|s)/i

function detectSkillTag(text: string): boolean {
  const hit = SKILL_TAG_RE.test(text) || SKILL_CMD_RE.test(text.trim())
  SKILL_TAG_RE.lastIndex = 0
  return hit
}

function detectDurationHintSec(text: string): number | undefined {
  const m = text.match(DURATION_TAG_RE)
  if (!m) return undefined
  const val = Number(m[1])
  if (!Number.isFinite(val) || val <= 0) return undefined
  const unit = (m[2] || '').toLowerCase()
  const sec = (unit === '小时' || unit === 'h')
    ? val * 3600
    : (unit === '分钟' || unit === '分' || unit === 'm')
      ? val * 60
      : val
  return Math.min(3600, Math.max(15, Math.round(sec)))
}

function detectModeHint(text: string): AnalysisMode | undefined {
  if (/#(?:仅画面|纯画面|无语音|只看画面)/i.test(text)) return 'visual-only'
  if (/#(?:智能判断|智能模式|智能)/i.test(text)) return 'auto'
  if (/#(?:音画融合|音画)/i.test(text)) return 'audio-visual'
  return undefined
}

function sanitizeImageFilename(raw: string, fallbackExt = '.jpg'): string {
  const base = path.basename(raw || '').replace(/[^a-zA-Z0-9._-]/g, '_')
  if (!base || base === '.' || base === '..') return `wx_${Date.now()}${fallbackExt}`
  return /\.(png|jpe?g|webp|gif)$/i.test(base) ? base : `${base}${fallbackExt}`
}

function extFromMime(mime: string): string {
  const m = mime.toLowerCase()
  if (m.includes('png')) return '.png'
  if (m.includes('webp')) return '.webp'
  if (m.includes('gif')) return '.gif'
  return '.jpg'
}

function formatSettledReply(job: BackgroundCollectJob, result?: PipelineRunResult): string {
  const isImage = job.platform === 'image' || job.kind === 'image-upload'
  const noun = isImage ? '图片' : '视频'
  if (job.status === 'error') {
    return [
      `❌ ${noun}整理失败：${job.label}`,
      `原因：${job.error || '未知错误'}`,
      '可发送 /kb-retry 一键重试，或在电脑端「多媒体知识库 → 📋 任务日志」查看详情。',
    ].join('\n')
  }
  const v = result?.video
  if (!v) {
    return `✅ ${noun}已整理入库：${job.videoTitle || job.label}`
  }
  const icon = isImage ? '🖼️' : '📚'
  const modeLabel = isImage
    ? '图片视觉解析'
    : v.analysisMode === 'visual-only'
      ? '仅画面解析'
      : '音画融合'
  const curation = result?.curation
  const statusBanner = curation
    ? (curation.mergedIntoVideoId
      ? `🔄 自动融合增量进老笔记《${curation.similarVideoTitle || ''}》`
      : curation.libraryStatus === 'archived'
        ? (curation.noveltyStatus === 'duplicate' ? '♻️ 高度重复已自动隔离（不污染知识库）' : '🗑️ 信息密度偏低已自动隔离（随时可捞回）')
        : '✅ 已自动收入正式知识库')
    : '✅ 已整理入库'
  const scoreLine = `⭐ ${v.qualityScore ?? 3.5}分 · ${v.valueTier ?? 'L2'} · ${statusBanner}`
  const lines: string[] = [
    `${icon} ${scoreLine}`,
    `📌 标题：《${v.title}》`,
    `📂 领域：${v.categoryName || v.categoryId} · 模式：${modeLabel}`,
    '',
    `📝 核心摘要：${v.summary || '（暂无摘要）'}`,
  ]
  if (v.keyPoints && v.keyPoints.length > 0) {
    lines.push('', '✨ 核心要点：')
    v.keyPoints.slice(0, 4).forEach((kp, idx) => lines.push(`${idx + 1}. ${kp}`))
  }
  const ghLinks = (v.enrichments ?? [])
    .filter(e => e.url)
    .slice(0, 3)
  if (ghLinks.length > 0) {
    lines.push('', '⭐ 延伸推荐：')
    for (const item of ghLinks) {
      const star = item.stars ? ` (★${item.stars})` : ''
      lines.push(`• ${item.name}${star} ${item.url}`)
    }
  }
  if (job.generatedSkillName || curation?.autoDistilledSkillName) {
    const skName = job.generatedSkillName || curation?.autoDistilledSkillName
    lines.push(
      '',
      `🧪 已蒸馏生成 Skill：《${skName}》${job.generatedSkillSlug ? `（标识：${job.generatedSkillSlug}）` : ''}`,
      '请在电脑端「多媒体知识库 → 🧪 Skill 库」审阅并一键安装到 ~/.dsh/skills/。',
    )
  }
  lines.push('', '💡 5分钟内可回复纠偏：1 强制收录｜2 蒸馏Skill｜0 丢弃隔离（不回复即保持自动结果）')
  return lines.join('\n')
}

export function createVideoKbBotHandler(
  app: VideoKbApplication,
  options?: VideoKbBotHandlerOptions,
): LinkDispatchHandlerLike {
  const armedDebounceMs = options?.armedDebounceMs ?? 10_000
  const armedTtlMs = options?.armedTtlMs ?? 120_000
  const maxPendingImages = Math.max(1, options?.maxPendingImages ?? 20)

  const pendingImages = new Map<string, PendingImageRecord[]>()
  const armedSessions = new Map<string, ArmedKbSession>()
  const lastSaveHintAt = new Map<string, number>()
  const recentSettledByUser = new Map<string, { videoId: string; title: string; expiresAt: number }>()
  const OVERRIDE_WINDOW_MS = 5 * 60 * 1000

  const getInboxDir = (): string => {
    const day = new Date().toISOString().slice(0, 10)
    const dir = path.join(app.config.vaultRoot, '99_WeChat_Inbox', day)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  const saveInboundImages = (userId: string, images: readonly InboundImImageLike[]): PendingImageRecord[] => {
    const dir = getInboxDir()
    const list = pendingImages.get(userId) ?? []
    const savedNow: PendingImageRecord[] = []
    for (let i = 0; i < images.length; i++) {
      const img = images[i]!
      const buf = Buffer.from(img.dataBase64, 'base64')
      if (buf.length === 0) continue
      const safeName = sanitizeImageFilename(img.filename, extFromMime(img.mimeType))
      const uniqueName = `${Date.now()}_${i + 1}_${safeName}`
      const targetPath = path.join(dir, uniqueName)
      fs.writeFileSync(targetPath, buf)
      const rec: PendingImageRecord = {
        path: targetPath,
        filename: uniqueName,
        savedAt: Date.now(),
      }
      list.push(rec)
      savedNow.push(rec)
    }
    if (list.length > maxPendingImages) {
      list.splice(0, list.length - maxPendingImages)
    }
    pendingImages.set(userId, list)
    return savedNow
  }

  const clearArmed = (userId: string): void => {
    const session = armedSessions.get(userId)
    if (session?.timer) clearTimeout(session.timer)
    armedSessions.delete(userId)
  }

  const flushPendingImagesToKb = (
    userId: string,
    reply: (text: string) => Promise<void>,
    opts: { prompt?: string; splitPerImage?: boolean; distillSkill?: boolean },
  ): { count: number; jobs: BackgroundCollectJob[] } => {
    clearArmed(userId)
    const items = pendingImages.get(userId) ?? []
    if (items.length === 0) return { count: 0, jobs: [] }
    pendingImages.delete(userId)

    const imagePaths = items.map(it => it.path)
    const jobs = app.startImageIngestJob(
      {
        imagePaths,
        accountName: '微信图文',
        prompt: opts.prompt,
        splitPerImage: opts.splitPerImage,
        distillSkill: opts.distillSkill === true,
        distillSkillPrompt: opts.prompt,
      },
      {
        onSettled: async (settledJob, result) => {
          await reply(formatSettledReply(settledJob, result))
        },
      },
    )
    return { count: imagePaths.length, jobs }
  }

  const parseKbImagePrompt = (rawArg: string, forceSkill = false): { prompt?: string; splitPerImage: boolean; distillSkill: boolean } => {
    const splitPerImage = SPLIT_TAG_RE.test(rawArg)
    SPLIT_TAG_RE.lastIndex = 0
    const distillSkill = forceSkill || SKILL_TAG_RE.test(rawArg)
    SKILL_TAG_RE.lastIndex = 0
    const cleaned = rawArg.replace(SPLIT_TAG_RE, '').replace(SKILL_TAG_RE, '').trim()
    return {
      ...(cleaned ? { prompt: cleaned } : {}),
      splitPerImage,
      distillSkill,
    }
  }

  const enqueueContentLink = async (
    rawText: string,
    msg: InboundImMessageLike,
    forceSkill = false,
  ): Promise<{ handled: boolean; immediateReply?: string }> => {
    const firstUrl = extractFirstHttpUrl(rawText) ?? msg.urls[0] ?? rawText
    const platform = detectPlatformFromUrl(firstUrl, 'web')
    const isWeb = isWebArticlePlatform(platform)
    const analysisMode = detectModeHint(rawText)
    const distillSkill = forceSkill || detectSkillTag(rawText)
    const analyzeImages = VISION_TAG_RE.test(rawText)
    VISION_TAG_RE.lastIndex = 0
    const recordDurationSec = detectDurationHintSec(rawText) ?? Math.max(app.config.android.defaultRecordSec, 900)
    const cleanedText = rawText
      .replace(/#(?:仅画面|纯画面|无语音|只看画面|智能判断|智能模式|智能|音画融合|音画)/gi, '')
      .replace(SKILL_TAG_RE, '')
      .replace(VISION_TAG_RE, '')
      .replace(new RegExp(DURATION_TAG_RE.source, 'gi'), '')
      .trim()

    const customPrompt = isWeb
      ? cleanedText.replace(firstUrl, '').trim() || undefined
      : undefined

    const job = app.startCollectJob(
      {
        platform,
        mode: isWeb ? 'direct-url' : 'hybrid',
        url: isWeb ? firstUrl : cleanedText,
        recordDurationSec,
        autoAnalyze: true,
        ...(analysisMode ? { analysisMode } : {}),
        ...(customPrompt ? { customPrompt } : {}),
        ...(analyzeImages ? { analyzeImages: true } : {}),
        distillSkill,
      },
      {
        onSettled: async (settledJob, result) => {
          if (result?.video?.id) {
            recentSettledByUser.set(msg.fromUserId, {
              videoId: result.video.id,
              title: result.video.title,
              expiresAt: Date.now() + OVERRIDE_WINDOW_MS,
            })
          }
          await msg.reply(formatSettledReply(settledJob, result))
        },
      },
    )

    const q = app.getQueueSummary()
    const platformLabel = platform === 'xiaohongshu'
      ? '📕 小红书'
      : platform === 'zhihu'
        ? '📘 知乎'
        : platform === 'web'
          ? '🌐 网页文章'
          : platform === 'bilibili'
            ? 'B站视频'
            : '抖音视频'
    const modeLabel = isWeb
      ? (analyzeImages ? '正文 + 强制配图识图' : '正文 + 智能配图识图')
      : (job.analysisMode === 'visual-only'
        ? '仅画面分析'
        : job.analysisMode === 'auto'
          ? '智能判断'
          : '音画融合')
    const durLabel = isWeb
      ? ''
      : (recordDurationSec >= 60
        ? ` · 最长 ${Math.round(recordDurationSec / 60)} 分钟 · 播完自动停`
        : ` · 最长 ${recordDurationSec} 秒`)
    const skillLabel = distillSkill ? ' · 🧪 同时蒸馏 Skill' : ''
    return {
      handled: true,
      immediateReply: `✅ 已加入多媒体知识库队列（${platformLabel} · 当前活跃队列 ${q.running + q.queued} 个 · ${modeLabel}${durLabel}${skillLabel}）\n完成后会自动把知识摘要${distillSkill ? '与蒸馏生成的 Skill 简介' : '与推荐开源项目'}发回给你。`,
    }
  }

  return {
    id: 'dsh-video-kb',
    name: '多媒体知识库',
    description: '发抖音/B站/小红书/知乎/公众号链接自动整理；发 /kb <任意网址> 解析网页；单独发图仅存盘，发 /kb 或 /skill 触发解析',
    priority: 10,

    match(msg: InboundImMessageLike): boolean {
      if (Array.isArray(msg.images) && msg.images.length > 0) return true
      const t = msg.text.trim()
      if (t === '/kb-status' || t === '/kb-retry' || t === '/kb-clear' || t === '/kb-digest' || t === '/kb-keep' || t === '/kb-drop') return true
      if ((t === '0' || t === '1' || t === '2')) {
        const rec = recentSettledByUser.get(msg.fromUserId)
        if (rec && Date.now() <= rec.expiresAt) return true
      }
      if (KB_CMD_RE.test(t)) return true
      if (msg.urls.some(u => AUTO_CONTENT_LINK_RE.test(u))) return true
      return AUTO_CONTENT_LINK_RE.test(t)
    },

    async handle(msg: InboundImMessageLike): Promise<{ handled: boolean; immediateReply?: string }> {
      const t = msg.text.trim()
      const userId = msg.fromUserId
      app.recordWechatTarget(userId, msg.contextToken, msg.reply)

      // 0. /kb-digest 手动拉取每日日报
      if (t === '/kb-digest') {
        const report = app.digestService.generateDigest('daily')
        return { handled: true, immediateReply: report.wechatText }
      }

      // 0.5 快捷纠偏：5分钟内单字 0/1/2 或随时 /kb-keep /kb-drop
      if (t === '0' || t === '1' || t === '2' || t === '/kb-keep' || t === '/kb-drop') {
        const rec = recentSettledByUser.get(userId)
        if (!rec) {
          return { handled: true, immediateReply: '最近没有待纠偏的新入库笔记。' }
        }
        recentSettledByUser.delete(userId)
        if (t === '0' || t === '/kb-drop') {
          app.repo.updateVideoCuration(rec.videoId, { libraryStatus: 'archived', curationNote: '用户微信手动隔离丢弃' })
          return { handled: true, immediateReply: `🗑️ 已将《${rec.title}》移入隔离区，不会污染正式知识库与 3D 星图。` }
        }
        if (t === '1' || t === '/kb-keep') {
          app.repo.updateVideoCuration(rec.videoId, { libraryStatus: 'verified', curationNote: '用户微信强制收入正式知识库' })
          return { handled: true, immediateReply: `💎 已将《${rec.title}》强制收入正式知识库并加入 3D 星图！` }
        }
        if (t === '2') {
          app.repo.updateVideoCuration(rec.videoId, { libraryStatus: 'verified' })
          const skill = await app.skillDistiller.distill({ videoIds: [rec.videoId] })
          return { handled: true, immediateReply: `🧪 已收录《${rec.title}》并蒸馏生成 Skill：《${skill.name}》（${skill.slug}），请在电脑端 Skill 库一键安装！` }
        }
      }

      const hasImages = Array.isArray(msg.images) && msg.images.length > 0

      // 1. 收到图片消息
      if (hasImages) {
        const saved = saveInboundImages(userId, msg.images!)
        const totalPending = pendingImages.get(userId)?.length ?? 0
        if (saved.length === 0) {
          return { handled: true }
        }

        // 情况 A：本条消息本身同时带了 /kb 或 /skill 前缀文字 → 立即触发解析
        const inlineKb = t.match(KB_CMD_RE)
        if (inlineKb) {
          const parsed = parseKbImagePrompt(inlineKb[1] ?? '', SKILL_CMD_RE.test(t))
          const { count } = flushPendingImagesToKb(userId, msg.reply, parsed)
          return {
            handled: true,
            immediateReply: `✅ 已将 ${count} 张图片加入知识库解析队列${parsed.distillSkill ? '（🧪 同时蒸馏 Skill）' : ''}${parsed.prompt ? `（要求：${parsed.prompt}）` : ''}。\n完成后会自动把结果发回给你。`,
          }
        }

        // 情况 B：用户刚刚发过 /kb 或 /skill 进入了待图模式 → 防抖合并多图后自动解析
        const armed = armedSessions.get(userId)
        if (armed && Date.now() <= armed.expiresAt) {
          if (armed.timer) clearTimeout(armed.timer)
          armed.expiresAt = Date.now() + armedTtlMs
          armed.reply = msg.reply
          armed.timer = setTimeout(() => {
            const { count } = flushPendingImagesToKb(userId, armed.reply, {
              prompt: armed.prompt,
              splitPerImage: armed.splitPerImage,
              distillSkill: armed.distillSkill,
            })
            if (count > 0) {
              void armed.reply(
                `🚀 已收集 ${count} 张图片，开始加入知识库解析队列${armed.distillSkill ? '（🧪 同时蒸馏 Skill）' : ''}${armed.prompt ? `（要求：${armed.prompt}）` : ''}。\n完成后会自动把结果发回给你。`,
              ).catch(() => { /* ignore */ })
            }
          }, armedDebounceMs)
          armed.timer.unref?.()

          const now = Date.now()
          const lastHint = lastSaveHintAt.get(userId) ?? 0
          if (now - lastHint >= 3_000) {
            lastSaveHintAt.set(userId, now)
            return {
              handled: true,
              immediateReply: `📥 已收到图片（本次待解析共 ${totalPending} 张），继续发图会自动合并；停发 ${Math.round(armedDebounceMs / 1000)} 秒后自动开始${armed.distillSkill ? '解析并蒸馏 Skill' : '解析'}，或发送 ${armed.distillSkill ? '/skill' : '/kb'} 立即开始。`,
            }
          }
          return { handled: true }
        }

        // 情况 C：单独发图片（没有 /kb）→ 仅落盘存下来，绝不自动解析
        if (armed) clearArmed(userId)
        const now = Date.now()
        const lastHint = lastSaveHintAt.get(userId) ?? 0
        if (now - lastHint >= 3_000) {
          lastSaveHintAt.set(userId, now)
          return {
            handled: true,
            immediateReply: `📥 图片已存盘（当前暂存 ${totalPending} 张，未解析）。\n需要解析入库请发送 /kb（或 /kb 你的要求），需要同时蒸馏为 Agent Skill 请发送 /skill；清空暂存发送 /kb-clear。`,
          }
        }
        return { handled: true }
      }

      // 2. /kb-status
      if (t === '/kb-status') {
        const s = app.getQueueSummary()
        const pendingCount = pendingImages.get(userId)?.length ?? 0
        return {
          handled: true,
          immediateReply: [
            '📋 多媒体知识库队列状态：',
            `• 运行中：${s.running} 个`,
            `• 排队中：${s.queued} 个`,
            `• 失败待重试：${s.failed} 个`,
            `• 微信暂存图片：${pendingCount} 张（发 /kb 触发解析）`,
            `• 已收录笔记总数：${s.totalVideos} 篇`,
            s.failed > 0 ? '发送 /kb-retry 可重试最近一条失败任务。' : '',
          ].filter(Boolean).join('\n'),
        }
      }

      // 3. /kb-clear
      if (t === '/kb-clear') {
        const prevCount = pendingImages.get(userId)?.length ?? 0
        pendingImages.delete(userId)
        clearArmed(userId)
        return {
          handled: true,
          immediateReply: prevCount > 0
            ? `🧹 已清空 ${prevCount} 张待解析暂存图片队列（原图已保留在知识库 99_WeChat_Inbox 目录）。`
            : '当前暂存图片队列为空。',
        }
      }

      // 4. /kb-retry
      if (t === '/kb-retry') {
        const retried = app.retryLatestFailedJob({
          onSettled: async (job, result) => {
            await msg.reply(formatSettledReply(job, result))
          },
        })
        if (!retried) {
          return { handled: true, immediateReply: '当前没有失败待重试的任务。' }
        }
        return {
          handled: true,
          immediateReply: `🔄 已将最近失败任务重新加入队列：${retried.label}\n完成后会自动把结果发回给你。`,
        }
      }

      // 5. /kb 或 /skill [分析要求 / 视频或任意互联网网址]
      const kbMatch = t.match(KB_CMD_RE)
      if (kbMatch) {
        const isSkillCmd = SKILL_CMD_RE.test(t)
        const arg = (kbMatch[1] ?? '').trim()
        if (arg && (AUTO_CONTENT_LINK_RE.test(arg) || ANY_HTTP_URL_RE.test(arg))) {
          return enqueueContentLink(arg, msg, isSkillCmd)
        }

        const parsed = parseKbImagePrompt(arg, isSkillCmd)
        const existingPending = pendingImages.get(userId) ?? []
        if (existingPending.length > 0) {
          const armed = armedSessions.get(userId)
          const effectivePrompt = parsed.prompt ?? armed?.prompt
          const effectiveSplit = parsed.splitPerImage || Boolean(armed?.splitPerImage)
          const effectiveSkill = parsed.distillSkill || Boolean(armed?.distillSkill)
          const { count } = flushPendingImagesToKb(userId, msg.reply, {
            prompt: effectivePrompt,
            splitPerImage: effectiveSplit,
            distillSkill: effectiveSkill,
          })
          return {
            handled: true,
            immediateReply: `✅ 已将 ${count} 张暂存图片加入知识库解析队列${effectiveSkill ? '（🧪 同时蒸馏 Skill）' : ''}${effectivePrompt ? `（要求：${effectivePrompt}）` : ''}${effectiveSplit ? ' · 逐张独立成篇' : ''}。\n完成后会自动把结果发回给你。`,
          }
        }

        // 暂存箱为空：进入「/kb 或 /skill 待图模式」，等待用户紧接着发图
        clearArmed(userId)
        armedSessions.set(userId, {
          prompt: parsed.prompt,
          splitPerImage: parsed.splitPerImage,
          distillSkill: parsed.distillSkill,
          expiresAt: Date.now() + armedTtlMs,
          reply: msg.reply,
        })
        const modeTitle = parsed.distillSkill ? '/skill 图片蒸馏 Skill 模式' : '/kb 图片解析模式'
        return {
          handled: true,
          immediateReply: [
            `✅ 已开启 ${modeTitle}${parsed.prompt ? `（要求：${parsed.prompt}）` : ''}${parsed.splitPerImage ? ' · 逐张独立成篇' : ''}`,
            `请直接发送图片（支持连发多张），停发 ${Math.round(armedDebounceMs / 1000)} 秒后自动开始，或发完后回复 ${parsed.distillSkill ? '/skill' : '/kb'} 立即开始。`,
          ].join('\n'),
        }
      }

      // 6. 直接发送抖音 / B站 / 小红书 / 知乎 / 微信公众号链接
      return enqueueContentLink(t, msg)
    },
  }
}
