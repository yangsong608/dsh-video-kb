import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  extractGithubReposFromText,
  extractResourceUrlsFromText,
  normalizeGithubRepo,
} from '../src/analyzer/github-enricher.ts'
import { VideoKbDatabase } from '../src/storage/database.ts'
import { MarkdownSync } from '../src/storage/markdown-sync.ts'
import { VideoKbRepository } from '../src/storage/repository.ts'
import { RetentionManager } from '../src/storage/retention.ts'

describe('02. GitHub Extraction, Obsidian Markdown Sync, and Retention Policy', () => {
  it('extracts and normalizes GitHub repos and resource links accurately', () => {
    const sample = `
      本期推荐开源项目 https://github.com/DroidRun/MobileRun.git 和 github.com/Genymobile/scrcpy！
      另外顺便提一下仓库：Mirochill/Phone-MCP，文档见 https://docs.example.com/guide
      排除非仓库链接 https://github.com/features/actions 和视频自身 https://www.douyin.com/video/12345
    `
    const repos = extractGithubReposFromText(sample)
    assert.deepEqual(repos.sort(), [
      'droidrun/mobilerun',
      'genymobile/scrcpy',
      'mirochill/phone-mcp',
    ])
    assert.equal(normalizeGithubRepo('https://github.com/features/actions'), null)

    const urls = extractResourceUrlsFromText(sample)
    assert.ok(urls.includes('https://docs.example.com/guide'))
    assert.ok(!urls.some(u => u.includes('douyin.com')))
  })

  it('syncs Obsidian Markdown notes with YAML Frontmatter and [[WikiLink]] bidirectional links', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkb-md-'))
    const db = new VideoKbDatabase(path.join(tmpDir, 'kb.sqlite'))
    const repo = new VideoKbRepository(db)
    const sync = new MarkdownSync(path.join(tmpDir, 'vault'), repo)

    try {
      const acc = repo.upsertAccount({ platform: 'douyin', externalId: 'li01', name: '隶先生数智视界' })
      const vid = repo.upsertVideo({
        platform: 'douyin',
        externalVideoId: '998877',
        accountId: acc.id,
        categoryId: 'ai-agent',
        title: 'DeepSeek Harness 插件开发实战',
        sourceUrl: 'https://www.douyin.com/video/998877',
        publishedAt: '2026-12-09',
        captureMode: 'hybrid',
        summary: '演示如何开发 Cordis 插件并构建本地知识库。',
        keyPoints: ['注册 Agent Tools', '挂载本地 Web 面板'],
        transcript: '欢迎来到隶先生数智视界，今天演示 DSH 插件开发。',
        status: 'analyzed',
      })
      repo.replaceVideoTags(vid.id, ['DSH', '知识图谱'])

      const ent = repo.upsertEntity({
        kind: 'github_repo',
        name: 'deepseek-ai/deepseek-harness',
        repoFullName: 'deepseek-ai/deepseek-harness',
        stars: 9999,
        language: 'TypeScript',
        description: 'Open-source AI Agent Harness',
      })
      repo.upsertEdge({
        sourceType: 'video',
        sourceId: vid.id,
        relation: 'COVERS',
        targetType: 'entity',
        targetId: ent.id,
        aspect: '插件实战',
        partOrder: 1,
        note: '演示从零写一个视频知识库插件',
      })

      const { writtenFiles } = sync.syncForVideo(vid.id)
      assert.equal(writtenFiles.length, 3)

      const videoMd = fs.readFileSync(writtenFiles[0]!, 'utf8')
      const accountMd = fs.readFileSync(writtenFiles[1]!, 'utf8')
      const entityMd = fs.readFileSync(writtenFiles[2]!, 'utf8')

      assert.match(videoMd, /^---\n/)
      assert.match(videoMd, /\[\[accounts\/douyin-隶先生数智视界\|隶先生数智视界\]\]/)
      assert.match(videoMd, /\[\[entities\/github-deepseek-ai-deepseek-harness\|deepseek-ai\/deepseek-harness\]\]/)
      assert.match(accountMd, /\[\[videos\//)
      assert.match(entityMd, /【插件实战】 \[Part 1\]/)

      // Visual-only video markdown heading & frontmatter
      const visualVid = repo.upsertVideo({
        platform: 'local',
        externalVideoId: 'visual-md-01',
        accountId: acc.id,
        categoryId: 'dev-tools',
        title: '纯画面代码演示',
        sourceUrl: '',
        captureMode: 'local-upload',
        analysisMode: 'visual-only',
        summary: '无语音纯画面代码演示。',
        keyPoints: ['步骤一'],
        transcript: '[00:03] 画面展示 npm run build',
        status: 'analyzed',
      })
      const visualSync = sync.syncForVideo(visualVid.id)
      const visualMd = fs.readFileSync(visualSync.writtenFiles[0]!, 'utf8')
      assert.match(visualMd, /analysis_mode: visual-only/)
      assert.match(visualMd, /## 画面解析记录（视觉提取）/)
    } finally {
      db.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('enforces default video cleanup, per-video keep, and per-category keep retention policies', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkb-ret-'))
    const db = new VideoKbDatabase(path.join(tmpDir, 'kb.sqlite'))
    const repo = new VideoKbRepository(db)
    const retention = new RetentionManager(repo, false)

    try {
      const acc = repo.upsertAccount({ platform: 'bilibili', externalId: 'up1', name: '测试UP' })

      const mp4Delete = path.join(tmpDir, 'delete-me.mp4')
      const mp4KeepSingle = path.join(tmpDir, 'keep-single.mp4')
      const mp4KeepCategory = path.join(tmpDir, 'keep-cat.mp4')
      fs.writeFileSync(mp4Delete, 'fake-mp4-1')
      fs.writeFileSync(mp4KeepSingle, 'fake-mp4-2')
      fs.writeFileSync(mp4KeepCategory, 'fake-mp4-3')

      const vDelete = repo.upsertVideo({
        platform: 'bilibili',
        externalVideoId: 'BV1',
        accountId: acc.id,
        categoryId: 'other',
        title: '默认清理视频',
        sourceUrl: 'https://www.bilibili.com/video/BV1',
        captureMode: 'direct-url',
        localVideoPath: mp4Delete,
        keepVideo: false,
        status: 'analyzed',
      })
      const vKeepSingle = repo.upsertVideo({
        platform: 'bilibili',
        externalVideoId: 'BV2',
        accountId: acc.id,
        categoryId: 'other',
        title: '单条永久保留视频',
        sourceUrl: 'https://www.bilibili.com/video/BV2',
        captureMode: 'direct-url',
        localVideoPath: mp4KeepSingle,
        keepVideo: true,
        status: 'analyzed',
      })
      repo.setCategoryKeepVideo('ai-agent', true)
      const vKeepCat = repo.upsertVideo({
        platform: 'bilibili',
        externalVideoId: 'BV3',
        accountId: acc.id,
        categoryId: 'ai-agent',
        title: '按分类永久保留视频',
        sourceUrl: 'https://www.bilibili.com/video/BV3',
        captureMode: 'direct-url',
        localVideoPath: mp4KeepCategory,
        keepVideo: false,
        status: 'analyzed',
      })

      const r1 = retention.applyPolicy(vDelete.id)
      const r2 = retention.applyPolicy(vKeepSingle.id)
      const r3 = retention.applyPolicy(vKeepCat.id)

      assert.equal(r1.action, 'deleted')
      assert.equal(fs.existsSync(mp4Delete), false)
      assert.equal(repo.getVideoById(vDelete.id)?.localVideoPath, null)

      assert.equal(r2.action, 'kept')
      assert.equal(fs.existsSync(mp4KeepSingle), true)

      assert.equal(r3.action, 'kept')
      assert.equal(fs.existsSync(mp4KeepCategory), true)
    } finally {
      db.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
