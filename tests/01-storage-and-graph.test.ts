import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LocalHashEmbeddingProvider } from '../src/analyzer/embedding-provider.ts'
import { VideoKbDatabase } from '../src/storage/database.ts'
import { VideoKbRepository } from '../src/storage/repository.ts'

describe('01. Storage, Hybrid Search (FTS5 + Vector), and Knowledge Graph', () => {
  it('supports deduplication, multi-angle/part-order graph edges, and hybrid RRF search', async () => {
    const db = new VideoKbDatabase(':memory:')
    const repo = new VideoKbRepository(db)
    const embedder = new LocalHashEmbeddingProvider(128)

    try {
      const acc1 = repo.upsertAccount({
        platform: 'douyin',
        externalId: 'dy_li_001',
        name: '隶先生数智视界',
        profileUrl: 'https://www.douyin.com/user/dy_li_001',
      })
      const acc2 = repo.upsertAccount({
        platform: 'bilibili',
        externalId: 'bili_up_002',
        name: '极客架构师',
        profileUrl: 'https://space.bilibili.com/002',
      })

      const v1 = repo.upsertVideo({
        platform: 'douyin',
        externalVideoId: '7400001',
        accountId: acc1.id,
        categoryId: 'mobile-automation',
        title: '用安卓手机自动化刷抖音：DroidRun 入门安装第一集',
        description: '开源项目 https://github.com/droidrun/mobilerun',
        sourceUrl: 'https://www.douyin.com/video/7400001',
        publishedAt: '2026-12-08',
        captureMode: 'hybrid',
        transcript: '今天给大家演示如何在安卓手机上部署 DroidRun，通过 ADB 实现 AI 自动操作手机。',
        summary: '讲解 DroidRun 在安卓设备上的 ADB 环境配置与基础安装步骤。',
        keyPoints: ['开启 USB 调试', '安装 Mobilerun Portal'],
        status: 'analyzed',
      })

      assert.equal(v1.analysisMode, 'audio-visual')

      const vVisual = repo.upsertVideo({
        platform: 'local',
        externalVideoId: 'visual-001',
        accountId: acc1.id,
        categoryId: 'dev-tools',
        title: '纯画面终端演示无语音',
        sourceUrl: '',
        captureMode: 'local-upload',
        analysisMode: 'visual-only',
        transcript: '[00:05] 终端执行 docker compose up -d',
        summary: '通过截图识别终端部署步骤。',
        status: 'analyzed',
      })
      assert.equal(vVisual.analysisMode, 'visual-only')
      assert.equal(repo.getVideoById(vVisual.id)?.analysisMode, 'visual-only')
      repo.deleteVideo(vVisual.id)

      // Idempotent dedup update on same (platform, externalVideoId)
      const v1Dup = repo.upsertVideo({
        platform: 'douyin',
        externalVideoId: '7400001',
        accountId: acc1.id,
        categoryId: 'mobile-automation',
        title: '用安卓手机自动化刷抖音：DroidRun 入门安装第一集',
        sourceUrl: 'https://www.douyin.com/video/7400001',
        captureMode: 'hybrid',
        status: 'analyzed',
      })
      assert.equal(v1Dup.id, v1.id)
      assert.equal(repo.listVideos().length, 1)

      const v2 = repo.upsertVideo({
        platform: 'bilibili',
        externalVideoId: 'BV1xx411c7mD',
        accountId: acc2.id,
        categoryId: 'mobile-automation',
        title: 'DroidRun 源码拆解与 scrcpy 录屏性能对比评测',
        description: '深度对比 droidrun/mobilerun 与 Genymobile/scrcpy',
        sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
        publishedAt: '2026-12-09',
        captureMode: 'direct-url',
        transcript: '这期视频从架构和源码角度拆解 DroidRun 的无障碍树采集逻辑，并对比 scrcpy 延迟。',
        summary: '从源码与架构维度拆解 DroidRun，并与 scrcpy 方案做横向对比。',
        keyPoints: ['无障碍树解析机制', 'scrcpy 内录音频延迟对比'],
        status: 'analyzed',
      })

      repo.replaceVideoTags(v1.id, ['Android自动化', '开源项目', 'ADB'])
      repo.replaceVideoTags(v2.id, ['Android自动化', '源码解析', 'scrcpy'])

      const entDroid = repo.upsertEntity({
        kind: 'github_repo',
        name: 'droidrun/mobilerun',
        repoFullName: 'droidrun/mobilerun',
        stars: 4200,
        language: 'Python',
        description: 'LLM-agnostic mobile agent framework',
      })
      const entScrcpy = repo.upsertEntity({
        kind: 'github_repo',
        name: 'genymobile/scrcpy',
        repoFullName: 'genymobile/scrcpy',
        stars: 118000,
        language: 'C',
        description: 'Display and control your Android device',
      })

      // Multi-account, multi-angle, part-order graph edges to same project
      repo.upsertEdge({
        sourceType: 'video',
        sourceId: v1.id,
        relation: 'COVERS',
        targetType: 'entity',
        targetId: entDroid.id,
        aspect: '安装部署',
        partOrder: 1,
        note: '手把手教 ADB 连接与 Portal 安装',
      })
      repo.upsertEdge({
        sourceType: 'video',
        sourceId: v2.id,
        relation: 'COVERS',
        targetType: 'entity',
        targetId: entDroid.id,
        aspect: '源码解析与评测',
        partOrder: 2,
        note: '拆解核心源码并做性能对比',
      })
      repo.upsertEdge({
        sourceType: 'entity',
        sourceId: entDroid.id,
        relation: 'COMPARES',
        targetType: 'entity',
        targetId: entScrcpy.id,
        note: '自动化交互层与底层投屏录屏方案对比',
      })

      // Verify entity multi-angle coverage query
      const covered = repo.getVideosForEntity(entDroid.id)
      assert.equal(covered.length, 2)
      assert.equal(covered[0]!.partOrder, 1)
      assert.equal(covered[0]!.aspect, '安装部署')
      assert.equal(covered[1]!.partOrder, 2)
      assert.equal(covered[1]!.aspect, '源码解析与评测')

      // Verify graph view centered on entity
      const graph = repo.getGraphView({ centerType: 'entity', centerId: entDroid.id, depth: 2 })
      assert.ok(graph.nodes.some(n => n.nodeType === 'entity' && n.id === entDroid.id))
      assert.ok(graph.nodes.some(n => n.nodeType === 'entity' && n.id === entScrcpy.id))
      assert.ok(graph.nodes.some(n => n.nodeType === 'account' && n.id === acc1.id))
      assert.ok(graph.edges.some(e => e.relation === 'COMPARES'))

      // Store embeddings & test hybrid search
      for (const v of [v1, v2]) {
        const vec = await embedder.embed(`${v.title}\n${v.summary}\n${v.transcript}`)
        db.upsertVideoEmbedding(v.id, embedder.name, vec)
      }

      const hybridHits = await repo.hybridSearch({ query: '源码拆解 scrcpy 对比', mode: 'hybrid' }, embedder)
      assert.ok(hybridHits.length >= 1)
      assert.equal(hybridHits[0]!.video.id, v2.id)
      assert.ok(hybridHits[0]!.vectorRank !== null)

      // Filter by account + tag
      const filteredHits = await repo.hybridSearch({ accountId: acc1.id, tag: 'ADB' }, embedder)
      assert.equal(filteredHits.length, 1)
      assert.equal(filteredHits[0]!.video.id, v1.id)

      // Regression: centered graph query must not drop older edges even when total edges > 500
      for (let i = 0; i < 520; i++) {
        repo.upsertEdge({
          sourceType: 'entity',
          sourceId: entScrcpy.id,
          relation: 'RELATED',
          targetType: 'entity',
          targetId: entDroid.id,
          aspect: `bulk-${i}`,
        })
      }
      const deepGraph = repo.getGraphView({ centerType: 'video', centerId: v1.id, depth: 1 })
      assert.ok(deepGraph.edges.some(e => e.sourceId === v1.id && e.targetId === entDroid.id))

      // Delete video cascades cleanly across videos, FTS5, and graph_edges
      assert.equal(repo.deleteVideo(v1.id), true)
      assert.equal(repo.getVideoById(v1.id), null)
      const afterDeleteHits = await repo.hybridSearch({ query: '入门安装第一集', mode: 'fts' })
      assert.equal(afterDeleteHits.length, 0)
    } finally {
      db.close()
    }
  })
})
