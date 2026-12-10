import fs from 'node:fs'
import path from 'node:path'
import type { AccountRecord, EntityRecord, VideoRecord } from '../shared/types.ts'
import { slugify, type VideoKbRepository } from './repository.ts'

function safeFilename(input: string): string {
  return input
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 100)
}

function yamlEscape(val: string): string {
  return JSON.stringify(val)
}

export class MarkdownSync {
  readonly vaultRoot: string
  private readonly repo: VideoKbRepository

  constructor(vaultRoot: string, repo: VideoKbRepository) {
    this.vaultRoot = vaultRoot
    this.repo = repo
  }

  ensureDirs(): void {
    fs.mkdirSync(path.join(this.vaultRoot, 'accounts'), { recursive: true })
    fs.mkdirSync(path.join(this.vaultRoot, 'videos'), { recursive: true })
    fs.mkdirSync(path.join(this.vaultRoot, 'entities'), { recursive: true })
    fs.mkdirSync(path.join(this.vaultRoot, '02_Evergreen_Wiki'), { recursive: true })
    fs.mkdirSync(path.join(this.vaultRoot, '03_Skills'), { recursive: true })
  }

  accountNoteSlug(account: AccountRecord): string {
    return safeFilename(`${account.platform}-${account.name}`)
  }

  videoNoteSlug(video: VideoRecord): string {
    const datePrefix = (video.publishedAt || video.createdAt).slice(0, 10)
    return safeFilename(`${datePrefix}-${video.platform}-${video.externalVideoId}`)
  }

  entityNoteSlug(entity: EntityRecord): string {
    const base = entity.repoFullName ? `github-${entity.repoFullName}` : `${entity.kind}-${slugify(entity.name)}`
    return safeFilename(base)
  }

  getVideoMarkdownPath(videoId: string): string | null {
    const video = this.repo.getVideoById(videoId)
    if (!video) return null
    return path.join(this.vaultRoot, 'videos', `${this.videoNoteSlug(video)}.md`)
  }

  getEntityMarkdownPath(entityId: string): string | null {
    const entity = this.repo.getEntityById(entityId)
    if (!entity) return null
    return path.join(this.vaultRoot, 'entities', `${this.entityNoteSlug(entity)}.md`)
  }

  getAccountMarkdownPath(accountId: string): string | null {
    const account = this.repo.getAccountById(accountId)
    if (!account) return null
    return path.join(this.vaultRoot, 'accounts', `${this.accountNoteSlug(account)}.md`)
  }

  getEvergreenWikiPath(entityId: string): string | null {
    const wiki = this.repo.getEvergreenWiki(entityId)
    if (!wiki) return null
    return path.join(this.vaultRoot, '02_Evergreen_Wiki', `${safeFilename(wiki.entityName)}.md`)
  }

  getSkillMarkdownPath(slug: string): string {
    return path.join(this.vaultRoot, '03_Skills', safeFilename(slug), 'SKILL.md')
  }

  /**
   * 安全非侵入地初始化或补全 <vaultRoot>/.obsidian/graph.json 的分组配色。
   * 仅当文件缺失或缺少 colorGroups 时写入默认深空星图配色，绝不覆盖用户手动修改的其他 Obsidian 配置。
   */
  syncObsidianGraphConfig(): { path: string; updated: boolean } {
    const obsidianDir = path.join(this.vaultRoot, '.obsidian')
    const graphJsonPath = path.join(obsidianDir, 'graph.json')
    const defaultColorGroups = [
      { query: 'path:02_Evergreen_Wiki', color: { a: 1, rgb: 16098851 } }, // 金琥珀：常青主题 Wiki
      { query: 'path:03_Skills', color: { a: 1, rgb: 15943833 } },         // 玫红：标准 Agent Skill
      { query: 'path:entities', color: { a: 1, rgb: 3655297 } },          // 翡翠绿：知识点与 GitHub 项目
      { query: 'path:topics', color: { a: 1, rgb: 10975994 } },           // 紫罗兰：专题目录
      { query: 'path:videos', color: { a: 1, rgb: 6329592 } },            // 霓虹蓝：视频与图文笔记
    ]

    fs.mkdirSync(obsidianDir, { recursive: true })
    if (!fs.existsSync(graphJsonPath)) {
      const initial = {
        'collapse-filter': false,
        search: '',
        showTags: true,
        showAttachments: false,
        hideUnresolved: false,
        showOrphans: true,
        'collapse-color-groups': false,
        colorGroups: defaultColorGroups,
        'collapse-display': false,
        showArrow: true,
        textFadeMultiplier: 0,
        nodeSizeMultiplier: 1.15,
        lineSizeMultiplier: 1,
        'collapse-forces': false,
        centerStrength: 0.45,
        repelStrength: 10,
        linkStrength: 1,
        linkDistance: 250,
        scale: 1,
        close: false,
      }
      fs.writeFileSync(graphJsonPath, JSON.stringify(initial, null, 2), 'utf8')
      return { path: graphJsonPath, updated: true }
    }

    try {
      const raw = fs.readFileSync(graphJsonPath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (!Array.isArray(parsed.colorGroups) || parsed.colorGroups.length === 0) {
        parsed.colorGroups = defaultColorGroups
        fs.writeFileSync(graphJsonPath, JSON.stringify(parsed, null, 2), 'utf8')
        return { path: graphJsonPath, updated: true }
      }
    } catch {
      // 用户已有自定义或非标准 JSON，绝不覆盖
    }
    return { path: graphJsonPath, updated: false }
  }

  syncVideoNote(videoId: string): string | null {
    this.ensureDirs()
    const video = this.repo.getVideoById(videoId)
    if (!video) return null
    const account = this.repo.getAccountById(video.accountId)
    const entities = this.repo.getEntitiesForVideo(videoId)
    const slug = this.videoNoteSlug(video)
    const filePath = path.join(this.vaultRoot, 'videos', `${slug}.md`)

    const tagsYaml = (video.tags ?? []).map(t => `  - ${yamlEscape(t)}`).join('\n')
    const lines: string[] = [
      '---',
      `type: video`,
      `id: ${yamlEscape(video.id)}`,
      `platform: ${yamlEscape(video.platform)}`,
      `account: ${yamlEscape(account?.name ?? video.accountId)}`,
      `category: ${yamlEscape(video.categoryName ?? video.categoryId)}`,
      `source_url: ${yamlEscape(video.sourceUrl)}`,
      `published_at: ${yamlEscape(video.publishedAt)}`,
      `capture_mode: ${yamlEscape(video.captureMode)}`,
      `analysis_mode: ${video.analysisMode || 'audio-visual'}`,
      `keep_video: ${video.keepVideo}`,
      `library_status: ${video.libraryStatus ?? 'verified'}`,
      `quality_score: ${video.qualityScore ?? 3.5}`,
      `value_tier: ${video.valueTier ?? 'L2'}`,
      `tags:`,
      tagsYaml || '  - "未分类"',
      '---',
      '',
      `# ${video.title}`,
      '',
      `- **平台**：${video.platform === 'image' ? '图文/截图' : video.platform}`,
      `- **博主**：${account ? `[[accounts/${this.accountNoteSlug(account)}|${account.name}]]` : video.accountId}`,
      `- **分类**：${video.categoryName ?? video.categoryId}`,
      `- **价值评级**：⭐ ${video.qualityScore ?? 3.5} · ${video.valueTier ?? 'L2'}${video.curationNote ? `（${video.curationNote}）` : ''}`,
      `- **原链接**：${video.sourceUrl}`,
      `- **原视频留存**：${video.localVideoPath ? `已保留 (${video.localVideoPath})` : '仅保留笔记与关键帧'}`,
      '',
      '## 核心摘要',
      '',
      video.summary || '（暂无摘要）',
      '',
    ]

    if (video.applicableScenarios && video.applicableScenarios.length > 0) {
      lines.push('## 🎯 适用场景与触发时机', '', ...video.applicableScenarios.map(s => `- ${s}`), '')
    }
    if (video.actionableSteps && video.actionableSteps.length > 0) {
      lines.push('## 🛠️ 可执行步骤（SOP）', '', ...video.actionableSteps.map((s, i) => `${i + 1}. ${s}`), '')
    }
    if (video.pitfalls && video.pitfalls.length > 0) {
      lines.push('## ⚠️ 避坑清单与注意事项', '', ...video.pitfalls.map(p => `- ${p}`), '')
    }
    if (video.extractedArtifacts && video.extractedArtifacts.length > 0) {
      lines.push('## 📋 提取的命令、参数与关键指标', '')
      for (const a of video.extractedArtifacts) {
        lines.push(`- **${a.label}** (${a.kind}): \`${a.content}\``)
      }
      lines.push('')
    }

    if (video.chapters && video.chapters.length > 0) {
      lines.push('## 图文章节讲义', '')
      for (const ch of video.chapters) {
        const mm = String(Math.floor((ch.startSec || 0) / 60)).padStart(2, '0')
        const ss = String(Math.floor((ch.startSec || 0) % 60)).padStart(2, '0')
        lines.push(`### [${mm}:${ss}] ${ch.title}`, '')
        if (ch.summary) lines.push(ch.summary, '')
        for (const b of (ch.bullets ?? [])) lines.push(`- ${b}`)
        if (ch.keyframePath) lines.push('', `![${ch.title}](file://${ch.keyframePath})`)
        lines.push('')
      }
    }

    if (video.userNotes && video.userNotes.trim()) {
      lines.push('## 个人批注与心得', '', video.userNotes.trim(), '')
    }

    if (video.keyPoints.length > 0) {
      lines.push('## 核心要点', '')
      for (const kp of video.keyPoints) lines.push(`- ${kp}`)
      lines.push('')
    }

    if (entities.length > 0) {
      lines.push('## 提及的 GitHub 项目与资源', '')
      for (const item of entities) {
        const eSlug = this.entityNoteSlug(item.entity)
        const partLabel = item.partOrder !== null ? ` · 第 ${item.partOrder} 集` : ''
        const aspectLabel = item.aspect ? `（角度：${item.aspect}${partLabel}）` : ''
        const urlLabel = item.entity.canonicalUrl ? ` - ${item.entity.canonicalUrl}` : ''
        lines.push(`- [[entities/${eSlug}|${item.entity.name}]]${aspectLabel}${urlLabel}`)
        if (item.note) lines.push(`  - 讲解要点：${item.note}`)
      }
      lines.push('')
    }

    if (video.enrichments && video.enrichments.length > 0) {
      lines.push('## 🌐 延伸阅读与推荐项目 / 应用 / 网站', '')
      for (const item of video.enrichments) {
        const badge = item.kind === 'github_repo' ? 'GitHub 开源' : item.kind === 'app' ? '实用应用' : item.kind === 'doc' ? '官方文档' : '推荐网站'
        const starStr = item.stars ? ` (★ ${item.stars})` : ''
        lines.push(`- **[${badge}] [${item.name}](${item.url})**${starStr} — ${item.reason || item.description}`)
      }
      lines.push('')
    }

    if (video.transcript) {
      const transcriptHeading = video.platform === 'image'
        ? '## 图片内容解析记录（视觉提取）'
        : video.analysisMode === 'visual-only'
          ? '## 画面解析记录（视觉提取）'
          : '## 口播与画面记录'
      lines.push(transcriptHeading, '', video.transcript, '')
    }

    fs.writeFileSync(filePath, lines.join('\n'), 'utf8')
    return filePath
  }

  syncAccountNote(accountId: string): string | null {
    this.ensureDirs()
    const account = this.repo.getAccountById(accountId)
    if (!account) return null
    const videos = this.repo.listVideos({ accountId, limit: 1000 })
    const slug = this.accountNoteSlug(account)
    const filePath = path.join(this.vaultRoot, 'accounts', `${slug}.md`)

    const lines: string[] = [
      '---',
      'type: account',
      `id: ${yamlEscape(account.id)}`,
      `platform: ${yamlEscape(account.platform)}`,
      `name: ${yamlEscape(account.name)}`,
      `profile_url: ${yamlEscape(account.profileUrl)}`,
      '---',
      '',
      `# ${account.name} (${account.platform})`,
      '',
      account.bio ? `> ${account.bio}\n` : '',
      `## 已收录视频（${videos.length}）`,
      '',
    ]

    for (const v of videos) {
      lines.push(`- [[videos/${this.videoNoteSlug(v)}|${v.title}]]（${v.categoryName ?? v.categoryId}）`)
    }
    lines.push('')

    fs.writeFileSync(filePath, lines.join('\n'), 'utf8')
    return filePath
  }

  syncEntityNote(entityId: string): string | null {
    this.ensureDirs()
    const entity = this.repo.getEntityById(entityId)
    if (!entity) return null
    const coveredBy = this.repo.getVideosForEntity(entityId)
    const graph = this.repo.getGraphView({ centerType: 'entity', centerId: entityId, depth: 1 })
    const relatedEdges = graph.edges.filter(
      e => e.sourceType === 'entity' && e.targetType === 'entity',
    )

    const slug = this.entityNoteSlug(entity)
    const filePath = path.join(this.vaultRoot, 'entities', `${slug}.md`)

    const lines: string[] = [
      '---',
      'type: entity',
      `id: ${yamlEscape(entity.id)}`,
      `kind: ${yamlEscape(entity.kind)}`,
      `name: ${yamlEscape(entity.name)}`,
      `canonical_url: ${yamlEscape(entity.canonicalUrl)}`,
      entity.repoFullName ? `repo_full_name: ${yamlEscape(entity.repoFullName)}` : '',
      entity.stars !== null ? `stars: ${entity.stars}` : '',
      entity.language ? `language: ${yamlEscape(entity.language)}` : '',
      '---',
      '',
      `# ${entity.name}`,
      '',
      entity.description ? `> ${entity.description}\n` : '',
      entity.canonicalUrl ? `- **链接**：${entity.canonicalUrl}` : '',
      entity.stars !== null ? `- **GitHub Stars**：${entity.stars} · **语言**：${entity.language || '未知'}` : '',
      '',
      `## 多视角 / 分集讲解视频（${coveredBy.length}）`,
      '',
    ].filter(l => l !== '')

    for (const item of coveredBy) {
      const partLabel = item.partOrder !== null ? ` [Part ${item.partOrder}]` : ''
      const aspectLabel = item.aspect ? `【${item.aspect}】` : ''
      lines.push(
        `- ${aspectLabel}${partLabel} [[videos/${this.videoNoteSlug(item.video)}|${item.video.title}]]（${item.video.accountName ?? item.video.accountId} · ${item.video.platform}）`,
      )
      if (item.note) lines.push(`  - ${item.note}`)
    }

    if (relatedEdges.length > 0) {
      lines.push('', '## 关联项目与知识点', '')
      for (const edge of relatedEdges) {
        const otherId = edge.sourceId === entityId ? edge.targetId : edge.sourceId
        const other = this.repo.getEntityById(otherId)
        if (other) {
          lines.push(`- **${edge.relation}** → [[entities/${this.entityNoteSlug(other)}|${other.name}]]${edge.note ? `：${edge.note}` : ''}`)
        }
      }
    }
    lines.push('')

    fs.writeFileSync(filePath, lines.join('\n'), 'utf8')
    return filePath
  }

  syncTopicFolder(topicId: string): string[] {
    const topic = this.repo.getTopicById(topicId)
    if (!topic) return []
    const topicDir = path.join(this.vaultRoot, 'topics', safeFilename(topic.name))
    fs.mkdirSync(topicDir, { recursive: true })

    const videos = this.repo.listVideos({ topicId: topic.id, limit: 500 })
    const written: string[] = []
    const indexPath = path.join(topicDir, 'README.md')
    const lines: string[] = [
      '---',
      `type: topic`,
      `id: ${yamlEscape(topic.id)}`,
      `name: ${yamlEscape(topic.name)}`,
      `video_count: ${videos.length}`,
      '---',
      '',
      `# 专题：${topic.name}`,
      '',
      ...(topic.description ? [topic.description, ''] : []),
      '## 专题收录视频',
      '',
    ]
    if (videos.length === 0) {
      lines.push('- （暂无收录视频）')
    } else {
      for (const v of videos) {
        const vSlug = this.videoNoteSlug(v)
        lines.push(`- [[videos/${vSlug}|${v.title}]]（博主：${v.accountName || v.accountId}）`)
        // Copy/sync the video note into the topic directory for convenient folder browsing
        const srcVideoFile = path.join(this.vaultRoot, 'videos', `${vSlug}.md`)
        if (fs.existsSync(srcVideoFile)) {
          const dstFile = path.join(topicDir, `${vSlug}.md`)
          fs.copyFileSync(srcVideoFile, dstFile)
          written.push(dstFile)
        }
      }
    }
    lines.push('')
    fs.writeFileSync(indexPath, lines.join('\n'), 'utf8')
    written.unshift(indexPath)
    return written
  }

  syncTopicDocument(topicId: string, doc: { id: string; title: string; docKind: string; markdownContent: string }): string | null {
    const topic = this.repo.getTopicById(topicId)
    if (!topic) return null
    const docsDir = path.join(this.vaultRoot, 'topics', safeFilename(topic.name), 'docs')
    fs.mkdirSync(docsDir, { recursive: true })
    const filePath = path.join(docsDir, `${safeFilename(doc.title)}.md`)
    fs.writeFileSync(filePath, doc.markdownContent, 'utf8')
    return filePath
  }

  syncForVideo(videoId: string): { writtenFiles: string[] } {
    const writtenFiles: string[] = []
    const video = this.repo.getVideoById(videoId)
    if (!video) return { writtenFiles }

    const vFile = this.syncVideoNote(videoId)
    if (vFile) writtenFiles.push(vFile)

    const aFile = this.syncAccountNote(video.accountId)
    if (aFile) writtenFiles.push(aFile)

    const entities = this.repo.getEntitiesForVideo(videoId)
    for (const item of entities) {
      const eFile = this.syncEntityNote(item.entity.id)
      if (eFile) writtenFiles.push(eFile)
    }

    for (const topic of this.repo.getTopicsForVideo(videoId)) {
      writtenFiles.push(...this.syncTopicFolder(topic.id))
    }
    return { writtenFiles }
  }

  syncEvergreenWiki(entityId: string): string | null {
    this.ensureDirs()
    const wiki = this.repo.getEvergreenWiki(entityId)
    if (!wiki) return null
    const filePath = path.join(this.vaultRoot, '02_Evergreen_Wiki', `${safeFilename(wiki.entityName)}.md`)
    const treeVideos = this.repo.getVideosForEntityTree(entityId)
    const videoLinks = treeVideos.map(
      item => `- [[videos/${this.videoNoteSlug(item.video)}|${item.video.title}]]（${item.video.accountName ?? item.video.accountId} · ${item.matchedEntityName}）`,
    )
    const lines: string[] = [
      '---',
      'type: evergreen-wiki',
      `entity_id: ${yamlEscape(wiki.entityId)}`,
      `entity_name: ${yamlEscape(wiki.entityName)}`,
      `source_count: ${wiki.sourceCount}`,
      `updated_at: ${yamlEscape(wiki.updatedAt)}`,
      '---',
      '',
      wiki.markdownBody,
      '',
      ...(videoLinks.length > 0 ? ['## Obsidian 双向关联笔记', '', ...videoLinks, ''] : []),
    ]
    fs.writeFileSync(filePath, lines.join('\n'), 'utf8')
    return filePath
  }

  syncSkill(skillId: string): string[] {
    this.ensureDirs()
    const skill = this.repo.getSkillById(skillId)
    if (!skill) return []
    const dir = path.join(this.vaultRoot, '03_Skills', safeFilename(skill.slug))
    const refDir = path.join(dir, 'references')
    fs.mkdirSync(refDir, { recursive: true })
    const skillPath = path.join(dir, 'SKILL.md')
    const refPath = path.join(refDir, 'sources.md')
    fs.writeFileSync(skillPath, skill.skillMd, 'utf8')
    fs.writeFileSync(refPath, skill.referencesMd, 'utf8')
    return [skillPath, refPath]
  }

  syncAll(): { writtenFiles: string[] } {
    const writtenFiles: string[] = []
    for (const a of this.repo.listAccounts()) {
      const f = this.syncAccountNote(a.id)
      if (f) writtenFiles.push(f)
    }
    for (const v of this.repo.listVideos({ limit: 10000 })) {
      const f = this.syncVideoNote(v.id)
      if (f) writtenFiles.push(f)
    }
    for (const e of this.repo.listEntities({ limit: 10000 })) {
      const f = this.syncEntityNote(e.id)
      if (f) writtenFiles.push(f)
    }
    for (const t of this.repo.listTopics()) {
      writtenFiles.push(...this.syncTopicFolder(t.id))
    }
    for (const w of this.repo.listEvergreenWikis()) {
      const f = this.syncEvergreenWiki(w.entityId)
      if (f) writtenFiles.push(f)
    }
    for (const s of this.repo.listSkills()) {
      writtenFiles.push(...this.syncSkill(s.id))
    }
    const graphCfg = this.syncObsidianGraphConfig()
    if (graphCfg.updated) writtenFiles.push(graphCfg.path)
    return { writtenFiles }
  }
}
