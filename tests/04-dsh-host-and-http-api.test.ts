import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { MockAsrProvider } from '../src/analyzer/asr-provider.ts'
import { HeuristicLlmProvider } from '../src/analyzer/llm-provider.ts'
import { apply, type DshHostContext } from '../src/host/index.ts'
import { createVideoKbBotHandler } from '../src/host/bot-handler.ts'
import { parseXiaohongshuHtml, parseZhihuHtml, WebArticleCollector } from '../src/collector/web-collector.ts'
import { parseImportedNoteOrMindMap } from '../src/collector/mindmap-parser.ts'
import { VideoKbApplication } from '../src/host/application.ts'
import { resolveConfig } from '../src/shared/config.ts'
import { API_PREFIX, createHttpHandler } from '../src/host/routes.ts'
import type { DshToolDefinition } from '../src/host/tools.ts'

describe('04. DSH Cordis Plugin Host Integration & HTTP REST API / Web Panel', () => {
  it('registers all 8 DSH tools and webServer route, executes tools, serves panel and REST APIs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkb-host-'))
    const registeredTools = new Map<string, DshToolDefinition>()
    const registeredRoutes: Array<{ kind: string; path: string; handler: ReturnType<typeof createHttpHandler> }> = []
    const registeredBotHandlers: Array<{
      id: string
      match(msg: Record<string, unknown>): boolean
      handle(msg: Record<string, unknown>): Promise<{ handled: boolean; immediateReply?: string }>
    }> = []
    const effects: Array<() => void> = []

    const mockCtx: DshHostContext = {
      get(name: string) {
        if (name === 'dshLinkRouter') {
          return {
            registerHandler(h: typeof registeredBotHandlers[number]) {
              registeredBotHandlers.push(h)
              return () => {
                const i = registeredBotHandlers.indexOf(h)
                if (i >= 0) registeredBotHandlers.splice(i, 1)
              }
            },
          }
        }
        return (mockCtx as Record<string, unknown>)[name]
      },
      tools: {
        register(tool) {
          registeredTools.set(tool.name, tool)
          return () => { registeredTools.delete(tool.name) }
        },
      },
      webServer: {
        register(route) {
          registeredRoutes.push(route)
          return () => {
            const idx = registeredRoutes.indexOf(route)
            if (idx >= 0) registeredRoutes.splice(idx, 1)
          }
        },
      },
      effect(cb) {
        const clean = cb()
        if (typeof clean === 'function') effects.push(clean)
      },
      llm: {
        listProviders() {
          return [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'openai', name: 'OpenAI' }]
        },
        async listModels(providerId: string) {
          if (providerId === 'deepseek') {
            return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }]
          }
          return [{ id: 'gpt-4o', name: 'GPT-4o (Vision)' }]
        },
      },
      agentDefaultModel: {
        currentSelection() {
          return { provider: 'deepseek', model: 'deepseek-chat' }
        },
      },
    }

    const { app, dispose } = apply(
      mockCtx,
      {
        dataRoot: tmpDir,
        llm: { provider: 'heuristic', model: 'heuristic' },
        github: { enrichOnline: false, apiBaseUrl: 'https://api.github.com' },
      },
      {
        asr: new MockAsrProvider('这是测试口播，推荐 github.com/mobile-next/mobile-mcp 项目。'),
        android: {
          async listDevices() { return [] },
          async collectShareLinks() { return [] },
          async recordVideoWithScrcpy() { throw new Error('offline-test-record') },
        },
        downloader: {
          async downloadVideo() { throw new Error('offline-test-download') },
          async extractAudio() { return '' },
          async extractKeyframes() { return [] },
        },
        llm: new HeuristicLlmProvider(),
      },
    )

    let server: http.Server | null = null
    try {
      // 1. Verify Cordis registrations (15 tools including vkb_distill_skill & vkb_skills)
      assert.equal(registeredTools.size, 16)
      assert.ok(registeredTools.has('vkb_ingest_url'))
      for (const toolName of [
        'vkb_collect', 'vkb_analyze', 'vkb_search', 'vkb_graph',
        'vkb_entities', 'vkb_retention', 'vkb_export_md', 'vkb_synthesize',
        'vkb_ask', 'vkb_ingest_images', 'vkb_consolidate_kb', 'vkb_evergreen_wiki',
        'vkb_distill_skill', 'vkb_skills', 'vkb_doctor',
      ]) {
        assert.ok(registeredTools.has(toolName), `missing tool ${toolName}`)
      }
      assert.equal(registeredRoutes.length, 1)
      assert.equal(registeredRoutes[0]!.path, API_PREFIX)

      // 2. Execute vkb_analyze tool directly
      const analyzeRes = await registeredTools.get('vkb_analyze')!.execute({
        item: {
          platform: 'douyin',
          externalVideoId: 'dy-tool-1',
          accountExternalId: 'li-account',
          accountName: '隶先生数智视界',
          title: 'Mobile MCP 接入 AI 控制手机教程',
          description: '项目地址 https://github.com/mobile-next/mobile-mcp',
          pinnedComments: '',
          sourceUrl: 'https://www.douyin.com/video/dy-tool-1',
          publishedAt: '2026-12-09',
          durationSec: 60,
          captureMode: 'direct-url',
          localVideoPath: null,
        },
        transcript: '本期介绍如何把 https://github.com/mobile-next/mobile-mcp 接入 DeepSeek Harness 实现安卓手机控制。',
      }) as { ok: boolean; data: { video: { id: string } } }
      assert.equal(analyzeRes.ok, true)
      const videoId = analyzeRes.data.video.id

      // 3. Execute vkb_search, vkb_entities, vkb_graph, vkb_doctor tools
      const searchRes = await registeredTools.get('vkb_search')!.execute({ query: 'mobile-mcp 手机控制' }) as { ok: boolean; data: unknown[] }
      assert.equal(searchRes.ok, true)
      assert.equal(searchRes.data.length, 1)

      const doctorRes = await registeredTools.get('vkb_doctor')!.execute({}) as { ok: boolean; data: { providers: { llm: string } } }
      assert.equal(doctorRes.ok, true)
      assert.equal(doctorRes.data.providers.llm, 'heuristic')

      // 4. Spin up real HTTP server using registered route handler & test REST API + Web Panel
      server = http.createServer((req, res) => {
        void registeredRoutes[0]!.handler(req, res)
      })
      await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
      const addr = server.address() as { port: number }
      const base = `http://127.0.0.1:${addr.port}${API_PREFIX}`

      const panelResp = await fetch(`${base}/panel`)
      assert.equal(panelResp.status, 200)
      const panelHtml = await panelResp.text()
      assert.ok(panelHtml.includes('DSH Media KB'))
      assert.ok(panelHtml.includes('g6GraphContainer'))
      assert.ok(panelHtml.includes('/api/video-kb/assets/styles/panel.css'))
      assert.ok(panelHtml.includes('/api/video-kb/assets/js/01-core.js'))
      assert.ok(panelHtml.includes('data-palette'))
      const cssText = await (await fetch(`${base}/assets/styles/panel.css`)).text()
      assert.ok(cssText.includes('--dsw-alias-bg-base'))
      const coreJs = await (await fetch(`${base}/assets/js/01-core.js`)).text()
      assert.ok(coreJs.includes('function escHtml'))
      assert.ok(coreJs.includes('initHostThemeBridge'))
      const detailJs = await (await fetch(`${base}/assets/js/02-detail.js`)).text()
      assert.ok(detailJs.includes('articleMindMapBox'))

      const badJsonResp = await fetch(`${base}/collect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid-json',
      })
      assert.equal(badJsonResp.status, 400)

      const badCollectResp = await fetch(`${base}/collect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'unknown' }),
      })
      assert.equal(badCollectResp.status, 400)

      const modelsResp = await fetch(`${base}/models`)
      assert.equal(modelsResp.status, 200)
      const modelsJson = await modelsResp.json() as {
        ok: boolean
        dshConnected: boolean
        defaultModel: { provider: string; model: string }
        groups: Array<{ id: string; models: Array<{ id: string }> }>
      }
      assert.equal(modelsJson.ok, true)
      assert.equal(modelsJson.dshConnected, true)
      assert.equal(modelsJson.defaultModel.model, 'deepseek-chat')
      assert.equal(modelsJson.groups.length, 2)

      const saveModelResp = await fetch(`${base}/settings/models`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          summaryModel: { provider: 'openai', model: 'gpt-4o' },
          graphModel: { provider: 'deepseek', model: 'deepseek-reasoner' },
          asrProvider: 'cloud-openai',
          asrApiBaseUrl: 'https://api.example.com/v1',
          asrApiKey: 'sk-test-secret',
          embeddingProvider: 'ollama',
          embeddingApiBaseUrl: 'http://127.0.0.1:11434/v1',
          embeddingModel: 'nomic-embed-text',
          githubToken: 'ghp_test_token',
        }),
      })
      assert.equal(saveModelResp.status, 200)
      const saveModelJson = await saveModelResp.json() as {
        ok: boolean
        settings: {
          summaryModel: { model: string }
          graphModel: { model: string }
          asrProvider: string
          hasAsrApiKey: boolean
          embeddingProvider: string
          embeddingModel: string
          hasGithubToken: boolean
        }
      }
      assert.equal(saveModelJson.settings.summaryModel.model, 'gpt-4o')
      assert.equal(saveModelJson.settings.graphModel.model, 'deepseek-reasoner')
      assert.equal(saveModelJson.settings.asrProvider, 'cloud-openai')
      assert.equal(saveModelJson.settings.hasAsrApiKey, true)
      assert.equal(saveModelJson.settings.embeddingProvider, 'ollama')
      assert.equal(saveModelJson.settings.embeddingModel, 'nomic-embed-text')
      assert.equal(saveModelJson.settings.hasGithubToken, true)

      // Restore local-hash embedding so subsequent offline reanalyze test does not hit localhost:11434
      const restoreEmbResp = await fetch(`${base}/settings/models`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ embeddingProvider: 'local-hash' }),
      })
      assert.equal(restoreEmbResp.status, 200)

      const customVault = path.join(tmpDir, 'custom-vault')
      const storageResp = await fetch(`${base}/settings/storage`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vaultRoot: customVault, syncNow: true }),
      })
      assert.equal(storageResp.status, 200)
      const storageJson = await storageResp.json() as {
        ok: boolean
        storage: { vaultRoot: string }
        synced: { writtenFiles: string[] }
      }
      assert.equal(storageJson.storage.vaultRoot, customVault)
      assert.ok(storageJson.synced.writtenFiles.length >= 1)
      assert.equal(fs.existsSync(storageJson.synced.writtenFiles[0]!), true)

      const overviewResp = await fetch(`${base}/overview`)
      assert.equal(overviewResp.status, 200)
      const overview = await overviewResp.json() as { ok: boolean; stats: { videos: number; githubRepos: number } }
      assert.equal(overview.ok, true)
      assert.equal(overview.stats.videos, 1)
      assert.equal(overview.stats.githubRepos, 1)

      const retentionResp = await fetch(`${base}/videos/${encodeURIComponent(videoId)}/retention`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keepVideo: true }),
      })
      assert.equal(retentionResp.status, 200)
      const retJson = await retentionResp.json() as { ok: boolean; video: { keepVideo: boolean } }
      assert.equal(retJson.video.keepVideo, true)

      const graphResp = await fetch(`${base}/graph?centerType=entity&centerId=${encodeURIComponent('github:mobile-next/mobile-mcp')}`)
      assert.equal(graphResp.status, 200)
      const graphJson = await graphResp.json() as { ok: boolean; coveredBy: unknown[] }
      assert.equal(graphJson.coveredBy.length, 1)

      // Phase 1: inline video edit + userNotes
      const editResp = await fetch(`${base}/videos/${encodeURIComponent(videoId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Mobile MCP 实战教程（已编辑）',
          userNotes: '我的个人批注：ADB 连接前先确认开发者选项',
          tags: ['MCP', '实战批注'],
        }),
      })
      assert.equal(editResp.status, 200)
      const editJson = await editResp.json() as { ok: boolean; video: { title: string; userNotes: string } }
      assert.equal(editJson.video.title, 'Mobile MCP 实战教程（已编辑）')
      assert.ok(editJson.video.userNotes.includes('个人批注'))

      // Phase 2: MindMap tree API (global + single video)
      const mmGlobalResp = await fetch(`${base}/mindmap`)
      assert.equal(mmGlobalResp.status, 200)
      const mmGlobal = await mmGlobalResp.json() as { ok: boolean; tree: { children: unknown[] } }
      assert.ok(mmGlobal.tree.children.length >= 1)

      const mmSingleResp = await fetch(`${base}/mindmap?videoId=${encodeURIComponent(videoId)}`)
      assert.equal(mmSingleResp.status, 200)
      const mmSingle = await mmSingleResp.json() as { ok: boolean; tree: { id: string } }
      assert.ok(mmSingle.tree.id.includes(videoId))

      // Phase 3: NotebookLM RAG chat with citations
      const chatResp = await fetch(`${base}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Mobile MCP 怎么控制手机？' }),
      })
      assert.equal(chatResp.status, 200)
      const chatJson = await chatResp.json() as { ok: boolean; result: { answer: string; citations: Array<{ videoId: string }> } }
      assert.ok(chatJson.result.answer.length > 0)
      assert.ok(chatJson.result.citations.some(c => c.videoId === videoId))

      // Topic CRUD + bind video + synthesize MD/PDF/PPTX + download check
      const topicResp = await fetch(`${base}/topics`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '手机自动化专题', description: 'AI 控制手机全流程', videoIds: [videoId] }),
      })
      assert.equal(topicResp.status, 200)
      const topicJson = await topicResp.json() as { ok: boolean; topic: { id: string; videoCount: number } }
      assert.equal(topicJson.topic.videoCount, 1)

      const synthResp = await fetch(`${base}/synthesize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topicId: topicJson.topic.id,
          formats: ['markdown', 'pdf', 'pptx'],
        }),
      })
      assert.equal(synthResp.status, 200)
      const synthJson = await synthResp.json() as {
        ok: boolean
        result: { videoCount: number; files: Array<{ format: string; filename: string; fullPath: string }> }
      }
      assert.equal(synthJson.result.videoCount, 1)
      assert.equal(synthJson.result.files.length, 3)
      for (const f of synthJson.result.files) {
        assert.equal(fs.existsSync(f.fullPath), true)
        const dlResp = await fetch(`${base}/exports/download?file=${encodeURIComponent(f.filename)}`)
        assert.equal(dlResp.status, 200)
      }

      // Visual-only reanalyze on a text-only note (no MP4, no keyframes) returns clear 400 MEDIA_PROCESS_FAILED
      const visualNoFrameResp = await fetch(`${base}/videos/${encodeURIComponent(videoId)}/reanalyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ analysisMode: 'visual-only' }),
      })
      assert.equal(visualNoFrameResp.status, 400)
      const visualNoFrameJson = await visualNoFrameResp.json() as { ok: boolean; error: { code: string } }
      assert.equal(visualNoFrameJson.error.code, 'MEDIA_PROCESS_FAILED')

      // Standard reanalyze succeeds and preserves userNotes
      const reanalyzeResp = await fetch(`${base}/videos/${encodeURIComponent(videoId)}/reanalyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ analysisMode: 'audio-visual' }),
      })
      assert.equal(reanalyzeResp.status, 200)
      const reanalyzeJson = await reanalyzeResp.json() as {
        ok: boolean
        result: { video: { analysisMode: string; userNotes: string } }
      }
      assert.equal(reanalyzeJson.result.video.analysisMode, 'audio-visual')
      assert.ok(reanalyzeJson.result.video.userNotes.includes('个人批注'))

      // Vision model & default analysisMode settings persistence + secret masking
      const visionSettingsResp = await fetch(`${base}/settings/models`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          visionProvider: 'openai-compatible',
          visionModel: 'gpt-4o-mini',
          visionApiBaseUrl: 'https://api.example.com/v1',
          visionApiKey: 'sk-vision-secret',
          defaultAnalysisMode: 'auto',
          visualMaxKeyframes: 16,
        }),
      })
      assert.equal(visionSettingsResp.status, 200)
      const vsJson = await visionSettingsResp.json() as {
        ok: boolean
        settings: {
          visionProvider: string
          visionModel: string
          hasVisionApiKey: boolean
          visionApiKey?: string
          defaultAnalysisMode: string
          visualMaxKeyframes: number
        }
      }
      assert.equal(vsJson.settings.visionProvider, 'openai-compatible')
      assert.equal(vsJson.settings.visionModel, 'gpt-4o-mini')
      assert.equal(vsJson.settings.hasVisionApiKey, true)
      assert.equal(vsJson.settings.visionApiKey, undefined)
      assert.equal(vsJson.settings.defaultAnalysisMode, 'auto')
      assert.equal(vsJson.settings.visualMaxKeyframes, 16)

      // Reset visionProvider back to follow-llm for subsequent offline upload test
      await fetch(`${base}/settings/models`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visionProvider: 'follow-llm', defaultAnalysisMode: 'audio-visual' }),
      })

      // DSH tool schemas include analysisMode on vkb_collect and vkb_analyze
      const collectTool = registeredTools.get('vkb_collect') as { parameters: { properties: Record<string, unknown> } } | undefined
      const analyzeTool = registeredTools.get('vkb_analyze') as { parameters: { properties: Record<string, unknown> } } | undefined
      assert.ok(collectTool?.parameters?.properties?.analysisMode)
      assert.ok(analyzeTool?.parameters?.properties?.analysisMode)

      // Vendor AntV G6 + Three.js + 3d-force-graph bundle routes & path traversal guard
      const g6Resp = await fetch(`${base}/vendor/g6.min.js`)
      assert.equal(g6Resp.status, 200)
      const g6Text = await g6Resp.text()
      assert.ok(g6Text.length > 100000)

      const threeResp = await fetch(`${base}/vendor/three.min.js`)
      assert.equal(threeResp.status, 200)
      assert.ok((await threeResp.text()).length > 100000)

      const fg3dResp = await fetch(`${base}/vendor/3d-force-graph.min.js`)
      assert.equal(fg3dResp.status, 200)
      assert.ok((await fg3dResp.text()).length > 100000)

      const illegalVendorResp = await fetch(`${base}/vendor/package.json`)
      assert.equal(illegalVendorResp.status, 404)

      // Obsidian deep-link metadata (/overview vaultRoot, /videos/:id markdownPath, /graph meta.markdownPath)
      const ovObsResp = await fetch(`${base}/overview`)
      const ovObsJson = await ovObsResp.json() as { ok: boolean; vaultRoot?: string }
      assert.ok(ovObsJson.vaultRoot && ovObsJson.vaultRoot.length > 0)

      const vidObsResp = await fetch(`${base}/videos/${encodeURIComponent(videoId)}`)
      const vidObsJson = await vidObsResp.json() as { ok: boolean; markdownPath?: string }
      assert.ok(vidObsJson.markdownPath && vidObsJson.markdownPath.endsWith('.md'))

      const graphObsResp = await fetch(`${base}/graph`)
      const graphObsJson = await graphObsResp.json() as {
        ok: boolean
        graph: { nodes: Array<{ nodeType: string; meta?: { markdownPath?: string } }> }
      }
      const videoGraphNode = graphObsJson.graph.nodes.find(n => n.nodeType === 'video')
      assert.ok(videoGraphNode?.meta?.markdownPath?.endsWith('.md'))

      // Obsidian .obsidian/graph.json non-intrusive sync
      const syncObsResp = await fetch(`${base}/sync-markdown`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      assert.equal(syncObsResp.status, 200)
      const obsGraphJsonPath = path.join(ovObsJson.vaultRoot!, '.obsidian', 'graph.json')
      assert.equal(fs.existsSync(obsGraphJsonPath), true)
      const obsGraphData = JSON.parse(fs.readFileSync(obsGraphJsonPath, 'utf8')) as { colorGroups?: unknown[]; repelStrength?: number }
      assert.ok(Array.isArray(obsGraphData.colorGroups) && obsGraphData.colorGroups.length >= 5)
      // Verify user customization is NOT overwritten on subsequent sync
      obsGraphData.repelStrength = 42
      fs.writeFileSync(obsGraphJsonPath, JSON.stringify(obsGraphData, null, 2), 'utf8')
      await fetch(`${base}/sync-markdown`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      const afterObsGraphData = JSON.parse(fs.readFileSync(obsGraphJsonPath, 'utf8')) as { repelStrength?: number }
      assert.equal(afterObsGraphData.repelStrength, 42)

      const enrichResp = await fetch(`${base}/videos/${encodeURIComponent(videoId)}/enrich`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      assert.equal(enrichResp.status, 200)

      const sweepResp = await fetch(`${base}/retention/sweep`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      assert.equal(sweepResp.status, 200)

      const delResp = await fetch(`${base}/videos/${encodeURIComponent(videoId)}`, { method: 'DELETE' })
      assert.equal(delResp.status, 200)
      const afterDelResp = await fetch(`${base}/videos/${encodeURIComponent(videoId)}`)
      assert.equal(afterDelResp.status, 404)

      // Test local video upload streaming endpoint -> background ingest job
      const uploadResp = await fetch(
        `${base}/jobs/upload?filename=${encodeURIComponent('local-demo.mp4')}&title=${encodeURIComponent('本地上传测试视频')}&accountName=${encodeURIComponent('测试来源')}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: Buffer.from('fake-mp4-binary-payload-for-upload-test'),
        },
      )
      assert.equal(uploadResp.status, 202)
      const uploadJson = await uploadResp.json() as { ok: boolean; job: { id: string } }
      assert.equal(uploadJson.ok, true)

      let uploadedDone = false
      for (let i = 0; i < 30; i++) {
        const jobsResp = await fetch(`${base}/jobs`)
        const jobsJson = await jobsResp.json() as { jobs: Array<{ id: string; status: string }> }
        const found = jobsJson.jobs.find(j => j.id === uploadJson.job.id)
        if (found?.status === 'done') {
          uploadedDone = true
          break
        }
        await new Promise(r => setTimeout(r, 50))
      }
      assert.equal(uploadedDone, true)

      // Test failed collect job persistence, retry, delete, and clear-finished APIs
      const failJobResp = await fetch(`${base}/jobs/collect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'douyin', mode: 'direct-url', url: '' }),
      })
      assert.equal(failJobResp.status, 202)
      const failJobJson = await failJobResp.json() as { ok: boolean; job: { id: string } }
      let failedJobRecorded = false
      for (let i = 0; i < 30; i++) {
        const jr = await fetch(`${base}/jobs`)
        const jj = await jr.json() as { jobs: Array<{ id: string; status: string; retryable?: boolean; error?: string }> }
        const f = jj.jobs.find(j => j.id === failJobJson.job.id)
        if (f?.status === 'error' && f.retryable && f.error) {
          failedJobRecorded = true
          break
        }
        await new Promise(r => setTimeout(r, 50))
      }
      assert.equal(failedJobRecorded, true)

      const retryResp = await fetch(`${base}/jobs/${encodeURIComponent(failJobJson.job.id)}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ analysisMode: 'visual-only' }),
      })
      assert.equal(retryResp.status, 202)
      const retryJson = await retryResp.json() as { ok: boolean; job: { id: string; analysisMode: string } }
      assert.equal(retryJson.job.analysisMode, 'visual-only')
      // Wait for retried job to finish (error) then delete it and clear finished jobs
      for (let i = 0; i < 30; i++) {
        const jr = await fetch(`${base}/jobs`)
        const jj = await jr.json() as { jobs: Array<{ id: string; status: string }> }
        const f = jj.jobs.find(j => j.id === retryJson.job.id)
        if (f && (f.status === 'done' || f.status === 'error')) break
        await new Promise(r => setTimeout(r, 50))
      }
      const delJobResp = await fetch(`${base}/jobs/${encodeURIComponent(retryJson.job.id)}`, { method: 'DELETE' })
      assert.equal(delJobResp.status, 200)
      const clearJobsResp = await fetch(`${base}/jobs/clear-finished`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      assert.equal(clearJobsResp.status, 200)

      // Verify vkb_ingest_images tool registration, image upload API (merge & split), and prompt-driven expand API
      const imgTool = registeredTools.get('vkb_ingest_images') as { parameters: { properties: Record<string, unknown> } } | undefined
      assert.ok(imgTool?.parameters?.properties?.imagePaths)
      assert.ok(imgTool?.parameters?.properties?.prompt)

      const fakePngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
      const imgUploadResp = await fetch(`${base}/jobs/upload-images`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          images: [
            { filename: 'arch-1.png', mimeType: 'image/png', dataBase64: fakePngB64 },
            { filename: 'arch-2.png', mimeType: 'image/png', dataBase64: fakePngB64 },
          ],
          title: '架构截图分析测试',
          prompt: '提取图里的开源项目和部署命令',
          splitPerImage: true,
        }),
      })
      assert.equal(imgUploadResp.status, 202)
      const imgUploadJson = await imgUploadResp.json() as { ok: boolean; jobs: unknown[]; imageCount: number }
      assert.equal(imgUploadJson.imageCount, 2)
      assert.equal(imgUploadJson.jobs.length, 2)

      // Expand existing video with custom user instruction
      const expandVid = app.repo.upsertVideo({
        platform: 'image',
        externalVideoId: 'img-expand-1',
        accountId: app.repo.listAccounts()[0]!.id,
        categoryId: 'dev-tools',
        title: 'Docker 部署截图笔记',
        sourceUrl: '',
        captureMode: 'image-upload',
        analysisMode: 'visual-only',
        summary: '展示 docker compose 配置与常用命令。',
        keyPoints: ['使用 docker compose up -d'],
        transcript: '[00:00] 截图展示 docker-compose.yml',
        status: 'analyzed',
      })
      const expandResp = await fetch(`${base}/videos/${encodeURIComponent(expandVid.id)}/expand`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: '把命令整理成一键脚本', enrichOnline: false }),
      })
      assert.equal(expandResp.status, 200)
      const expandJson = await expandResp.json() as { ok: boolean; video: { chapters: Array<{ title: string }> } }
      assert.ok(expandJson.video.chapters.some(c => c.title.includes('扩展分析')))

      // Verify dsh-link pluggable bot handler registration, /kb-status, and #仅画面 enqueue + onSettled callback
      assert.equal(registeredBotHandlers.length, 1)
      const botHandler = registeredBotHandlers[0]!
      assert.equal(botHandler.id, 'dsh-video-kb')
      const statusRes = await botHandler.handle({
        channel: 'wechat',
        messageId: 'wx-1',
        fromUserId: 'owner-1',
        contextToken: 'ctx-1',
        text: '/kb-status',
        urls: [],
        receivedAt: new Date().toISOString(),
        reply: async () => {},
      })
      assert.equal(statusRes.handled, true)
      assert.match(statusRes.immediateReply ?? '', /多媒体知识库队列状态/)

      const settledReplies: string[] = []
      const linkMsg = {
        channel: 'wechat',
        messageId: 'wx-2',
        fromUserId: 'owner-1',
        contextToken: 'ctx-2',
        text: '看看这个 https://www.douyin.com/video/7400001234 #仅画面',
        urls: ['https://www.douyin.com/video/7400001234'],
        receivedAt: new Date().toISOString(),
        reply: async (t: string) => { settledReplies.push(t) },
      }
      assert.equal(botHandler.match(linkMsg), true)
      const enqRes = await botHandler.handle(linkMsg)
      assert.equal(enqRes.handled, true)
      assert.match(enqRes.immediateReply ?? '', /仅画面分析/)
      for (let i = 0; i < 40 && settledReplies.length === 0; i++) {
        await new Promise(r => setTimeout(r, 50))
      }
      assert.equal(settledReplies.length, 1)

      // Test WeChat image save-only behavior + /kb trigger (both image-then-/kb and /kb-then-image)
      const beforeJobsCount = app.listJobs().length
      const tinyPngBase64 = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      ]).toString('base64')
      const imgReplies: string[] = []
      const standaloneImgMsg = {
        channel: 'wechat',
        messageId: 'wx-img-only-1',
        fromUserId: 'wx-user-img',
        contextToken: 'ctx-img-1',
        text: '',
        urls: [],
        images: [{
          id: 'i-1',
          mimeType: 'image/png',
          filename: 'arch_slide.png',
          dataBase64: tinyPngBase64,
          sizeBytes: 16,
        }],
        receivedAt: new Date().toISOString(),
        reply: async (t: string) => { imgReplies.push(t) },
      }
      assert.equal(botHandler.match(standaloneImgMsg), true)
      const saveOnlyRes = await botHandler.handle(standaloneImgMsg)
      assert.equal(saveOnlyRes.handled, true)
      assert.match(saveOnlyRes.immediateReply ?? '', /未解析/)
      // Standalone image must be saved to 99_WeChat_Inbox and MUST NOT enqueue any analysis job
      const inboxDir = path.join(app.config.vaultRoot, '99_WeChat_Inbox', new Date().toISOString().slice(0, 10))
      assert.equal(fs.existsSync(inboxDir), true)
      assert.ok(fs.readdirSync(inboxDir).some(f => f.endsWith('arch_slide.png')))
      assert.equal(app.listJobs().length, beforeJobsCount)

      // Sending /kb triggers analysis of pending saved images
      const kbTriggerMsg = {
        channel: 'wechat',
        messageId: 'wx-kb-trigger-1',
        fromUserId: 'wx-user-img',
        contextToken: 'ctx-img-2',
        text: '/kb 重点提取开源项目与部署命令',
        urls: [],
        receivedAt: new Date().toISOString(),
        reply: async (t: string) => { imgReplies.push(t) },
      }
      assert.equal(botHandler.match(kbTriggerMsg), true)
      const triggerRes = await botHandler.handle(kbTriggerMsg)
      assert.equal(triggerRes.handled, true)
      assert.match(triggerRes.immediateReply ?? '', /已将 1 张暂存图片加入知识库解析队列/)
      assert.equal(app.listJobs().length, beforeJobsCount + 1)
      for (let i = 0; i < 40 && imgReplies.length === 0; i++) {
        await new Promise(r => setTimeout(r, 50))
      }
      assert.equal(imgReplies.length, 1)
      assert.match(imgReplies[0] ?? '', /图片/)

      // Sending /kb when no pending images arms /kb mode, and /kb-clear exits cleanly
      const armRes = await botHandler.handle({
        channel: 'wechat',
        messageId: 'wx-kb-arm-1',
        fromUserId: 'wx-user-img',
        contextToken: 'ctx-img-3',
        text: '/kb 整理会议白板',
        urls: [],
        receivedAt: new Date().toISOString(),
        reply: async () => {},
      })
      assert.equal(armRes.handled, true)
      assert.match(armRes.immediateReply ?? '', /已开启 \/kb 图片解析模式/)
      const clearRes = await botHandler.handle({
        channel: 'wechat',
        messageId: 'wx-kb-clear-1',
        fromUserId: 'wx-user-img',
        contextToken: 'ctx-img-4',
        text: '/kb-clear',
        urls: [],
        receivedAt: new Date().toISOString(),
        reply: async () => {},
      })
      assert.equal(clearRes.handled, true)

      // Knowledge Scaling Module 1-3: Consolidation scan/apply, Macro LOD graph, Evergreen Wiki + Dual-Level RAG
      const rootEnt = app.repo.upsertEntity({ kind: 'topic', name: '昇腾' })
      const dupEnt = app.repo.upsertEntity({ kind: 'topic', name: '昇 腾' })
      const childEnt = app.repo.upsertEntity({ kind: 'topic', name: '昇腾 NPU 生态' })
      app.repo.upsertEdge({ sourceType: 'video', sourceId: expandVid.id, relation: 'COVERS', targetType: 'entity', targetId: dupEnt.id })
      app.repo.upsertEdge({ sourceType: 'video', sourceId: expandVid.id, relation: 'COVERS', targetType: 'entity', targetId: childEnt.id })

      const scanResp = await fetch(`${base}/consolidate/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ useAi: false }),
      })
      assert.equal(scanResp.status, 200)
      const scanJson = await scanResp.json() as {
        ok: boolean
        plan: {
          merges: Array<{ sourceEntityId: string; targetEntityId: string }>
          hierarchies: Array<{ childEntityId: string; parentEntityId?: string; parentName: string }>
        }
      }
      assert.ok(scanJson.plan.merges.length >= 1, 'expected synonym merge suggestion for 昇腾 / 昇 腾')
      assert.ok(scanJson.plan.hierarchies.some(h => h.childEntityId === childEnt.id), 'expected BT/NT hierarchy suggestion')

      const applyResp = await fetch(`${base}/consolidate/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          merges: scanJson.plan.merges.map(m => ({ sourceEntityId: m.sourceEntityId, targetEntityId: m.targetEntityId })),
          hierarchies: scanJson.plan.hierarchies,
          pruneEntityIds: [],
        }),
      })
      assert.equal(applyResp.status, 200)
      const applyJson = await applyResp.json() as { ok: boolean; result: { mergedCount: number; hierarchyAddedCount: number } }
      assert.ok(applyJson.result.mergedCount >= 1)
      assert.ok(applyJson.result.hierarchyAddedCount >= 1)

      // Macro LOD graph view should omit video leaf nodes and report lodApplied=macro
      const macroGraphResp = await fetch(`${base}/graph?lod=macro`)
      assert.equal(macroGraphResp.status, 200)
      const macroGraphJson = await macroGraphResp.json() as {
        ok: boolean
        graph: { lodApplied: string; nodes: Array<{ nodeType: string }> }
      }
      assert.equal(macroGraphJson.graph.lodApplied, 'macro')
      assert.equal(macroGraphJson.graph.nodes.some(n => n.nodeType === 'video'), false)

      // Evergreen Wiki generation & Obsidian 02_Evergreen_Wiki sync + dual-level RAG
      const survivingRootId = app.repo.getEntityById(rootEnt.id) ? rootEnt.id : dupEnt.id
      const wikiGenResp = await fetch(`${base}/wikis/${encodeURIComponent(survivingRootId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      })
      assert.equal(wikiGenResp.status, 200)
      const wikiGenJson = await wikiGenResp.json() as { ok: boolean; wiki: { entityId: string; sourceCount: number; markdownBody: string } }
      assert.equal(wikiGenJson.wiki.entityId, survivingRootId)
      assert.ok(wikiGenJson.wiki.sourceCount >= 1)
      assert.ok(wikiGenJson.wiki.markdownBody.includes('主题综述'))
      const wikiVaultDir = path.join(app.config.vaultRoot, '02_Evergreen_Wiki')
      assert.equal(fs.existsSync(wikiVaultDir), true)
      assert.ok(fs.readdirSync(wikiVaultDir).some(f => f.endsWith('.md')))

      const wikisListResp = await fetch(`${base}/wikis`)
      assert.equal(wikisListResp.status, 200)
      const wikisListJson = await wikisListResp.json() as { ok: boolean; wikis: Array<{ entityId: string }> }
      assert.ok(wikisListJson.wikis.some(w => w.entityId === survivingRootId))

      // Dual-level RAG chat should succeed and leverage the Evergreen Wiki summary
      const dualRagResp = await fetch(`${base}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: '总结一下昇腾生态' }),
      })
      assert.equal(dualRagResp.status, 200)
      const dualRagJson = await dualRagResp.json() as { ok: boolean; result: { answer: string } }
      assert.ok(dualRagJson.result.answer.includes('常青'))

      // Skill Distillation & Skill Library end-to-end: distill, evolve, install (with conflict guard), uninstall, zip, WeChat /skill
      const prevSkillsDirEnv = process.env.VKB_DSH_SKILLS_DIR
      const tmpDshSkillsDir = path.join(tmpDir, 'mock-dsh-skills')
      fs.mkdirSync(tmpDshSkillsDir, { recursive: true })
      process.env.VKB_DSH_SKILLS_DIR = tmpDshSkillsDir
      try {
        const distillResp = await fetch(`${base}/skills/distill`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            videoIds: [expandVid.id],
            preferredSlug: 'docker-deploy-sop',
            prompt: '提炼为可执行的一键部署 SOP',
          }),
        })
        assert.equal(distillResp.status, 200)
        const distillJson = await distillResp.json() as {
          ok: boolean
          skill: { id: string; slug: string; version: number; status: string; skillMd: string; referencesMd: string }
        }
        const skillId = distillJson.skill.id
        assert.equal(distillJson.skill.slug, 'docker-deploy-sop')
        assert.equal(distillJson.skill.version, 1)
        assert.equal(distillJson.skill.status, 'draft')
        assert.match(distillJson.skill.skillMd, /^---\nname: docker-deploy-sop\n/)
        assert.ok(fs.existsSync(path.join(app.config.vaultRoot, '03_Skills', 'docker-deploy-sop', 'SKILL.md')))
        assert.ok(fs.existsSync(path.join(app.config.vaultRoot, '03_Skills', 'docker-deploy-sop', 'references', 'sources.md')))

        // Incremental evolution bumps version to 2
        const evolveResp = await fetch(`${base}/skills/${encodeURIComponent(skillId)}/evolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: '补充 GPU 显存检查步骤' }),
        })
        assert.equal(evolveResp.status, 200)
        const evolveJson = await evolveResp.json() as { ok: boolean; skill: { version: number } }
        assert.equal(evolveJson.skill.version, 2)

        // Overwrite protection: pre-create an unmanaged skill folder with same slug -> install must reject with 400
        const unmanagedDir = path.join(tmpDshSkillsDir, 'docker-deploy-sop')
        fs.mkdirSync(unmanagedDir, { recursive: true })
        fs.writeFileSync(path.join(unmanagedDir, 'SKILL.md'), 'USER_CUSTOM_SKILL')
        const conflictResp = await fetch(`${base}/skills/${encodeURIComponent(skillId)}/install`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
        assert.equal(conflictResp.status, 400)
        assert.equal(fs.readFileSync(path.join(unmanagedDir, 'SKILL.md'), 'utf8'), 'USER_CUSTOM_SKILL')

        // Install with renamed slug succeeds and creates .vkb-managed marker
        const installResp = await fetch(`${base}/skills/${encodeURIComponent(skillId)}/install`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ slug: 'docker-deploy-sop-kb' }),
        })
        assert.equal(installResp.status, 200)
        const installJson = await installResp.json() as { ok: boolean; skill: { status: string; installedPath: string } }
        assert.equal(installJson.skill.status, 'installed')
        assert.equal(fs.existsSync(path.join(installJson.skill.installedPath, 'SKILL.md')), true)
        assert.equal(fs.existsSync(path.join(installJson.skill.installedPath, '.vkb-managed')), true)

        // ZIP export returns valid PK archive
        const zipResp = await fetch(`${base}/skills/${encodeURIComponent(skillId)}/export-zip`)
        assert.equal(zipResp.status, 200)
        const zipBuf = Buffer.from(await zipResp.arrayBuffer())
        assert.equal(zipBuf.subarray(0, 2).toString('ascii'), 'PK')

        // Uninstall safely removes managed directory
        const uninstallResp = await fetch(`${base}/skills/${encodeURIComponent(skillId)}/uninstall`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
        assert.equal(uninstallResp.status, 200)
        assert.equal(fs.existsSync(installJson.skill.installedPath), false)

        // WeChat /skill command matching & immediate reply mentions Skill distillation
        const wxSkillMsg = {
          channel: 'wechat',
          messageId: 'wx-skill-1',
          fromUserId: 'wx-user-skill',
          contextToken: 'ctx-skill-1',
          text: '/skill https://www.douyin.com/video/7400009999',
          urls: ['https://www.douyin.com/video/7400009999'],
          receivedAt: new Date().toISOString(),
          reply: async () => {},
        }
        assert.equal(botHandler.match(wxSkillMsg), true)
        const wxSkillRes = await botHandler.handle(wxSkillMsg)
        assert.equal(wxSkillRes.handled, true)
        assert.match(wxSkillRes.immediateReply ?? '', /同时蒸馏 Skill/)
      } finally {
        if (prevSkillsDirEnv === undefined) delete process.env.VKB_DSH_SKILLS_DIR
        else process.env.VKB_DSH_SKILLS_DIR = prevSkillsDirEnv
      }

      // Test backup ZIP export
      const backupResp = await fetch(`${base}/backup/export`)
      assert.equal(backupResp.status, 200)
      assert.equal(backupResp.headers.get('content-type'), 'application/zip')
      const backupBuf = Buffer.from(await backupResp.arrayBuffer())
      assert.ok(backupBuf.length > 100)
      assert.equal(backupBuf.subarray(0, 2).toString('ascii'), 'PK')

      // Test clear storage: vault-only keeps DB, all-data clears videos while preserving kv_settings
      const clearVaultResp = await fetch(`${base}/storage/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'vault-only' }),
      })
      assert.equal(clearVaultResp.status, 200)
      const afterVaultOverview = await (await fetch(`${base}/overview`)).json() as { stats: { videos: number } }
      assert.ok(afterVaultOverview.stats.videos >= 1)

      const clearAllResp = await fetch(`${base}/storage/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'all-data' }),
      })
      assert.equal(clearAllResp.status, 200)
      const afterAllOverview = await (await fetch(`${base}/overview`)).json() as { stats: { videos: number } }
      assert.equal(afterAllOverview.stats.videos, 0)
      const modelsAfterClear = await (await fetch(`${base}/models`)).json() as { settings: { summaryModel: { model: string } } }
      assert.equal(modelsAfterClear.settings.summaryModel.model, 'gpt-4o')

      // Cookie & Jina API key masking check
      const webCredResp = await fetch(`${base}/settings/models`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          xiaohongshuCookie: 'a1=test; web_session=secret',
          zhihuCookie: 'z_c0=secret_zhihu',
          jinaApiKey: 'jina_secret_key',
        }),
      })
      assert.equal(webCredResp.status, 200)
      const webCredJson = await webCredResp.json() as {
        ok: boolean
        settings: {
          hasXiaohongshuCookie?: boolean
          hasZhihuCookie?: boolean
          hasJinaApiKey?: boolean
          xiaohongshuCookie?: string
          zhihuCookie?: string
          jinaApiKey?: string
        }
      }
      assert.equal(webCredJson.settings.hasXiaohongshuCookie, true)
      assert.equal(webCredJson.settings.hasZhihuCookie, true)
      assert.equal(webCredJson.settings.hasJinaApiKey, true)
      assert.equal(webCredJson.settings.xiaohongshuCookie, undefined)
      assert.equal(webCredJson.settings.zhihuCookie, undefined)
      assert.equal(webCredJson.settings.jinaApiKey, undefined)

      // Auto-curation quarantine + rescue + companion suggest + daily digest + automation settings
      const autoGetResp = await fetch(`${base}/settings/automation`)
      assert.equal(autoGetResp.status, 200)
      const autoPatchResp = await fetch(`${base}/settings/automation`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ digestSchedule: 'both', digestTime: '21:30' }),
      })
      assert.equal(autoPatchResp.status, 200)
      const autoPatchJson = await autoPatchResp.json() as { ok: boolean; settings: { digestSchedule: string; digestTime: string } }
      assert.equal(autoPatchJson.settings.digestSchedule, 'both')
      assert.equal(autoPatchJson.settings.digestTime, '21:30')

      const compResp = await fetch(`${base}/companion/suggest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'droidrun', limit: 3 }),
      })
      assert.equal(compResp.status, 200)
      const compJson = await compResp.json() as {
        ok: boolean
        notes: unknown[]
        suggestions: Array<{ label: string; insertText: string }>
      }
      assert.equal(compJson.ok, true)
      assert.ok(compJson.suggestions.length >= 1)
      assert.ok(compJson.suggestions[0]!.insertText.length > 0)

      const digestResp = await fetch(`${base}/digest/latest?period=daily`)
      assert.equal(digestResp.status, 200)
      const digestJson = await digestResp.json() as { ok: boolean; report: { period: string; wechatText: string } }
      assert.equal(digestJson.report.period, 'daily')
      assert.ok(digestJson.report.wechatText.includes('每日知识消化日报'))

      // Phase 0: Restore backup ZIP and verify video count returns
      const importResp = await fetch(`${base}/backup/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: backupBuf,
      })
      assert.equal(importResp.status, 200)
      const importJson = await importResp.json() as { ok: boolean; restored: { restoredVideos: number } }
      assert.ok(importJson.restored.restoredVideos >= 1)

      // Quarantine excludes from default verified graph/search, rescue restores it
      const restoredHits = await (await fetch(`${base}/search?libraryStatus=all`)).json() as { hits: Array<{ video: { id: string } }> }
      const targetVid = restoredHits.hits[0]!.video.id
      const archResp = await fetch(`${base}/videos/${encodeURIComponent(targetVid)}/curation`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ libraryStatus: 'archived' }),
      })
      assert.equal(archResp.status, 200)
      const graphAfterArch = await (await fetch(`${base}/graph`)).json() as { graph: { nodes: Array<{ nodeType: string; id: string }> } }
      assert.equal(graphAfterArch.graph.nodes.some(n => n.nodeType === 'video' && n.id === targetVid), false)

      const rescueResp = await fetch(`${base}/videos/${encodeURIComponent(targetVid)}/curation`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ libraryStatus: 'verified' }),
      })
      assert.equal(rescueResp.status, 200)
      const graphAfterRescue = await (await fetch(`${base}/graph`)).json() as { graph: { nodes: Array<{ nodeType: string; id: string }> } }
      assert.equal(graphAfterRescue.graph.nodes.some(n => n.nodeType === 'video' && n.id === targetVid), true)
    } finally {
      if (server) await new Promise<void>(resolve => server!.close(() => resolve()))
      dispose()
      assert.equal(registeredTools.size, 0)
      assert.equal(registeredRoutes.length, 0)
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('never touches non-injected properties directly on a strict Cordis proxy (prevents plugin rollback)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkb-strict-ctx-'))
    const registeredRoutes: unknown[] = []
    const injected = new Set(['webServer', 'tools'])
    const rawServices: Record<string, unknown> = {
      tools: { register: () => () => {} },
      webServer: { register: (r: unknown) => { registeredRoutes.push(r); return () => {} } },
    }
    const baseCtx: Record<string, unknown> = {
      get: (key: string, strict?: boolean) => {
        if (strict !== false && !injected.has(key)) throw new Error(`cannot get property ${key} without inject`)
        return rawServices[key]
      },
      on: () => () => {},
      effect: () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    }
    const strictProxy = new Proxy(baseCtx, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && !(prop in target)) {
          if (!injected.has(prop)) {
            throw new Error(`cannot get property ${prop} without inject`)
          }
          return rawServices[prop]
        }
        return Reflect.get(target, prop, receiver)
      },
    })

    const { dispose } = apply(strictProxy as never, { dataRoot: tmpDir })
    try {
      assert.equal(registeredRoutes.length, 1)
    } finally {
      dispose()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('parses Xiaohongshu, Zhihu, general web URLs with L2 Jina fallback, and WeChat URL routing', async () => {
    // 1. Xiaohongshu __INITIAL_STATE__ parser
    const xhsHtml = `<html><head><title>测试小红书</title></head><body><script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{"n1":{"note":{"title":"昇腾NPU避坑指南","desc":"第一步检查驱动版本\\n第二步核对CANN镜像","user":{"nickname":"算力小哥"},"tagList":[{"name":"昇腾"},{"name":"AI部署"}],"imageList":[{"urlDefault":"https://example.com/a.jpg"}]}}}}}</script></body></html>`
    const xhs = parseXiaohongshuHtml(xhsHtml, 'https://www.xiaohongshu.com/explore/abc123')
    assert.ok(xhs)
    assert.equal(xhs!.title, '昇腾NPU避坑指南')
    assert.equal(xhs!.author, '算力小哥')
    assert.deepEqual(xhs!.tags, ['昇腾', 'AI部署'])
    assert.equal(xhs!.images.length, 1)

    // 2. Zhihu js-initialData parser
    const zhHtml = `<html><body><script id="js-initialData" type="text/json">${JSON.stringify({
      initialState: {
        entities: {
          articles: {
            p1: {
              title: 'LightRAG 双层检索架构深度解析',
              author: { name: '知乎架构师' },
              content: '<h2>核心思想</h2><p>通过常青主题汇总与底层切片结合解决知识库膨胀问题。</p>',
            },
          },
        },
      },
    })}</script></body></html>`
    const zh = parseZhihuHtml(zhHtml, 'https://zhuanlan.zhihu.com/p/123456')
    assert.ok(zh)
    assert.equal(zh!.title, 'LightRAG 双层检索架构深度解析')
    assert.equal(zh!.author, '知乎架构师')
    assert.ok(zh!.markdown.includes('核心思想'))

    // 3. Local mock HTTP server: L1 Readability + L2 Jina Reader fallback
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkb-web-collector-'))
    let mockSrv: http.Server | null = null
    try {
      mockSrv = http.createServer((req, res) => {
        const u = req.url || '/'
        if (u === '/article') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(`<html><head><title>Web 知识解析测试</title></head><body><article><h1>零依赖网页转 Markdown</h1><p>这是一篇用于自动化测试的完整技术文章，包含足够长度的正文内容，验证 L1 直连 Readability 清洗无需外部依赖即可稳定提取结构化知识要点与章节。</p></article></body></html>`)
          return
        }
        if (u === '/blocked') {
          res.writeHead(403, { 'Content-Type': 'text/plain' })
          res.end('Forbidden')
          return
        }
        if (u.startsWith('/jina/')) {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end(`Title: Jina 兜底成功标题\nURL Source: http://127.0.0.1/blocked\n\nMarkdown Content:\n# 兜底正文\n当站点触发 403 登录墙时，自动通过 Jina Reader 提取到完整 Markdown 内容并入库构建知识图谱。`)
          return
        }
        res.writeHead(404)
        res.end('Not Found')
      })
      await new Promise<void>(resolve => mockSrv!.listen(0, '127.0.0.1', () => resolve()))
      const port = (mockSrv.address() as { port: number }).port
      const cfg = resolveConfig({ dataRoot: tmpDir })
      const collector = new WebArticleCollector(cfg, () => ({
        jinaBaseUrl: `http://127.0.0.1:${port}/jina`,
        enableChromeFallback: false,
      }))

      const l1Items = await collector.collect({ platform: 'web', url: `http://127.0.0.1:${port}/article` })
      assert.equal(l1Items.length, 1)
      assert.equal(l1Items[0]!.platform, 'web')
      assert.equal(l1Items[0]!.title, 'Web 知识解析测试')
      assert.ok(l1Items[0]!.prebuiltTranscript?.includes('零依赖网页转 Markdown'))

      const l2Items = await collector.collect({ platform: 'web', url: `http://127.0.0.1:${port}/blocked` })
      assert.equal(l2Items.length, 1)
      assert.equal(l2Items[0]!.title, 'Jina 兜底成功标题')
      assert.ok(l2Items[0]!.prebuiltTranscript?.includes('Jina Reader'))

      // 4. WeChat bot routing: auto-match XHS/Zhihu/WeChat, ignore plain web URL unless /kb or /skill
      const stubApp = {
        config: cfg,
        startCollectJob: () => ({ id: 'j1', analysisMode: 'audio-visual' }),
        getQueueSummary: () => ({ running: 0, queued: 1, failed: 0, totalVideos: 0 }),
      } as never
      const handler = createVideoKbBotHandler(stubApp)
      const mkMsg = (text: string, urls: string[] = []) => ({
        channel: 'wechat',
        messageId: 'm1',
        contextToken: 'tok1',
        receivedAt: new Date().toISOString(),
        fromUserId: 'u1',
        text,
        urls,
        reply: async () => {},
      })
      assert.equal(handler.match(mkMsg('看看这篇小红书 https://xhslink.com/abc')), true)
      assert.equal(handler.match(mkMsg('https://zhuanlan.zhihu.com/p/999')), true)
      assert.equal(handler.match(mkMsg('https://mp.weixin.qq.com/s/xyz')), true)
      assert.equal(handler.match(mkMsg('随便聊聊 https://example.com/blog')), false)
      assert.equal(handler.match(mkMsg('/kb https://example.com/blog')), true)
      assert.equal(handler.match(mkMsg('/skill https://example.com/blog')), true)
    } finally {
      if (mockSrv) await new Promise<void>(resolve => mockSrv!.close(() => resolve()))
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('supports mindmap-parser (.xmind/.mm/.md), graph multi-turn chat save, Topic Library, and Learning Library E2E', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkb-ws-'))
    let app: VideoKbApplication | null = null
    let srv: http.Server | null = null
    try {
      // 1. Test zero-dependency mindmap-parser (.mm, .md, and stored ZIP .xmind)
      const mmXml = `<map version="1.0.1"><node TEXT="昇腾架构"><node TEXT="硬件层"><node TEXT="达芬奇架构"/></node><node TEXT="软件层"><node TEXT="CANN"/></node></node></map>`
      const mmParsed = parseImportedNoteOrMindMap({ filename: 'ascend.mm', contentText: mmXml })
      assert.equal(mmParsed.format, 'mm')
      assert.equal(mmParsed.title, '昇腾架构')
      assert.equal(mmParsed.mindmap.children.length, 2)

      const mdParsed = parseImportedNoteOrMindMap({
        filename: 'plan.md',
        contentText: '# RAG 落地指南\n## 检索层\n- BM25 + 向量混合\n## 生成层\n- 引用溯源',
      })
      assert.equal(mdParsed.format, 'markdown')
      assert.equal(mdParsed.title, 'RAG 落地指南')
      assert.equal(mdParsed.mindmap.children.length, 2)

      // Build minimal valid stored ZIP containing content.json for .xmind
      const contentJsonBuf = Buffer.from(JSON.stringify([{
        id: 'sheet1',
        title: 'Sheet 1',
        rootTopic: {
          title: 'AI Agent 商业化',
          children: { attached: [{ title: '垂直场景' }, { title: '定价模式' }] },
        },
      }]), 'utf8')
      const fnameBuf = Buffer.from('content.json', 'utf8')
      const localHdr = Buffer.alloc(30 + fnameBuf.length)
      localHdr.writeUInt32LE(0x04034b50, 0)
      localHdr.writeUInt16LE(20, 4)
      localHdr.writeUInt16LE(0, 8)
      localHdr.writeUInt32LE(contentJsonBuf.length, 18)
      localHdr.writeUInt32LE(contentJsonBuf.length, 22)
      localHdr.writeUInt16LE(fnameBuf.length, 26)
      fnameBuf.copy(localHdr, 30)
      const cdOffset = localHdr.length + contentJsonBuf.length
      const cdHdr = Buffer.alloc(46 + fnameBuf.length)
      cdHdr.writeUInt32LE(0x02014b50, 0)
      cdHdr.writeUInt16LE(20, 4)
      cdHdr.writeUInt16LE(20, 6)
      cdHdr.writeUInt16LE(0, 10)
      cdHdr.writeUInt32LE(contentJsonBuf.length, 20)
      cdHdr.writeUInt32LE(contentJsonBuf.length, 24)
      cdHdr.writeUInt16LE(fnameBuf.length, 28)
      cdHdr.writeUInt32LE(0, 42)
      fnameBuf.copy(cdHdr, 46)
      const eocd = Buffer.alloc(22)
      eocd.writeUInt32LE(0x06054b50, 0)
      eocd.writeUInt16LE(1, 8)
      eocd.writeUInt16LE(1, 10)
      eocd.writeUInt32LE(cdHdr.length, 12)
      eocd.writeUInt32LE(cdOffset, 16)
      const xmindZip = Buffer.concat([localHdr, contentJsonBuf, cdHdr, eocd])
      const xmindParsed = parseImportedNoteOrMindMap({ filename: 'agent.xmind', contentBase64: xmindZip.toString('base64') })
      assert.equal(xmindParsed.format, 'xmind')
      assert.equal(xmindParsed.title, 'AI Agent 商业化')
      assert.equal(xmindParsed.mindmap.children.length, 2)

      // 2. Spin up real HTTP server over VideoKbApplication
      app = new VideoKbApplication({
        dataRoot: tmpDir,
        vaultRoot: path.join(tmpDir, 'vault'),
        mediaRoot: path.join(tmpDir, 'media'),
        dbPath: path.join(tmpDir, 'test.sqlite'),
      }, {
        asr: new MockAsrProvider(),
        llm: new HeuristicLlmProvider(),
      })

      const acc = app.repo.upsertAccount({ platform: 'web', externalId: 'tester', name: '测试作者' })
      const seedVideo = app.repo.upsertVideo({
        platform: 'web',
        externalVideoId: 'seed-1',
        accountId: acc.id,
        categoryId: 'other',
        title: '国产大模型昇腾 vLLM 部署实战',
        description: '完整介绍 CANN 与 vLLM-Ascend 生产部署步骤',
        sourceUrl: 'https://example.com/ascend',
        publishedAt: new Date().toISOString(),
        durationSec: 0,
        captureMode: 'direct-url',
        analysisMode: 'auto',
        transcript: '昇腾 NPU 部署需要对齐 CANN 版本与驱动，使用 vLLM-Ascend 提升吞吐。',
        summary: '总结昇腾 NPU 上部署 vLLM 的版本对齐、算子优化与排障步骤。',
        keyPoints: ['CANN 与驱动版本必须严格对齐', '使用 vLLM-Ascend 加速推理吞吐'],
        actionableSteps: ['校验 CANN 与固件版本矩阵', '启动 vLLM-Ascend 服务并压测首字延迟'],
        pitfalls: ['忽略算子缓存导致冷启动超时'],
        status: 'analyzed',
        libraryStatus: 'verified',
        qualityScore: 4.5,
        valueTier: 'L3',
      })
      const ent = app.repo.upsertEntity({ kind: 'topic', name: 'CANN', description: '昇腾异构计算架构' })
      app.repo.upsertEdge({ sourceType: 'video', sourceId: seedVideo.id, relation: 'COVERS', targetType: 'entity', targetId: ent.id })

      const handler = createHttpHandler(app)
      srv = http.createServer((req, res) => { void handler(req, res) })
      await new Promise<void>(resolve => srv!.listen(0, '127.0.0.1', () => resolve()))
      const addr = srv.address() as { port: number }
      const base = `http://127.0.0.1:${addr.port}${API_PREFIX}`
      const reqJson = async (p: string, opts?: RequestInit) => {
        const r = await fetch(base + p, {
          ...opts,
          headers: { 'Content-Type': 'application/json', ...(opts?.headers || {}) },
        })
        return { status: r.status, data: await r.json() as Record<string, any> }
      }

      // 3. Graph node multi-turn chat + save as verified article linked to node & topic
      const topicRes = await reqJson('/topics', {
        method: 'POST',
        body: JSON.stringify({ name: '国产算力推理方案', kind: 'product', goal: '沉淀昇腾部署 PRD 与架构设计' }),
      })
      assert.equal(topicRes.status, 200)
      const topicId = topicRes.data.topic.id as string
      assert.equal(topicRes.data.topic.kind, 'product')

      const chatRes = await reqJson('/graph/node-chat', {
        method: 'POST',
        body: JSON.stringify({
          nodeType: 'entity',
          nodeId: ent.id,
          label: 'CANN',
          question: 'CANN 版本对齐有哪些核心注意事项？',
          includeWeb: false,
        }),
      })
      assert.equal(chatRes.status, 200)
      assert.ok(typeof chatRes.data.answer === 'string' && chatRes.data.answer.length > 10)

      const saveArtRes = await reqJson('/graph/node-chat/save-article', {
        method: 'POST',
        body: JSON.stringify({
          nodeType: 'entity',
          nodeId: ent.id,
          label: 'CANN',
          messages: [
            { role: 'user', content: 'CANN 版本对齐有哪些注意事项？' },
            { role: 'assistant', content: chatRes.data.answer },
          ],
          targetTopicId: topicId,
        }),
      })
      assert.equal(saveArtRes.status, 200)
      assert.equal(saveArtRes.data.video.platform, 'note')
      assert.equal(saveArtRes.data.video.libraryStatus, 'verified')

      // 4. Topic Library: batch pick, import .mm, workspace, breadth/depth, doc generate/edit/export
      const batchRes = await reqJson(`/topics/${encodeURIComponent(topicId)}/videos/batch`, {
        method: 'POST',
        body: JSON.stringify({ addVideoIds: [seedVideo.id], removeVideoIds: [] }),
      })
      assert.equal(batchRes.status, 200)
      assert.ok(batchRes.data.videos.length >= 2)

      const importRes = await reqJson(`/topics/${encodeURIComponent(topicId)}/import-note`, {
        method: 'POST',
        body: JSON.stringify({ filename: 'ascend.mm', contentText: mmXml, saveAsTopicMindMap: true }),
      })
      assert.equal(importRes.status, 200)
      assert.equal(importRes.data.format, 'mm')

      const breadthRes = await reqJson(`/topics/${encodeURIComponent(topicId)}/expand-breadth`, {
        method: 'POST',
        body: JSON.stringify({ includeWeb: false }),
      })
      assert.equal(breadthRes.status, 200)
      assert.ok(breadthRes.data.radar.gaps.length >= 1)

      const depthRes = await reqJson(`/topics/${encodeURIComponent(topicId)}/expand-depth`, {
        method: 'POST',
        body: JSON.stringify({ focusTopic: 'vLLM-Ascend 多卡并行调优', includeWeb: false }),
      })
      assert.equal(depthRes.status, 200)
      assert.equal(depthRes.data.video.platform, 'note')

      const docGenRes = await reqJson(`/topics/${encodeURIComponent(topicId)}/documents/generate`, {
        method: 'POST',
        body: JSON.stringify({ docKind: 'prd' }),
      })
      assert.equal(docGenRes.status, 200)
      const docId = docGenRes.data.document.id as string
      assert.equal(docGenRes.data.document.docKind, 'prd')

      const docPatchRes = await reqJson(`/topics/${encodeURIComponent(topicId)}/documents/${encodeURIComponent(docId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: '国产算力推理平台 PRD v1.0', markdownContent: '# 国产算力推理平台 PRD\n\n## 目标\n- 支持昇腾 CANN 高吞吐推理' }),
      })
      assert.equal(docPatchRes.status, 200)

      const docExpRes = await reqJson(`/topics/${encodeURIComponent(topicId)}/documents/${encodeURIComponent(docId)}/export`, {
        method: 'POST',
        body: JSON.stringify({ format: 'markdown' }),
      })
      assert.equal(docExpRes.status, 200)
      assert.ok(fs.existsSync(docExpRes.data.fullPath))

      // 5. Clone Topic -> Learning Course (zero-copy sharing & UNIQUE name guard)
      const cloneRes = await reqJson(`/topics/${encodeURIComponent(topicId)}/clone-to-kind`, {
        method: 'POST',
        body: JSON.stringify({ targetKind: 'learning' }),
      })
      assert.equal(cloneRes.status, 200)
      const courseId = cloneRes.data.topic.id as string
      assert.equal(cloneRes.data.topic.kind, 'learning')
      assert.ok(cloneRes.data.topic.videoCount >= 3)

      // 6. Learning Library: AI plan, check-in, daily digest reminder, mixed exam, AI grading, wrong-answer book
      const planRes = await reqJson(`/learning/${encodeURIComponent(courseId)}/plan/generate`, {
        method: 'POST',
        body: JSON.stringify({ targetDays: 7, dailyMinutes: 30, goal: '7天掌握昇腾部署' }),
      })
      assert.equal(planRes.status, 200)
      assert.ok(planRes.data.plan.steps.length >= 2)
      const firstStepId = planRes.data.plan.steps[0].id as string

      const toggleRes = await reqJson(`/learning/${encodeURIComponent(courseId)}/plan/steps/${encodeURIComponent(firstStepId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ completed: true }),
      })
      assert.equal(toggleRes.status, 200)
      assert.ok(toggleRes.data.stats.completedSteps === 1)

      const digestRes = await reqJson('/digest/latest?period=daily')
      assert.equal(digestRes.status, 200)
      assert.ok(Array.isArray(digestRes.data.report.learningTasks) && digestRes.data.report.learningTasks.length >= 1)

      const examGenRes = await reqJson(`/learning/${encodeURIComponent(courseId)}/exams/generate`, {
        method: 'POST',
        body: JSON.stringify({ count: 5, difficulty: 'intermediate' }),
      })
      assert.equal(examGenRes.status, 200)
      const exam = examGenRes.data.exam
      assert.ok(exam.questions.length >= 3)

      // Deliberately answer first question wrong & leave short answer brief to trigger wrong-answer capture
      const answers: Record<string, string> = {}
      for (let i = 0; i < exam.questions.length; i++) {
        const q = exam.questions[i]
        if (i === 0) answers[q.id] = q.type === 'true_false' ? '错误' : 'D'
        else if (q.type === 'single_choice') answers[q.id] = 'A'
        else if (q.type === 'true_false') answers[q.id] = '正确'
        else answers[q.id] = '校验 CANN 版本矩阵并启动 vLLM-Ascend 服务，规避冷启动算子缓存超时。'
      }

      const submitRes = await reqJson(`/learning/exams/${encodeURIComponent(exam.id)}/submit`, {
        method: 'POST',
        body: JSON.stringify({ answers }),
      })
      assert.equal(submitRes.status, 200)
      assert.equal(submitRes.data.exam.status, 'graded')
      assert.ok(submitRes.data.wrongQuestions.length >= 1)

      const firstWrong = submitRes.data.wrongQuestions[0]
      const masterRes = await reqJson(
        `/learning/exams/${encodeURIComponent(firstWrong.examId)}/wrong/${encodeURIComponent(firstWrong.questionId)}/master`,
        { method: 'POST', body: JSON.stringify({ mastered: true }) },
      )
      assert.equal(masterRes.status, 200)
      assert.equal(masterRes.data.wrongQuestions.find((w: any) => w.questionId === firstWrong.questionId)?.mastered, true)

      // 7. Companion unified recall includes topicDocs & learningHints
      const compRes = await reqJson('/companion/suggest', {
        method: 'POST',
        body: JSON.stringify({ query: '国产算力 昇腾 CANN PRD' }),
      })
      assert.equal(compRes.status, 200)
      assert.ok(Array.isArray(compRes.data.topicDocs) && compRes.data.topicDocs.length >= 1)
      assert.ok(Array.isArray(compRes.data.learningHints))

      // 8. Modular panel.html static CSS & JS assets are served with correct MIME types
      const cssRes = await fetch(base + '/assets/styles/panel.css')
      assert.equal(cssRes.status, 200)
      assert.ok((cssRes.headers.get('content-type') || '').includes('text/css'))
      for (const jsFile of ['01-core.js', '02-detail.js', '03-graph.js', '04-governance.js', '05-collect-setup.js', '06-skills.js', '07-workspaces.js', '08-boot.js']) {
        const jsRes = await fetch(base + '/assets/js/' + jsFile)
        assert.equal(jsRes.status, 200, `Expected 200 for ${jsFile}`)
        assert.ok((jsRes.headers.get('content-type') || '').includes('application/javascript'))
      }
      const badAsset = await fetch(base + '/assets/js/..%2Fpanel.html')
      assert.equal(badAsset.status, 404)
    } finally {
      if (srv) await new Promise<void>(resolve => srv!.close(() => resolve()))
      app?.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
