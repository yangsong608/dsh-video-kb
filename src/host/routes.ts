import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fail } from '../shared/errors.ts'
import type {
  ConsolidationApplyInput,
  EntityKind,
  ExamDifficulty,
  GraphChatMessage,
  GraphLodMode,
  GraphNodeType,
  Platform,
  SkillStatus,
  SynthesisFormat,
  TopicDocumentKind,
  TopicKind,
} from '../shared/types.ts'
import type { VideoKbApplication } from './application.ts'

export const API_PREFIX = '/api/video-kb'

function resolvePanelHtmlPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(here, '../web/panel.html'),
    path.resolve(here, '../../src/web/panel.html'),
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return candidates[0]!
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buf.length
    if (total > maxBytes) {
      fail('INVALID_INPUT', `请求体超过 ${Math.round(maxBytes / (1024 * 1024))}MB 上限`)
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail('INVALID_INPUT', '请求体必须为 JSON 对象')
    }
    return parsed as Record<string, unknown>
  } catch (cause) {
    if ((cause as { code?: string })?.code === 'INVALID_INPUT') throw cause
    fail('INVALID_INPUT', '无效的 JSON 请求体')
  }
}

export function createHttpHandler(app: VideoKbApplication) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase()
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = urlObj.pathname.startsWith(API_PREFIX)
      ? urlObj.pathname.slice(API_PREFIX.length) || '/'
      : urlObj.pathname

    try {
      if (method === 'GET' && (pathname === '/' || pathname === '/panel')) {
        const htmlPath = resolvePanelHtmlPath()
        const html = fs.existsSync(htmlPath)
          ? fs.readFileSync(htmlPath, 'utf8')
          : '<h1>dsh-video-kb panel not found</h1>'
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }

      const assetMatch = pathname.match(/^\/assets\/(styles|js)\/([a-zA-Z0-9._-]+\.(css|js))$/)
      if (method === 'GET' && assetMatch) {
        const subDir = assetMatch[1]!
        const assetFile = assetMatch[2]!
        const ext = assetMatch[3]!
        const here = path.dirname(fileURLToPath(import.meta.url))
        const candidates = [
          path.resolve(here, '../web', subDir, assetFile),
          path.resolve(here, '../../src/web', subDir, assetFile),
        ]
        const found = candidates.find(p => fs.existsSync(p))
        if (!found) {
          sendJson(res, 404, { ok: false, error: `Asset ${subDir}/${assetFile} not found` })
          return
        }
        const content = fs.readFileSync(found)
        res.writeHead(200, {
          'Content-Type': ext === 'css' ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8',
          'Content-Length': content.byteLength,
          'Cache-Control': 'no-cache',
        })
        res.end(content)
        return
      }

      const vendorMatch = pathname.match(/^\/vendor\/(g6\.min\.js|three\.min\.js|3d-force-graph\.min\.js)$/)
      if (method === 'GET' && vendorMatch) {
        const vendorFile = vendorMatch[1]!
        const here = path.dirname(fileURLToPath(import.meta.url))
        const candidates = [
          path.resolve(here, '../web/vendor', vendorFile),
          path.resolve(here, '../../src/web/vendor', vendorFile),
        ]
        const found = candidates.find(c => fs.existsSync(c))
        if (!found) {
          sendJson(res, 404, { ok: false, error: 'VENDOR_NOT_FOUND' })
          return
        }
        const buf = fs.readFileSync(found)
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': buf.length,
          'Cache-Control': 'public, max-age=86400',
        })
        res.end(buf)
        return
      }

      if (method === 'GET' && pathname === '/media/frame') {
        const rawPath = urlObj.searchParams.get('path') ?? ''
        const resolved = path.resolve(rawPath)
        const allowedBases = [
          path.resolve(app.config.mediaRoot),
          path.resolve(app.config.vaultRoot),
        ]
        const isInsideAllowed = allowedBases.some(base => {
          const rel = path.relative(base, resolved)
          return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
        })
        if (!rawPath || !isInsideAllowed || !/\.(jpe?g|png|webp|gif)$/i.test(resolved)) {
          sendJson(res, 403, { ok: false, error: 'FORBIDDEN_MEDIA_PATH' })
          return
        }
        if (!fs.existsSync(resolved)) {
          sendJson(res, 404, { ok: false, error: 'FRAME_NOT_FOUND' })
          return
        }
        const ext = path.extname(resolved).toLowerCase()
        const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg'
        const buf = fs.readFileSync(resolved)
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': buf.length,
          'Cache-Control': 'private, max-age=3600',
        })
        res.end(buf)
        return
      }

      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true, plugin: 'dsh-video-kb', stats: app.repo.getStats() })
        return
      }

      if (method === 'GET' && pathname === '/doctor') {
        sendJson(res, 200, await app.doctor())
        return
      }

      if (method === 'GET' && pathname === '/models') {
        sendJson(res, 200, { ok: true, ...(await app.listDshModels()) })
        return
      }

      if (method === 'GET' && pathname === '/mindmap') {
        const qp = urlObj.searchParams
        const tree = app.repo.getMindMapTree({
          videoId: qp.get('videoId') ?? undefined,
          topicId: qp.get('topicId') ?? undefined,
          categoryId: qp.get('categoryId') ?? undefined,
        })
        sendJson(res, 200, { ok: true, tree })
        return
      }

      if (method === 'POST' && pathname === '/chat') {
        const body = await readJsonBody(req)
        if (typeof body.question !== 'string' || !body.question.trim()) {
          fail('INVALID_INPUT', '请输入问题 question')
        }
        const result = await app.askKnowledge({
          question: body.question,
          history: Array.isArray(body.history) ? body.history as Array<{ role: 'user' | 'assistant'; content: string }> : undefined,
          topicId: typeof body.topicId === 'string' && body.topicId ? body.topicId : undefined,
          categoryId: typeof body.categoryId === 'string' && body.categoryId ? body.categoryId : undefined,
          accountId: typeof body.accountId === 'string' && body.accountId ? body.accountId : undefined,
          tag: typeof body.tag === 'string' && body.tag ? body.tag : undefined,
          entityId: typeof body.entityId === 'string' && body.entityId ? body.entityId : undefined,
          videoIds: Array.isArray(body.videoIds) ? body.videoIds.filter((v): v is string => typeof v === 'string') : undefined,
        })
        sendJson(res, 200, { ok: true, result })
        return
      }

      if (method === 'POST' && pathname === '/backup/import') {
        const tmpZip = path.join(app.config.dataRoot, `restore-${Date.now()}.zip`)
        fs.mkdirSync(path.dirname(tmpZip), { recursive: true })
        const MAX_ZIP = 2 * 1024 * 1024 * 1024
        let written = 0
        try {
          await new Promise<void>((resolve, reject) => {
            const ws = fs.createWriteStream(tmpZip)
            let settled = false
            const abortWith = (err: Error) => {
              if (settled) return
              settled = true
              ws.destroy()
              reject(err)
            }
            req.on('data', (chunk: Buffer) => {
              written += chunk.length
              if (written > MAX_ZIP) {
                req.pause()
                abortWith(Object.assign(new Error('备份包超过 2GB 上限'), { code: 'INVALID_INPUT' }))
              }
            })
            req.on('error', abortWith)
            ws.on('error', abortWith)
            ws.on('finish', () => { if (!settled) { settled = true; resolve() } })
            req.pipe(ws)
          })
          if (written === 0) fail('INVALID_INPUT', '备份文件为空')
          const restored = await app.importBackupZip(tmpZip)
          sendJson(res, 200, { ok: true, restored })
        } finally {
          try { if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip) } catch { /* ignore */ }
        }
        return
      }

      if (method === 'GET' && pathname === '/backup/export') {
        const includeVideos = urlObj.searchParams.get('includeVideos') === '1'
        const { zipPath, filename } = await app.exportBackupZip({ includeVideos })
        try {
          const buf = fs.readFileSync(zipPath)
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Length': buf.length,
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
          })
          res.end(buf)
        } finally {
          try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath) } catch { /* ignore */ }
        }
        return
      }

      if (method === 'POST' && pathname === '/storage/clear') {
        const body = await readJsonBody(req)
        const scope = body.scope === 'all-data' ? 'all-data' : 'vault-only'
        const result = app.clearKnowledgeStorage(scope)
        sendJson(res, 200, { ok: true, result })
        return
      }

      if (method === 'PATCH' && pathname === '/settings/storage') {
        const body = await readJsonBody(req)
        if (typeof body.vaultRoot !== 'string' || !body.vaultRoot.trim()) {
          fail('INVALID_INPUT', '请提供有效的知识目录路径 vaultRoot')
        }
        const storage = app.updateStorageSettings({ vaultRoot: body.vaultRoot })
        const synced = body.syncNow === true ? app.mdSync.syncAll() : undefined
        sendJson(res, 200, { ok: true, storage, synced })
        return
      }

      if (method === 'PATCH' && pathname === '/settings/models') {
        const body = await readJsonBody(req)
        const parseSel = (v: unknown): { provider: string; model: string } | null | undefined => {
          if (v === undefined) return undefined
          if (v === null || v === '') return null
          if (typeof v === 'object' && v !== null) {
            const obj = v as Record<string, unknown>
            if (typeof obj.provider === 'string' && typeof obj.model === 'string' && obj.provider && obj.model) {
              return { provider: obj.provider, model: obj.model }
            }
          }
          return null
        }
        const validAsr = new Set(['local-whisper', 'local-funasr', 'cloud-openai', 'mock'])
        const validEmb = new Set(['local-hash', 'ollama', 'openai-compatible'])
        const validVision = new Set(['follow-llm', 'dsh', 'openai-compatible', 'ollama'])
        const validAnalysisMode = new Set(['audio-visual', 'visual-only', 'auto'])
        const settings = app.updateModelSettings({
          summaryModel: parseSel(body.summaryModel),
          graphModel: parseSel(body.graphModel),
          visionProvider: typeof body.visionProvider === 'string' && validVision.has(body.visionProvider)
            ? body.visionProvider as Parameters<VideoKbApplication['updateModelSettings']>[0]['visionProvider']
            : undefined,
          visionDshModel: parseSel(body.visionDshModel),
          visionModel: typeof body.visionModel === 'string' ? body.visionModel : undefined,
          visionApiBaseUrl: typeof body.visionApiBaseUrl === 'string' ? body.visionApiBaseUrl : undefined,
          visionApiKey: typeof body.visionApiKey === 'string' ? body.visionApiKey : undefined,
          defaultAnalysisMode: typeof body.defaultAnalysisMode === 'string' && validAnalysisMode.has(body.defaultAnalysisMode)
            ? body.defaultAnalysisMode as Parameters<VideoKbApplication['updateModelSettings']>[0]['defaultAnalysisMode']
            : undefined,
          visualMaxKeyframes: typeof body.visualMaxKeyframes === 'number' ? body.visualMaxKeyframes : undefined,
          asrProvider: typeof body.asrProvider === 'string' && validAsr.has(body.asrProvider)
            ? body.asrProvider as Parameters<VideoKbApplication['updateModelSettings']>[0]['asrProvider']
            : undefined,
          asrModel: typeof body.asrModel === 'string' ? body.asrModel : undefined,
          asrCommand: typeof body.asrCommand === 'string' ? body.asrCommand : undefined,
          asrApiBaseUrl: typeof body.asrApiBaseUrl === 'string' ? body.asrApiBaseUrl : undefined,
          asrApiKey: typeof body.asrApiKey === 'string' ? body.asrApiKey : undefined,
          embeddingProvider: typeof body.embeddingProvider === 'string' && validEmb.has(body.embeddingProvider)
            ? body.embeddingProvider as Parameters<VideoKbApplication['updateModelSettings']>[0]['embeddingProvider']
            : undefined,
          embeddingModel: typeof body.embeddingModel === 'string' ? body.embeddingModel : undefined,
          embeddingApiBaseUrl: typeof body.embeddingApiBaseUrl === 'string' ? body.embeddingApiBaseUrl : undefined,
          embeddingApiKey: typeof body.embeddingApiKey === 'string' ? body.embeddingApiKey : undefined,
          githubEnrichOnline: typeof body.githubEnrichOnline === 'boolean' ? body.githubEnrichOnline : undefined,
          githubToken: typeof body.githubToken === 'string' ? body.githubToken : undefined,
          xiaohongshuCookie: typeof body.xiaohongshuCookie === 'string' ? body.xiaohongshuCookie : undefined,
          zhihuCookie: typeof body.zhihuCookie === 'string' ? body.zhihuCookie : undefined,
          jinaApiKey: typeof body.jinaApiKey === 'string' ? body.jinaApiKey : undefined,
        })
        sendJson(res, 200, { ok: true, settings })
        return
      }

      if (method === 'GET' && pathname === '/overview') {
        sendJson(res, 200, {
          ok: true,
          stats: app.repo.getStats(),
          accounts: app.repo.listAccounts(),
          categories: app.repo.listCategories(),
          tags: app.repo.listTags(),
          topics: app.repo.listTopics(),
          evergreenWikis: app.repo.listEvergreenWikis().map(w => ({
            entityId: w.entityId,
            entityName: w.entityName,
            title: w.title,
            sourceCount: w.sourceCount,
            isDirty: w.isDirty,
            pendingNewVideos: w.pendingNewVideos,
            updatedAt: w.updatedAt,
          })),
          skillsCount: app.repo.listSkills().length,
          installedSkillsCount: app.repo.listSkills({ status: 'installed' }).length,
          verifiedCount: app.repo.listVideos({ libraryStatus: 'verified', limit: 10000 }).length,
          archivedCount: app.repo.listVideos({ libraryStatus: 'archived', limit: 10000 }).length,
          automation: app.getAutomationSettings(),
          vaultRoot: app.config.vaultRoot,
          obsidianInstalled: app.detectObsidianApp().installed,
        })
        return
      }

      if (method === 'GET' && pathname === '/topics') {
        const kindParam = urlObj.searchParams.get('kind') as (TopicKind | 'topic' | 'all' | null)
        sendJson(res, 200, { ok: true, topics: app.repo.listTopics(kindParam ? { kind: kindParam } : undefined) })
        return
      }

      if (method === 'POST' && pathname === '/topics/purge-empty') {
        const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>))
        const kRaw = typeof body.kind === 'string' ? body.kind : 'topic'
        const kind = (kRaw === 'product' || kRaw === 'industry' || kRaw === 'tech' || kRaw === 'learning' || kRaw === 'topic') ? kRaw : 'topic'
        const deleted = app.repo.purgeEmptyTopics(kind)
        sendJson(res, 200, { ok: true, deleted })
        return
      }

      if (method === 'POST' && pathname === '/topics') {
        const body = await readJsonBody(req)
        if (typeof body.name !== 'string' || !body.name.trim()) {
          fail('INVALID_INPUT', '专题名称不能为空')
        }
        const kindRaw = typeof body.kind === 'string' ? body.kind : undefined
        const kind: TopicKind | undefined = (kindRaw === 'product' || kindRaw === 'industry' || kindRaw === 'tech' || kindRaw === 'learning')
          ? kindRaw
          : undefined
        const topic = app.repo.upsertTopic({
          id: typeof body.id === 'string' ? body.id : undefined,
          name: body.name,
          description: typeof body.description === 'string' ? body.description : '',
          kind,
          goal: typeof body.goal === 'string' ? body.goal : '',
          autoExpand: body.autoExpand === true,
        })
        if (Array.isArray(body.videoIds)) {
          for (const vid of body.videoIds) {
            if (typeof vid === 'string' && vid) app.repo.addVideoToTopic(topic.id, vid)
          }
        }
        app.mdSync.syncTopicFolder(topic.id)
        sendJson(res, 200, { ok: true, topic: app.repo.getTopicById(topic.id) ?? topic })
        return
      }

      // IMPORTANT: register /topics/:id/videos/batch BEFORE /topics/:id/videos(?:/:vid)?
      const topicBatchMatch = pathname.match(/^\/topics\/([^/]+)\/videos\/batch$/)
      if (method === 'POST' && topicBatchMatch) {
        const topicId = decodeURIComponent(topicBatchMatch[1]!)
        const body = await readJsonBody(req)
        const addIds = Array.isArray(body.addVideoIds) ? body.addVideoIds.filter((v): v is string => typeof v === 'string') : []
        const removeIds = Array.isArray(body.removeVideoIds) ? body.removeVideoIds.filter((v): v is string => typeof v === 'string') : []
        app.repo.batchUpdateTopicVideos(topicId, addIds, removeIds)
        app.mdSync.syncTopicFolder(topicId)
        sendJson(res, 200, { ok: true, topic: app.repo.getTopicById(topicId), videos: app.repo.getTopicVideos(topicId) })
        return
      }

      const topicWorkspaceMatch = pathname.match(/^\/topics\/([^/]+)\/workspace$/)
      if (method === 'GET' && topicWorkspaceMatch) {
        const topicId = decodeURIComponent(topicWorkspaceMatch[1]!)
        const topic = app.repo.getTopicById(topicId)
        if (!topic) {
          sendJson(res, 404, { ok: false, error: '专题/课程不存在' })
          return
        }
        const videos = app.repo.getTopicVideos(topicId)
        const graph = app.repo.getTopicGraphView(topicId)
        const mindmap = app.repo.getTopicMindMap(topicId)
        const documents = app.repo.listTopicDocuments(topicId)
        const plan = topic.kind === 'learning' ? app.repo.getLearningPlan(topicId) : null
        const exams = topic.kind === 'learning' ? app.repo.listLearningExams(topicId) : []
        const wrongQuestions = topic.kind === 'learning' ? app.repo.listWrongQuestions(topicId) : []
        sendJson(res, 200, { ok: true, topic, videos, graph, mindmap, documents, plan, exams, wrongQuestions })
        return
      }

      const topicImportMatch = pathname.match(/^\/topics\/([^/]+)\/import-note$/)
      if (method === 'POST' && topicImportMatch) {
        const topicId = decodeURIComponent(topicImportMatch[1]!)
        const body = await readJsonBody(req)
        const result = app.importNoteOrMindMapToTopic(topicId, {
          filename: typeof body.filename === 'string' ? body.filename : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          contentText: typeof body.contentText === 'string' ? body.contentText : undefined,
          contentBase64: typeof body.contentBase64 === 'string' ? body.contentBase64 : undefined,
          saveAsTopicMindMap: body.saveAsTopicMindMap === true,
        })
        sendJson(res, 200, { ok: true, video: result.video, format: result.parsed.format, mindmap: result.parsed.mindmap })
        return
      }

      const topicBreadthMatch = pathname.match(/^\/topics\/([^/]+)\/expand-breadth$/)
      if (method === 'POST' && topicBreadthMatch) {
        const topicId = decodeURIComponent(topicBreadthMatch[1]!)
        const body = await readJsonBody(req)
        const radar = await app.directionResearcher.expandBreadth(topicId, body.includeWeb !== false)
        sendJson(res, 200, { ok: true, radar, topic: app.repo.getTopicById(topicId) })
        return
      }

      const topicDepthMatch = pathname.match(/^\/topics\/([^/]+)\/expand-depth$/)
      if (method === 'POST' && topicDepthMatch) {
        const topicId = decodeURIComponent(topicDepthMatch[1]!)
        const body = await readJsonBody(req)
        const focusTopic = typeof body.focusTopic === 'string' ? body.focusTopic : ''
        const video = await app.directionResearcher.expandDepth(topicId, focusTopic, body.includeWeb !== false)
        sendJson(res, 200, { ok: true, video, topic: app.repo.getTopicById(topicId) })
        return
      }

      const topicCloneMatch = pathname.match(/^\/topics\/([^/]+)\/clone-to-kind$/)
      if (method === 'POST' && topicCloneMatch) {
        const topicId = decodeURIComponent(topicCloneMatch[1]!)
        const body = await readJsonBody(req)
        const targetKindRaw = String(body.targetKind ?? 'learning')
        const targetKind: TopicKind = (targetKindRaw === 'product' || targetKindRaw === 'industry' || targetKindRaw === 'tech' || targetKindRaw === 'learning')
          ? targetKindRaw
          : 'learning'
        const created = app.cloneTopicToKind(topicId, targetKind, typeof body.name === 'string' ? body.name : undefined)
        sendJson(res, 200, { ok: true, topic: created })
        return
      }

      const topicDocExportMatch = pathname.match(/^\/topics\/([^/]+)\/documents\/([^/]+)\/export$/)
      if (method === 'POST' && topicDocExportMatch) {
        const docId = decodeURIComponent(topicDocExportMatch[2]!)
        const body = await readJsonBody(req)
        const fmt = (body.format === 'pdf' || body.format === 'pptx' || body.format === 'markdown')
          ? (body.format as SynthesisFormat)
          : 'markdown'
        const exported = await app.directionResearcher.exportTopicDocument(docId, fmt)
        sendJson(res, 200, { ok: true, ...exported })
        return
      }

      const topicDocItemMatch = pathname.match(/^\/topics\/([^/]+)\/documents\/([^/]+)$/)
      if (topicDocItemMatch) {
        const topicId = decodeURIComponent(topicDocItemMatch[1]!)
        const docId = decodeURIComponent(topicDocItemMatch[2]!)
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          const updated = app.repo.updateTopicDocument(docId, {
            title: typeof body.title === 'string' ? body.title : undefined,
            markdownContent: typeof body.markdownContent === 'string' ? body.markdownContent : undefined,
          })
          if (!updated) {
            sendJson(res, 404, { ok: false, error: '文档不存在' })
            return
          }
          app.mdSync.syncTopicDocument(topicId, updated)
          sendJson(res, 200, { ok: true, document: updated })
          return
        }
        if (method === 'DELETE') {
          const deleted = app.repo.deleteTopicDocument(docId)
          sendJson(res, deleted ? 200 : 404, { ok: deleted, deleted, docId })
          return
        }
      }

      const topicDocsGenMatch = pathname.match(/^\/topics\/([^/]+)\/documents\/generate$/)
      if (method === 'POST' && topicDocsGenMatch) {
        const topicId = decodeURIComponent(topicDocsGenMatch[1]!)
        const body = await readJsonBody(req)
        const dkRaw = String(body.docKind ?? 'analysis')
        const docKind: TopicDocumentKind = (dkRaw === 'analysis' || dkRaw === 'prd' || dkRaw === 'design' || dkRaw === 'brief')
          ? dkRaw
          : 'analysis'
        const doc = await app.directionResearcher.generateTopicDocument(
          topicId,
          docKind,
          typeof body.customPrompt === 'string' ? body.customPrompt : undefined,
        )
        sendJson(res, 200, { ok: true, document: doc })
        return
      }

      const topicDocsListMatch = pathname.match(/^\/topics\/([^/]+)\/documents$/)
      if (method === 'GET' && topicDocsListMatch) {
        const topicId = decodeURIComponent(topicDocsListMatch[1]!)
        sendJson(res, 200, { ok: true, documents: app.repo.listTopicDocuments(topicId) })
        return
      }

      // ── 学习库（学习计划 / 考试 / 错题本） ──────────────────────────────
      const learnPlanGenMatch = pathname.match(/^\/learning\/([^/]+)\/plan\/generate$/)
      if (method === 'POST' && learnPlanGenMatch) {
        const topicId = decodeURIComponent(learnPlanGenMatch[1]!)
        const body = await readJsonBody(req)
        const plan = await app.learningService.generatePlan(topicId, {
          targetDays: typeof body.targetDays === 'number' ? body.targetDays : Number(body.targetDays) || 7,
          dailyMinutes: typeof body.dailyMinutes === 'number' ? body.dailyMinutes : Number(body.dailyMinutes) || 30,
          goal: typeof body.goal === 'string' ? body.goal : undefined,
        })
        sendJson(res, 200, { ok: true, plan, stats: app.repo.getLearningOverviewStats(topicId) })
        return
      }

      const learnPlanStepMatch = pathname.match(/^\/learning\/([^/]+)\/plan\/steps\/([^/]+)$/)
      if (method === 'PATCH' && learnPlanStepMatch) {
        const topicId = decodeURIComponent(learnPlanStepMatch[1]!)
        const stepId = decodeURIComponent(learnPlanStepMatch[2]!)
        const body = await readJsonBody(req)
        const plan = app.repo.toggleLearningPlanStep(topicId, stepId, body.completed === true)
        if (!plan) {
          sendJson(res, 404, { ok: false, error: '学习计划不存在' })
          return
        }
        sendJson(res, 200, { ok: true, plan, stats: app.repo.getLearningOverviewStats(topicId) })
        return
      }

      const learnPlanGetMatch = pathname.match(/^\/learning\/([^/]+)\/plan$/)
      if (method === 'GET' && learnPlanGetMatch) {
        const topicId = decodeURIComponent(learnPlanGetMatch[1]!)
        sendJson(res, 200, { ok: true, plan: app.repo.getLearningPlan(topicId), stats: app.repo.getLearningOverviewStats(topicId) })
        return
      }

      const learnExamGenMatch = pathname.match(/^\/learning\/([^/]+)\/exams\/generate$/)
      if (method === 'POST' && learnExamGenMatch) {
        const topicId = decodeURIComponent(learnExamGenMatch[1]!)
        const body = await readJsonBody(req)
        const diffRaw = String(body.difficulty ?? 'intermediate')
        const difficulty: ExamDifficulty = (diffRaw === 'basic' || diffRaw === 'intermediate' || diffRaw === 'practical')
          ? diffRaw
          : 'intermediate'
        const exam = await app.learningService.generateExam(topicId, {
          count: typeof body.count === 'number' ? body.count : Number(body.count) || 6,
          difficulty,
          stepId: typeof body.stepId === 'string' && body.stepId ? body.stepId : undefined,
          wrongOnly: body.wrongOnly === true,
        })
        sendJson(res, 200, { ok: true, exam })
        return
      }

      const learnExamListMatch = pathname.match(/^\/learning\/([^/]+)\/exams$/)
      if (method === 'GET' && learnExamListMatch) {
        const topicId = decodeURIComponent(learnExamListMatch[1]!)
        sendJson(res, 200, { ok: true, exams: app.repo.listLearningExams(topicId) })
        return
      }

      const learnExamSubmitMatch = pathname.match(/^\/learning\/exams\/([^/]+)\/submit$/)
      if (method === 'POST' && learnExamSubmitMatch) {
        const examId = decodeURIComponent(learnExamSubmitMatch[1]!)
        const body = await readJsonBody(req)
        const answers = (body.answers && typeof body.answers === 'object')
          ? (body.answers as Record<string, string>)
          : {}
        const exam = await app.learningService.submitAndGradeExam(examId, answers)
        sendJson(res, 200, {
          ok: true,
          exam,
          stats: app.repo.getLearningOverviewStats(exam.topicId),
          wrongQuestions: app.repo.listWrongQuestions(exam.topicId),
        })
        return
      }

      const learnWrongMasterMatch = pathname.match(/^\/learning\/exams\/([^/]+)\/wrong\/([^/]+)\/master$/)
      if (method === 'POST' && learnWrongMasterMatch) {
        const examId = decodeURIComponent(learnWrongMasterMatch[1]!)
        const questionId = decodeURIComponent(learnWrongMasterMatch[2]!)
        const body = await readJsonBody(req)
        const exam = app.repo.markWrongQuestionMastered(examId, questionId, body.mastered !== false)
        if (!exam) {
          sendJson(res, 404, { ok: false, error: '试卷不存在' })
          return
        }
        sendJson(res, 200, {
          ok: true,
          exam,
          stats: app.repo.getLearningOverviewStats(exam.topicId),
          wrongQuestions: app.repo.listWrongQuestions(exam.topicId),
        })
        return
      }

      const learnWrongListMatch = pathname.match(/^\/learning\/([^/]+)\/wrong-questions$/)
      if (method === 'GET' && learnWrongListMatch) {
        const topicId = decodeURIComponent(learnWrongListMatch[1]!)
        sendJson(res, 200, { ok: true, wrongQuestions: app.repo.listWrongQuestions(topicId) })
        return
      }

      const topicVideoMatch = pathname.match(/^\/topics\/([^/]+)\/videos(?:\/([^/]+))?$/)
      if (topicVideoMatch) {
        const topicId = decodeURIComponent(topicVideoMatch[1]!)
        if (method === 'POST') {
          const body = await readJsonBody(req)
          const videoId = typeof body.videoId === 'string' ? body.videoId : ''
          if (!videoId) fail('INVALID_INPUT', '请提供 videoId')
          app.repo.addVideoToTopic(topicId, videoId, typeof body.note === 'string' ? body.note : '')
          app.mdSync.syncTopicFolder(topicId)
          sendJson(res, 200, { ok: true, topic: app.repo.getTopicById(topicId) })
          return
        }
        if (method === 'DELETE' && topicVideoMatch[2]) {
          const videoId = decodeURIComponent(topicVideoMatch[2])
          app.repo.removeVideoFromTopic(topicId, videoId)
          app.mdSync.syncTopicFolder(topicId)
          sendJson(res, 200, { ok: true, topic: app.repo.getTopicById(topicId) })
          return
        }
      }

      const topicMatch = pathname.match(/^\/topics\/([^/]+)$/)
      if (topicMatch) {
        const topicId = decodeURIComponent(topicMatch[1]!)
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          const kindRaw = typeof body.kind === 'string' ? body.kind : undefined
          const kind: TopicKind | undefined = (kindRaw === 'product' || kindRaw === 'industry' || kindRaw === 'tech' || kindRaw === 'learning')
            ? kindRaw
            : undefined
          const updated = app.repo.updateTopic(topicId, {
            name: typeof body.name === 'string' ? body.name : undefined,
            description: typeof body.description === 'string' ? body.description : undefined,
            kind,
            goal: typeof body.goal === 'string' ? body.goal : undefined,
            autoExpand: typeof body.autoExpand === 'boolean' ? body.autoExpand : undefined,
          })
          if (!updated) {
            sendJson(res, 404, { ok: false, error: '专题/课程不存在' })
            return
          }
          app.mdSync.syncTopicFolder(topicId)
          sendJson(res, 200, { ok: true, topic: updated })
          return
        }
        if (method === 'DELETE') {
          const deleted = app.repo.deleteTopic(topicId)
          sendJson(res, deleted ? 200 : 404, { ok: deleted, deleted, topicId })
          return
        }
      }

      if (method === 'POST' && pathname === '/synthesize') {
        const body = await readJsonBody(req)
        const validFormats = new Set<SynthesisFormat>(['markdown', 'pdf', 'pptx'])
        const formats = Array.isArray(body.formats)
          ? body.formats.filter((f): f is SynthesisFormat => typeof f === 'string' && validFormats.has(f as SynthesisFormat))
          : undefined
        const result = await app.synthesizeKnowledge({
          title: typeof body.title === 'string' ? body.title : undefined,
          accountId: typeof body.accountId === 'string' && body.accountId ? body.accountId : undefined,
          categoryId: typeof body.categoryId === 'string' && body.categoryId ? body.categoryId : undefined,
          tag: typeof body.tag === 'string' && body.tag ? body.tag : undefined,
          entityId: typeof body.entityId === 'string' && body.entityId ? body.entityId : undefined,
          topicId: typeof body.topicId === 'string' && body.topicId ? body.topicId : undefined,
          videoIds: Array.isArray(body.videoIds) ? body.videoIds.filter((v): v is string => typeof v === 'string') : undefined,
          formats,
        })
        sendJson(res, 200, { ok: true, result })
        return
      }

      if (method === 'GET' && pathname === '/exports/download') {
        const rawFile = path.basename(urlObj.searchParams.get('file') ?? '')
        if (!rawFile || !/\.(md|pdf|pptx|html)$/i.test(rawFile)) {
          sendJson(res, 400, { ok: false, error: 'INVALID_EXPORT_FILE' })
          return
        }
        const exportDir = path.resolve(app.config.vaultRoot, 'exports')
        const full = path.resolve(exportDir, rawFile)
        const rel = path.relative(exportDir, full)
        if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(full)) {
          sendJson(res, 404, { ok: false, error: 'EXPORT_NOT_FOUND' })
          return
        }
        const ext = path.extname(rawFile).toLowerCase()
        const mime = ext === '.pdf'
          ? 'application/pdf'
          : ext === '.pptx'
            ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
            : ext === '.html'
              ? 'text/html; charset=utf-8'
              : 'text/markdown; charset=utf-8'
        const buf = fs.readFileSync(full)
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': buf.length,
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(rawFile)}`,
        })
        res.end(buf)
        return
      }

      if (method === 'GET' && pathname === '/search') {
        const qp = urlObj.searchParams
        const hits = await app.repo.hybridSearch(
          {
            query: qp.get('q') ?? undefined,
            mode: (qp.get('mode') as 'hybrid' | 'fts' | 'vector' | null) ?? 'hybrid',
            platform: (qp.get('platform') as Platform | null) ?? undefined,
            accountId: qp.get('accountId') ?? undefined,
            categoryId: qp.get('categoryId') ?? undefined,
            tag: qp.get('tag') ?? undefined,
            entityId: qp.get('entityId') ?? undefined,
            topicId: qp.get('topicId') ?? undefined,
            keepVideoOnly: qp.get('keepVideoOnly') === '1',
            libraryStatus: (qp.get('libraryStatus') as 'verified' | 'inbox' | 'archived' | 'all' | null) ?? 'verified',
            limit: qp.get('limit') ? Number(qp.get('limit')) : 30,
          },
          app.embedding,
        )
        sendJson(res, 200, { ok: true, hits })
        return
      }

      if (method === 'GET' && pathname === '/entities') {
        const qp = urlObj.searchParams
        const entities = app.repo.listEntities({
          kind: (qp.get('kind') as EntityKind | null) ?? undefined,
          query: qp.get('q') ?? undefined,
          limit: qp.get('limit') ? Number(qp.get('limit')) : 100,
        })
        sendJson(res, 200, { ok: true, entities })
        return
      }

      if (method === 'GET' && pathname === '/graph') {
        const qp = urlObj.searchParams
        const centerType = (qp.get('centerType') as GraphNodeType | null) ?? undefined
        const centerId = qp.get('centerId') ?? undefined
        const depth = qp.get('depth') ? Number(qp.get('depth')) : 2
        const rawLod = qp.get('lod')
        const lod: GraphLodMode = rawLod === 'macro' || rawLod === 'detail' ? rawLod : 'auto'
        const includeArchived = qp.get('includeArchived') === '1'
        const graph = app.repo.getGraphView({ centerType, centerId, depth, lod, includeArchived })
        for (const n of graph.nodes) {
          let mdPath: string | null = null
          if (n.nodeType === 'video') mdPath = app.mdSync.getVideoMarkdownPath(n.id)
          else if (n.nodeType === 'entity') mdPath = app.mdSync.getEvergreenWikiPath(n.id) || app.mdSync.getEntityMarkdownPath(n.id)
          else if (n.nodeType === 'account') mdPath = app.mdSync.getAccountMarkdownPath(n.id)
          if (mdPath) {
            n.meta = { ...(n.meta ?? {}), markdownPath: mdPath }
          }
        }
        const coveredBy = centerType === 'entity' && centerId
          ? app.repo.getVideosForEntity(centerId)
          : undefined
        sendJson(res, 200, { ok: true, graph, coveredBy })
        return
      }

      if (method === 'POST' && pathname === '/companion/suggest') {
        const body = await readJsonBody(req)
        const query = typeof body.query === 'string' ? body.query : ''
        const limit = typeof body.limit === 'number' ? body.limit : 3
        const suggestion = await app.suggestForCompanion(query, limit)
        sendJson(res, 200, { ok: true, ...suggestion })
        return
      }

      if (method === 'GET' && pathname === '/digest/latest') {
        const period = urlObj.searchParams.get('period') === 'weekly' ? 'weekly' : 'daily'
        const report = app.digestService.generateDigest(period)
        sendJson(res, 200, { ok: true, report })
        return
      }

      if (method === 'POST' && pathname === '/digest/push') {
        const body = await readJsonBody(req)
        const period = body.period === 'weekly' ? 'weekly' : 'daily'
        const result = await app.digestService.pushNow(period)
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'GET' && pathname === '/settings/automation') {
        sendJson(res, 200, { ok: true, settings: app.getAutomationSettings() })
        return
      }

      if (method === 'PATCH' && pathname === '/settings/automation') {
        const body = await readJsonBody(req)
        const settings = app.updateAutomationSettings(body as Parameters<VideoKbApplication['updateAutomationSettings']>[0])
        sendJson(res, 200, { ok: true, settings })
        return
      }

      if (method === 'POST' && pathname === '/videos/purge-archived') {
        const result = app.repo.purgeArchivedVideos()
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      const curationMatch = pathname.match(/^\/videos\/([^/]+)\/curation$/)
      if (method === 'PATCH' && curationMatch) {
        const videoId = decodeURIComponent(curationMatch[1]!)
        const body = await readJsonBody(req)
        const status = body.libraryStatus === 'verified' || body.libraryStatus === 'inbox' || body.libraryStatus === 'archived'
          ? body.libraryStatus
          : undefined
        const updated = app.repo.updateVideoCuration(videoId, {
          libraryStatus: status,
          curationNote: typeof body.curationNote === 'string' ? body.curationNote : undefined,
        })
        if (!updated) {
          sendJson(res, 404, { ok: false, error: 'VIDEO_NOT_FOUND' })
          return
        }
        try { app.mdSync.syncForVideo(videoId) } catch { /* ignore */ }
        sendJson(res, 200, { ok: true, video: updated })
        return
      }

      if (method === 'POST' && pathname === '/graph/node-brief') {
        const body = await readJsonBody(req)
        const nodeType = String(body.nodeType ?? 'entity') as GraphNodeType
        const nodeId = String(body.nodeId ?? '').trim()
        if (!nodeId) fail('INVALID_INPUT', '请提供有效的节点 ID')
        const brief = await app.analyzeGraphNodeBrief({
          nodeType,
          nodeId,
          label: typeof body.label === 'string' ? body.label : undefined,
          includeWeb: body.includeWeb === true,
        })
        sendJson(res, 200, { ok: true, brief })
        return
      }

      if (method === 'POST' && pathname === '/graph/node-chat') {
        const body = await readJsonBody(req)
        const nodeType = String(body.nodeType ?? 'entity') as GraphNodeType
        const nodeId = String(body.nodeId ?? '').trim()
        if (!nodeId) fail('INVALID_INPUT', '请提供有效的节点 ID')
        const result = await app.chatWithGraphNode({
          nodeType,
          nodeId,
          label: typeof body.label === 'string' ? body.label : undefined,
          brief: typeof body.brief === 'string' ? body.brief : undefined,
          history: Array.isArray(body.history) ? (body.history as GraphChatMessage[]) : [],
          question: typeof body.question === 'string' ? body.question : '',
          includeWeb: body.includeWeb === true,
        })
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'POST' && pathname === '/graph/node-chat/save-article') {
        const body = await readJsonBody(req)
        const nodeType = String(body.nodeType ?? 'entity') as GraphNodeType
        const nodeId = String(body.nodeId ?? '').trim()
        if (!nodeId) fail('INVALID_INPUT', '请提供有效的节点 ID')
        const video = await app.saveGraphNodeChatAsArticle({
          nodeType,
          nodeId,
          label: typeof body.label === 'string' ? body.label : undefined,
          brief: typeof body.brief === 'string' ? body.brief : undefined,
          messages: Array.isArray(body.messages) ? (body.messages as GraphChatMessage[]) : [],
          title: typeof body.title === 'string' ? body.title : undefined,
          targetTopicId: typeof body.targetTopicId === 'string' && body.targetTopicId ? body.targetTopicId : undefined,
        })
        sendJson(res, 200, { ok: true, video })
        return
      }

      if (method === 'POST' && pathname === '/obsidian/open') {
        const body = await readJsonBody(req)
        const result = await app.openInObsidian(typeof body.path === 'string' ? body.path : undefined)
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'POST' && pathname === '/obsidian/reveal') {
        const body = await readJsonBody(req)
        const result = await app.revealInFinder(typeof body.path === 'string' ? body.path : undefined)
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      // ── 知识巩固扫描与预览确认执行（Module 1） ─────────────────────────
      if (method === 'POST' && pathname === '/consolidate/scan') {
        const body = await readJsonBody(req)
        const plan = await app.consolidator.scanPlan({ useAi: body.useAi !== false })
        sendJson(res, 200, { ok: true, plan })
        return
      }

      if (method === 'POST' && pathname === '/consolidate/apply') {
        const body = await readJsonBody(req) as ConsolidationApplyInput
        const result = app.consolidator.applyPlan({
          merges: Array.isArray(body.merges) ? body.merges : [],
          hierarchies: Array.isArray(body.hierarchies) ? body.hierarchies : [],
          pruneEntityIds: Array.isArray(body.pruneEntityIds) ? body.pruneEntityIds : [],
        })
        sendJson(res, 200, { ok: true, result })
        return
      }

      // ── 常青主题 Wiki / MOC（Module 3） ────────────────────────────────
      if (method === 'GET' && pathname === '/wikis') {
        sendJson(res, 200, { ok: true, wikis: app.repo.listEvergreenWikis() })
        return
      }

      const wikiGenMatch = pathname.match(/^\/wikis\/([^/]+)\/generate$/)
      if (method === 'POST' && wikiGenMatch) {
        const entityId = decodeURIComponent(wikiGenMatch[1]!)
        const body = await readJsonBody(req)
        const wiki = await app.evergreenWiki.generateOrUpdate(entityId, { force: body.force === true })
        sendJson(res, 200, { ok: true, wiki, markdownPath: app.mdSync.getEvergreenWikiPath(entityId) })
        return
      }

      const wikiGetMatch = pathname.match(/^\/wikis\/([^/]+)$/)
      if (method === 'GET' && wikiGetMatch) {
        const entityId = decodeURIComponent(wikiGetMatch[1]!)
        const entity = app.repo.getEntityById(entityId)
        if (!entity) {
          sendJson(res, 404, { ok: false, error: 'ENTITY_NOT_FOUND' })
          return
        }
        const wiki = app.repo.getEvergreenWiki(entityId)
        const treeVideos = app.repo.getVideosForEntityTree(entityId)
        const subtopicIds = app.repo.getEntityDescendantIds(entityId).filter(id => id !== entityId)
        sendJson(res, 200, {
          ok: true,
          entity,
          wiki,
          markdownPath: app.mdSync.getEvergreenWikiPath(entityId) || app.mdSync.getEntityMarkdownPath(entityId),
          treeVideoCount: treeVideos.length,
          subtopicCount: subtopicIds.length,
          videos: treeVideos.map(x => ({
            id: x.video.id,
            title: x.video.title,
            accountName: x.video.accountName || x.video.accountId,
            publishedAt: x.video.publishedAt,
            matchedEntityName: x.matchedEntityName,
          })),
        })
        return
      }

      const videoRetentionMatch = pathname.match(/^\/videos\/([^/]+)\/retention$/)
      if (method === 'PATCH' && videoRetentionMatch) {
        const videoId = decodeURIComponent(videoRetentionMatch[1]!)
        const body = await readJsonBody(req)
        const updated = app.repo.setVideoKeepVideo(videoId, Boolean(body.keepVideo))
        if (!updated) {
          sendJson(res, 404, { ok: false, error: 'VIDEO_NOT_FOUND' })
          return
        }
        app.mdSync.syncForVideo(videoId)
        sendJson(res, 200, { ok: true, video: updated })
        return
      }

      const catRetentionMatch = pathname.match(/^\/categories\/([^/]+)\/retention$/)
      if (method === 'PATCH' && catRetentionMatch) {
        const catId = decodeURIComponent(catRetentionMatch[1]!)
        const body = await readJsonBody(req)
        const updated = app.repo.setCategoryKeepVideo(catId, Boolean(body.keepVideoByDefault))
        if (!updated) {
          sendJson(res, 404, { ok: false, error: 'CATEGORY_NOT_FOUND' })
          return
        }
        sendJson(res, 200, { ok: true, category: updated })
        return
      }

      const videoExpandMatch = pathname.match(/^\/videos\/([^/]+)\/expand$/)
      if (method === 'POST' && videoExpandMatch) {
        const videoId = decodeURIComponent(videoExpandMatch[1]!)
        const body = await readJsonBody(req)
        if (typeof body.instruction !== 'string' || !body.instruction.trim()) {
          fail('INVALID_INPUT', '请输入扩展分析要求 instruction')
        }
        const result = await app.expandVideoWithPrompt(videoId, body.instruction, {
          enrichOnline: body.enrichOnline !== false,
        })
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      const videoEnrichMatch = pathname.match(/^\/videos\/([^/]+)\/enrich$/)
      if (method === 'POST' && videoEnrichMatch) {
        const videoId = decodeURIComponent(videoEnrichMatch[1]!)
        const result = await app.enrichExistingVideo(videoId)
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      const videoReanalyzeMatch = pathname.match(/^\/videos\/([^/]+)\/reanalyze$/)
      if (method === 'POST' && videoReanalyzeMatch) {
        const videoId = decodeURIComponent(videoReanalyzeMatch[1]!)
        const body = await readJsonBody(req)
        const modeRaw = typeof body.analysisMode === 'string' ? body.analysisMode : undefined
        const analysisMode = (modeRaw === 'audio-visual' || modeRaw === 'visual-only' || modeRaw === 'auto')
          ? modeRaw
          : undefined
        const result = await app.analyzeExistingVideo(
          videoId,
          typeof body.transcript === 'string' ? body.transcript : undefined,
          analysisMode,
        )
        sendJson(res, 200, { ok: true, result })
        return
      }

      const videoMatch = pathname.match(/^\/videos\/([^/]+)$/)
      if (method === 'GET' && videoMatch) {
        const videoId = decodeURIComponent(videoMatch[1]!)
        const video = app.repo.getVideoById(videoId)
        if (!video) {
          sendJson(res, 404, { ok: false, error: 'VIDEO_NOT_FOUND' })
          return
        }
        sendJson(res, 200, {
          ok: true,
          video,
          markdownPath: app.mdSync.getVideoMarkdownPath(videoId),
          entities: app.repo.getEntitiesForVideo(videoId),
          topics: app.repo.getTopicsForVideo(videoId),
        })
        return
      }

      if (method === 'PATCH' && videoMatch) {
        const videoId = decodeURIComponent(videoMatch[1]!)
        const body = await readJsonBody(req)
        const updated = app.repo.updateVideoContent(videoId, {
          title: typeof body.title === 'string' ? body.title : undefined,
          categoryId: typeof body.categoryId === 'string' ? body.categoryId : undefined,
          summary: typeof body.summary === 'string' ? body.summary : undefined,
          keyPoints: Array.isArray(body.keyPoints) ? body.keyPoints.map(String).filter(Boolean) : undefined,
          chapters: Array.isArray(body.chapters) ? body.chapters : undefined,
          transcript: typeof body.transcript === 'string' ? body.transcript : undefined,
          userNotes: typeof body.userNotes === 'string' ? body.userNotes : undefined,
          tags: Array.isArray(body.tags) ? body.tags.map(String).filter(Boolean) : undefined,
        })
        if (!updated) {
          sendJson(res, 404, { ok: false, error: 'VIDEO_NOT_FOUND' })
          return
        }
        app.mdSync.syncForVideo(videoId)
        sendJson(res, 200, { ok: true, video: updated })
        return
      }

      if (method === 'DELETE' && videoMatch) {
        const videoId = decodeURIComponent(videoMatch[1]!)
        const deleted = app.repo.deleteVideo(videoId)
        if (!deleted) {
          sendJson(res, 404, { ok: false, error: 'VIDEO_NOT_FOUND' })
          return
        }
        sendJson(res, 200, { ok: true, deleted: true, videoId })
        return
      }

      if (method === 'POST' && pathname === '/retention/sweep') {
        const results = app.retention.sweepAllAnalyzed()
        sendJson(res, 200, { ok: true, results })
        return
      }

      if (method === 'GET' && pathname === '/jobs') {
        sendJson(res, 200, { ok: true, jobs: app.listJobs() })
        return
      }

      if (method === 'POST' && pathname === '/jobs/clear-finished') {
        const removed = app.clearFinishedJobs()
        sendJson(res, 200, { ok: true, removed, jobs: app.listJobs() })
        return
      }

      const jobRetryMatch = pathname.match(/^\/jobs\/([^/]+)\/retry$/)
      if (method === 'POST' && jobRetryMatch) {
        const jobId = decodeURIComponent(jobRetryMatch[1]!)
        const body = await readJsonBody(req)
        const modeRaw = typeof body.analysisMode === 'string' ? body.analysisMode : undefined
        const overrideMode = (modeRaw === 'audio-visual' || modeRaw === 'visual-only' || modeRaw === 'auto')
          ? modeRaw
          : undefined
        const job = app.retryJob(jobId, overrideMode)
        sendJson(res, 202, { ok: true, job })
        return
      }

      const jobItemMatch = pathname.match(/^\/jobs\/([^/]+)$/)
      if (method === 'DELETE' && jobItemMatch) {
        const jobId = decodeURIComponent(jobItemMatch[1]!)
        const deleted = app.deleteJob(jobId)
        if (!deleted) {
          sendJson(res, 404, { ok: false, error: 'JOB_NOT_FOUND' })
          return
        }
        sendJson(res, 200, { ok: true, deleted: true, jobId })
        return
      }

      // ── Skill 库与蒸馏管理 ───────────────────────────────────────────────
      if (method === 'GET' && pathname === '/skills') {
        const qp = urlObj.searchParams
        const rawStatus = qp.get('status')
        const status: SkillStatus | undefined = rawStatus === 'draft' || rawStatus === 'installed' ? rawStatus : undefined
        const skills = app.repo.listSkills({
          status,
          categoryId: qp.get('categoryId') ?? undefined,
          query: qp.get('q') ?? undefined,
        })
        sendJson(res, 200, { ok: true, skills, dshSkillsRoot: app.skillDistiller.getDshSkillsRoot() })
        return
      }

      if (method === 'POST' && pathname === '/skills/distill') {
        const body = await readJsonBody(req)
        const skill = await app.skillDistiller.distill({
          videoIds: Array.isArray(body.videoIds) ? body.videoIds.map(String).filter(Boolean) : undefined,
          topicId: typeof body.topicId === 'string' && body.topicId.trim() ? body.topicId.trim() : undefined,
          entityId: typeof body.entityId === 'string' && body.entityId.trim() ? body.entityId.trim() : undefined,
          prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
          existingSkillId: typeof body.existingSkillId === 'string' && body.existingSkillId.trim() ? body.existingSkillId.trim() : undefined,
          preferredSlug: typeof body.preferredSlug === 'string' ? body.preferredSlug : undefined,
        })
        sendJson(res, 200, { ok: true, skill })
        return
      }

      const skillInstallMatch = pathname.match(/^\/skills\/([^/]+)\/install$/)
      if (method === 'POST' && skillInstallMatch) {
        const skillId = decodeURIComponent(skillInstallMatch[1]!)
        const body = await readJsonBody(req)
        const skill = app.skillDistiller.installToDsh(
          skillId,
          typeof body.slug === 'string' ? body.slug : undefined,
        )
        sendJson(res, 200, { ok: true, skill })
        return
      }

      const skillUninstallMatch = pathname.match(/^\/skills\/([^/]+)\/uninstall$/)
      if (method === 'POST' && skillUninstallMatch) {
        const skillId = decodeURIComponent(skillUninstallMatch[1]!)
        const skill = app.skillDistiller.uninstallFromDsh(skillId)
        sendJson(res, 200, { ok: true, skill })
        return
      }

      const skillEvolveMatch = pathname.match(/^\/skills\/([^/]+)\/evolve$/)
      if (method === 'POST' && skillEvolveMatch) {
        const skillId = decodeURIComponent(skillEvolveMatch[1]!)
        const body = await readJsonBody(req)
        const skill = await app.skillDistiller.distill({
          existingSkillId: skillId,
          videoIds: Array.isArray(body.videoIds) ? body.videoIds.map(String).filter(Boolean) : undefined,
          topicId: typeof body.topicId === 'string' && body.topicId.trim() ? body.topicId.trim() : undefined,
          entityId: typeof body.entityId === 'string' && body.entityId.trim() ? body.entityId.trim() : undefined,
          prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
        })
        sendJson(res, 200, { ok: true, skill })
        return
      }

      const skillZipMatch = pathname.match(/^\/skills\/([^/]+)\/export-zip$/)
      if (method === 'GET' && skillZipMatch) {
        const skillId = decodeURIComponent(skillZipMatch[1]!)
        const { filename, buffer } = app.skillDistiller.exportSkillZip(skillId)
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
          'Content-Length': buffer.length,
        })
        res.end(buffer)
        return
      }

      const skillItemMatch = pathname.match(/^\/skills\/([^/]+)$/)
      if (method === 'GET' && skillItemMatch) {
        const skillId = decodeURIComponent(skillItemMatch[1]!)
        const skill = app.repo.getSkillById(skillId)
        if (!skill) {
          sendJson(res, 404, { ok: false, error: 'SKILL_NOT_FOUND' })
          return
        }
        const sourceVideos = skill.sourceVideoIds
          .map(vid => app.repo.getVideoById(vid))
          .filter((v): v is NonNullable<typeof v> => v !== null)
          .map(v => ({ id: v.id, title: v.title, accountName: v.accountName || v.accountId, publishedAt: v.publishedAt }))
        sendJson(res, 200, {
          ok: true,
          skill,
          markdownPath: app.mdSync.getSkillMarkdownPath(skill.slug),
          sourceVideos,
          dshSkillsRoot: app.skillDistiller.getDshSkillsRoot(),
        })
        return
      }

      if (method === 'PATCH' && skillItemMatch) {
        const skillId = decodeURIComponent(skillItemMatch[1]!)
        const body = await readJsonBody(req)
        const updated = app.skillDistiller.updateSkill(skillId, {
          slug: typeof body.slug === 'string' && body.slug.trim() ? body.slug.trim() : undefined,
          name: typeof body.name === 'string' ? body.name : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          tags: Array.isArray(body.tags) ? body.tags.map(String).filter(Boolean) : undefined,
          skillMd: typeof body.skillMd === 'string' ? body.skillMd : undefined,
          referencesMd: typeof body.referencesMd === 'string' ? body.referencesMd : undefined,
        })
        sendJson(res, 200, { ok: true, skill: updated })
        return
      }

      if (method === 'DELETE' && skillItemMatch) {
        const skillId = decodeURIComponent(skillItemMatch[1]!)
        app.skillDistiller.deleteSkill(skillId)
        sendJson(res, 200, { ok: true, deleted: true, skillId })
        return
      }

      if (method === 'POST' && pathname === '/jobs/collect') {
        const body = await readJsonBody(req)
        const allowedPlatforms = new Set(['douyin', 'bilibili', 'xiaohongshu', 'zhihu', 'web'])
        const platform = typeof body.platform === 'string' && allowedPlatforms.has(body.platform)
          ? body.platform
          : (typeof body.url === 'string' && body.url.trim() ? 'web' : '')
        if (!platform) {
          fail('INVALID_INPUT', '请提供有效的链接或支持的平台（douyin / bilibili / xiaohongshu / zhihu / web）')
        }
        const job = app.startCollectJob({
          ...(body as Record<string, unknown>),
          platform,
        } as unknown as Parameters<VideoKbApplication['startCollectJob']>[0])
        sendJson(res, 202, { ok: true, job })
        return
      }

      if (method === 'POST' && pathname === '/jobs/upload-images') {
        const body = await readJsonBody(req, 70 * 1024 * 1024)
        const rawImages = Array.isArray(body.images) ? body.images as Array<Record<string, unknown>> : []
        if (rawImages.length === 0) {
          fail('INVALID_INPUT', '请至少上传 1 张图片')
        }
        if (rawImages.length > 20) {
          fail('INVALID_INPUT', '单次最多上传 20 张图片')
        }
        const batchDir = path.join(app.config.mediaRoot, 'images', `batch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`)
        fs.mkdirSync(batchDir, { recursive: true })
        const savedPaths: string[] = []
        let totalBytes = 0
        for (let i = 0; i < rawImages.length; i++) {
          const item = rawImages[i]!
          const rawB64 = String(item.dataBase64 ?? '').replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
          if (!rawB64) continue
          const buf = Buffer.from(rawB64, 'base64')
          totalBytes += buf.length
          if (totalBytes > 50 * 1024 * 1024) {
            fail('INVALID_INPUT', '图片总大小超过 50MB 上限')
          }
          const origName = String(item.filename ?? `image-${i + 1}.png`)
          const mime = String(item.mimeType ?? '')
          const extFromName = path.extname(origName).toLowerCase()
          const ext = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(extFromName)
            ? extFromName
            : (mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : mime.includes('gif') ? '.gif' : '.jpg')
          const outPath = path.join(batchDir, `img-${String(i + 1).padStart(2, '0')}${ext}`)
          fs.writeFileSync(outPath, buf)
          savedPaths.push(outPath)
        }
        if (savedPaths.length === 0) {
          fail('INVALID_INPUT', '未解析到有效的图片内容')
        }
        const jobs = app.startImageIngestJob({
          imagePaths: savedPaths,
          title: typeof body.title === 'string' ? body.title : undefined,
          accountName: typeof body.accountName === 'string' ? body.accountName : undefined,
          prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
          splitPerImage: body.splitPerImage === true,
          distillSkill: body.distillSkill === true,
          distillSkillPrompt: typeof body.distillSkillPrompt === 'string' ? body.distillSkillPrompt : undefined,
        })
        sendJson(res, 202, { ok: true, jobs, job: jobs[0], imageCount: savedPaths.length })
        return
      }

      if (method === 'POST' && pathname === '/jobs/upload') {
        const qp = urlObj.searchParams
        const rawFilename = (qp.get('filename') ?? 'upload.mp4').trim()
        const safeBase = path.basename(rawFilename).replace(/[^A-Za-z0-9._\u4e00-\u9fff-]/g, '_') || 'upload.mp4'
        const ext = (path.extname(safeBase).toLowerCase() || '.mp4')
        const allowedExts = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi', '.flv'])
        if (!allowedExts.has(ext)) {
          fail('INVALID_INPUT', `不支持的视频格式：${ext}（支持 mp4/mov/mkv/webm/m4v/avi/flv）`)
        }

        const uploadDir = path.join(app.config.mediaRoot, 'uploads')
        fs.mkdirSync(uploadDir, { recursive: true })
        const uniqueName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`
        const targetPath = path.join(uploadDir, uniqueName)

        const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024 // 2 GB
        let written = 0
        await new Promise<void>((resolve, reject) => {
          const ws = fs.createWriteStream(targetPath)
          let settled = false
          const abortWith = (err: Error) => {
            if (settled) return
            settled = true
            ws.destroy()
            try { if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath) } catch { /* ignore */ }
            reject(err)
          }
          req.on('data', (chunk: Buffer) => {
            written += chunk.length
            if (written > MAX_UPLOAD_BYTES) {
              req.pause()
              abortWith(Object.assign(new Error('视频文件超过 2GB 上限'), { code: 'INVALID_INPUT' }))
            }
          })
          req.on('error', err => abortWith(err))
          ws.on('error', err => abortWith(err))
          ws.on('finish', () => {
            if (settled) return
            settled = true
            resolve()
          })
          req.pipe(ws)
        })

        if (written === 0) {
          try { if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath) } catch { /* ignore */ }
          fail('INVALID_INPUT', '上传的视频文件为空')
        }

        const rawMode = qp.get('analysisMode') ?? undefined
        const uploadAnalysisMode = (rawMode === 'audio-visual' || rawMode === 'visual-only' || rawMode === 'auto')
          ? rawMode
          : undefined
        const job = app.startUploadIngestJob({
          localVideoPath: targetPath,
          originalFilename: safeBase,
          title: qp.get('title') ?? undefined,
          accountName: qp.get('accountName') ?? undefined,
          keepVideo: qp.get('keepVideo') === '1',
          analysisMode: uploadAnalysisMode,
          distillSkill: qp.get('distillSkill') === '1' || qp.get('distillSkill') === 'true',
          distillSkillPrompt: qp.get('distillSkillPrompt') ?? undefined,
        })
        sendJson(res, 202, { ok: true, job, bytes: written })
        return
      }

      if (method === 'POST' && pathname === '/collect') {
        const body = await readJsonBody(req)
        if (body.platform !== 'douyin' && body.platform !== 'bilibili') {
          fail('INVALID_INPUT', 'platform 必须为 douyin 或 bilibili')
        }
        const result = await app.collectAndOptionallyAnalyze(body as unknown as Parameters<VideoKbApplication['collectAndOptionallyAnalyze']>[0])
        sendJson(res, 200, { ok: true, result })
        return
      }

      if (method === 'POST' && pathname === '/ingest') {
        const body = await readJsonBody(req)
        if (!body.item || typeof body.item !== 'object') {
          fail('INVALID_INPUT', 'ingest 必须提供 item 对象')
        }
        const result = await app.ingestItem(
          body.item as Parameters<VideoKbApplication['ingestItem']>[0],
          {
            keepVideo: Boolean(body.keepVideo),
            prebuiltTranscript: typeof body.transcript === 'string' ? body.transcript : undefined,
          },
        )
        sendJson(res, 200, { ok: true, result })
        return
      }

      if (method === 'POST' && pathname === '/sync-markdown') {
        const body = await readJsonBody(req)
        const result = typeof body.videoId === 'string'
          ? app.mdSync.syncForVideo(body.videoId)
          : app.mdSync.syncAll()
        sendJson(res, 200, { ok: true, result })
        return
      }

      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', path: pathname })
    } catch (cause) {
      const code = (cause as { code?: string })?.code ?? 'INTERNAL_ERROR'
      const message = cause instanceof Error ? cause.message : String(cause)
      const status = (code === 'INVALID_INPUT' || code === 'VISION_MODEL_REQUIRED' || code === 'MEDIA_PROCESS_FAILED' || code === 'OBSIDIAN_NOT_INSTALLED')
        ? 400
        : code === 'NOT_FOUND' ? 404 : 500
      sendJson(res, status, { ok: false, error: { code, message } })
    }
  }
}

export function createDshRoute(app: VideoKbApplication) {
  return {
    kind: 'prefix' as const,
    path: API_PREFIX,
    handler: createHttpHandler(app),
  }
}
