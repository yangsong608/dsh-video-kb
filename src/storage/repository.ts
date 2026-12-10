import crypto from 'node:crypto'
import type {
  AccountRecord,
  AnalysisMode,
  CaptureMode,
  CategoryRecord,
  EmbeddingProvider,
  EntityKind,
  EntityRecord,
  EvergreenWikiPerspective,
  EvergreenWikiRecord,
  ExamDifficulty,
  ExtractedArtifact,
  GraphEdgeRecord,
  GraphLodMode,
  GraphNodeType,
  GraphRelation,
  GraphView,
  LearningExamGradingItem,
  LearningExamQuestion,
  LearningExamRecord,
  LearningOverviewStats,
  LearningPlanRecord,
  LearningPlanStep,
  LearningWrongQuestion,
  LibraryStatus,
  MindMapNode,
  NoveltyStatus,
  Platform,
  SearchHit,
  SearchRequest,
  SkillRecord,
  SkillStatus,
  TopicBreadthRadar,
  TopicDocumentKind,
  TopicDocumentRecord,
  TopicKind,
  TopicRecord,
  ValueTier,
  VideoChapter,
  VideoEnrichment,
  VideoRecord,
  VideoStatus,
} from '../shared/types.ts'
import type { VideoKbDatabase } from './database.ts'

function nowIso(): string {
  return new Date().toISOString()
}

function safeJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed as T[] : []
  } catch {
    return []
  }
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function slugify(input: string): string {
  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}/_-]+/gu, '-')
    .replace(/\//g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return normalized || crypto.createHash('sha1').update(input).digest('hex').slice(0, 10)
}

function buildFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/[\s,，。；;、/|]+/)
    .map(t => t.replace(/["'*()^:]/g, '').trim())
    .filter(Boolean)
  if (tokens.length === 0) return ''
  return tokens.map(t => `"${t}"`).join(' OR ')
}

export class VideoKbRepository {
  readonly dbWrap: VideoKbDatabase

  constructor(dbWrap: VideoKbDatabase) {
    this.dbWrap = dbWrap
  }

  private get db() {
    return this.dbWrap.db
  }

  upsertAccount(input: {
    platform: Platform
    externalId: string
    name: string
    bio?: string
    profileUrl?: string
    avatarUrl?: string
  }): AccountRecord {
    const id = `${input.platform}:${input.externalId}`
    const ts = nowIso()
    this.db.prepare(`
      INSERT INTO accounts (id, platform, external_id, name, bio, profile_url, avatar_url, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(platform, external_id) DO UPDATE SET
        name = excluded.name,
        bio = CASE WHEN excluded.bio <> '' THEN excluded.bio ELSE accounts.bio END,
        profile_url = CASE WHEN excluded.profile_url <> '' THEN excluded.profile_url ELSE accounts.profile_url END,
        avatar_url = CASE WHEN excluded.avatar_url <> '' THEN excluded.avatar_url ELSE accounts.avatar_url END,
        updated_at = excluded.updated_at
    `).run(
      id,
      input.platform,
      input.externalId,
      input.name,
      input.bio ?? '',
      input.profileUrl ?? '',
      input.avatarUrl ?? '',
      ts,
      ts,
    )
    return this.getAccountById(id)!
  }

  getAccountById(id: string): AccountRecord | null {
    const row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? this.mapAccount(row) : null
  }

  listAccounts(platform?: Platform): Array<AccountRecord & { videoCount: number }> {
    const sql = platform
      ? `SELECT a.*, COUNT(v.id) AS video_count
         FROM accounts a LEFT JOIN videos v ON v.account_id = a.id
         WHERE a.platform = ?
         GROUP BY a.id ORDER BY video_count DESC, a.updated_at DESC`
      : `SELECT a.*, COUNT(v.id) AS video_count
         FROM accounts a LEFT JOIN videos v ON v.account_id = a.id
         GROUP BY a.id ORDER BY video_count DESC, a.updated_at DESC`
    const rows = (platform ? this.db.prepare(sql).all(platform) : this.db.prepare(sql).all()) as Array<Record<string, unknown>>
    return rows.map(r => ({ ...this.mapAccount(r), videoCount: Number(r.video_count ?? 0) }))
  }

  upsertCategory(input: { id: string; name: string; description?: string; keepVideoByDefault?: boolean }): CategoryRecord {
    this.db.prepare(`
      INSERT INTO categories (id, name, description, keep_video_by_default)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        keep_video_by_default = excluded.keep_video_by_default
    `).run(input.id, input.name, input.description ?? '', input.keepVideoByDefault ? 1 : 0)
    return this.getCategoryById(input.id)!
  }

  getCategoryById(id: string): CategoryRecord | null {
    const row = this.db.prepare('SELECT * FROM categories WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? this.mapCategory(row) : null
  }

  listCategories(): Array<CategoryRecord & { videoCount: number }> {
    const rows = this.db.prepare(`
      SELECT c.*, COUNT(v.id) AS video_count
      FROM categories c LEFT JOIN videos v ON v.category_id = c.id
      GROUP BY c.id ORDER BY video_count DESC, c.id ASC
    `).all() as Array<Record<string, unknown>>
    return rows.map(r => ({ ...this.mapCategory(r), videoCount: Number(r.video_count ?? 0) }))
  }

  setCategoryKeepVideo(categoryId: string, keep: boolean): CategoryRecord | null {
    this.db.prepare('UPDATE categories SET keep_video_by_default = ? WHERE id = ?').run(keep ? 1 : 0, categoryId)
    return this.getCategoryById(categoryId)
  }

  findVideoByExternal(platform: Platform, externalVideoId: string): VideoRecord | null {
    const row = this.db.prepare(`
      SELECT v.*, a.name AS account_name, c.name AS category_name
      FROM videos v
      JOIN accounts a ON a.id = v.account_id
      JOIN categories c ON c.id = v.category_id
      WHERE v.platform = ? AND v.external_video_id = ?
    `).get(platform, externalVideoId) as Record<string, unknown> | undefined
    return row ? this.attachTags(this.mapVideo(row)) : null
  }

  upsertVideo(input: {
    id?: string
    platform: Platform
    externalVideoId: string
    accountId: string
    categoryId?: string
    title: string
    description?: string
    pinnedComments?: string
    sourceUrl: string
    publishedAt?: string
    durationSec?: number
    captureMode: CaptureMode
    analysisMode?: AnalysisMode
    transcript?: string
    summary?: string
    keyPoints?: string[]
    chapters?: VideoChapter[]
    enrichments?: VideoEnrichment[]
    userNotes?: string
    keyframes?: string[]
    localVideoPath?: string | null
    keepVideo?: boolean
    status?: VideoStatus
    libraryStatus?: LibraryStatus
    qualityScore?: number
    valueTier?: ValueTier
    noveltyStatus?: NoveltyStatus
    similarVideoId?: string | null
    curationNote?: string
    applicableScenarios?: string[]
    actionableSteps?: string[]
    pitfalls?: string[]
    extractedArtifacts?: ExtractedArtifact[]
  }): VideoRecord {
    const existing = this.findVideoByExternal(input.platform, input.externalVideoId)
    const id = existing?.id ?? input.id ?? `${input.platform}:${input.externalVideoId}`
    const categoryId = input.categoryId && this.getCategoryById(input.categoryId)
      ? input.categoryId
      : (existing?.categoryId ?? 'other')
    const ts = nowIso()

    this.db.prepare(`
      INSERT INTO videos (
        id, platform, external_video_id, account_id, category_id, title, description,
        pinned_comments, source_url, published_at, duration_sec, capture_mode, analysis_mode,
        transcript, summary, key_points_json, chapters_json, enrichments_json, user_notes, keyframes_json, local_video_path,
        keep_video, status, library_status, quality_score, value_tier, novelty_status, similar_video_id, curation_note,
        applicable_scenarios_json, actionable_steps_json, pitfalls_json, artifacts_json, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(platform, external_video_id) DO UPDATE SET
        account_id = excluded.account_id,
        category_id = excluded.category_id,
        title = excluded.title,
        description = CASE WHEN excluded.description <> '' THEN excluded.description ELSE videos.description END,
        pinned_comments = CASE WHEN excluded.pinned_comments <> '' THEN excluded.pinned_comments ELSE videos.pinned_comments END,
        source_url = excluded.source_url,
        published_at = CASE WHEN excluded.published_at <> '' THEN excluded.published_at ELSE videos.published_at END,
        duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE videos.duration_sec END,
        capture_mode = excluded.capture_mode,
        analysis_mode = excluded.analysis_mode,
        transcript = CASE WHEN excluded.transcript <> '' THEN excluded.transcript ELSE videos.transcript END,
        summary = CASE WHEN excluded.summary <> '' THEN excluded.summary ELSE videos.summary END,
        key_points_json = CASE WHEN excluded.key_points_json <> '[]' THEN excluded.key_points_json ELSE videos.key_points_json END,
        chapters_json = CASE WHEN excluded.chapters_json <> '[]' THEN excluded.chapters_json ELSE videos.chapters_json END,
        enrichments_json = CASE WHEN excluded.enrichments_json <> '[]' THEN excluded.enrichments_json ELSE videos.enrichments_json END,
        user_notes = CASE WHEN excluded.user_notes <> '' THEN excluded.user_notes ELSE videos.user_notes END,
        keyframes_json = CASE WHEN excluded.keyframes_json <> '[]' THEN excluded.keyframes_json ELSE videos.keyframes_json END,
        local_video_path = COALESCE(excluded.local_video_path, videos.local_video_path),
        keep_video = CASE WHEN excluded.keep_video = 1 THEN 1 ELSE videos.keep_video END,
        status = excluded.status,
        library_status = excluded.library_status,
        quality_score = excluded.quality_score,
        value_tier = excluded.value_tier,
        novelty_status = excluded.novelty_status,
        similar_video_id = COALESCE(excluded.similar_video_id, videos.similar_video_id),
        curation_note = CASE WHEN excluded.curation_note <> '' THEN excluded.curation_note ELSE videos.curation_note END,
        applicable_scenarios_json = CASE WHEN excluded.applicable_scenarios_json <> '[]' THEN excluded.applicable_scenarios_json ELSE videos.applicable_scenarios_json END,
        actionable_steps_json = CASE WHEN excluded.actionable_steps_json <> '[]' THEN excluded.actionable_steps_json ELSE videos.actionable_steps_json END,
        pitfalls_json = CASE WHEN excluded.pitfalls_json <> '[]' THEN excluded.pitfalls_json ELSE videos.pitfalls_json END,
        artifacts_json = CASE WHEN excluded.artifacts_json <> '[]' THEN excluded.artifacts_json ELSE videos.artifacts_json END,
        updated_at = excluded.updated_at
    `).run(
      id,
      input.platform,
      input.externalVideoId,
      input.accountId,
      categoryId,
      input.title,
      input.description ?? '',
      input.pinnedComments ?? '',
      input.sourceUrl,
      input.publishedAt ?? '',
      input.durationSec ?? 0,
      input.captureMode,
      input.analysisMode ?? existing?.analysisMode ?? 'audio-visual',
      input.transcript ?? '',
      input.summary ?? '',
      JSON.stringify(input.keyPoints ?? []),
      JSON.stringify(input.chapters ?? []),
      JSON.stringify(input.enrichments ?? []),
      input.userNotes ?? '',
      JSON.stringify(input.keyframes ?? []),
      input.localVideoPath ?? null,
      input.keepVideo ? 1 : 0,
      input.status ?? 'collected',
      input.libraryStatus ?? existing?.libraryStatus ?? 'verified',
      input.qualityScore ?? existing?.qualityScore ?? 3.5,
      input.valueTier ?? existing?.valueTier ?? 'L2',
      input.noveltyStatus ?? existing?.noveltyStatus ?? 'new',
      input.similarVideoId ?? existing?.similarVideoId ?? null,
      input.curationNote ?? existing?.curationNote ?? '',
      JSON.stringify(input.applicableScenarios ?? existing?.applicableScenarios ?? []),
      JSON.stringify(input.actionableSteps ?? existing?.actionableSteps ?? []),
      JSON.stringify(input.pitfalls ?? existing?.pitfalls ?? []),
      JSON.stringify(input.extractedArtifacts ?? existing?.extractedArtifacts ?? []),
      ts,
      ts,
    )

    this.upsertEdge({
      sourceType: 'account',
      sourceId: input.accountId,
      relation: 'PUBLISHED',
      targetType: 'video',
      targetId: id,
      aspect: '发布',
    })

    this.reindexVideoFts(id)
    return this.getVideoById(id)!
  }

  getVideoById(id: string): VideoRecord | null {
    const row = this.db.prepare(`
      SELECT v.*, a.name AS account_name, c.name AS category_name
      FROM videos v
      JOIN accounts a ON a.id = v.account_id
      JOIN categories c ON c.id = v.category_id
      WHERE v.id = ?
    `).get(id) as Record<string, unknown> | undefined
    return row ? this.attachTags(this.mapVideo(row)) : null
  }

  listVideos(filters?: {
    platform?: Platform
    accountId?: string
    categoryId?: string
    tag?: string
    entityId?: string
    topicId?: string
    keepVideoOnly?: boolean
    libraryStatus?: LibraryStatus | 'all'
    limit?: number
  }): VideoRecord[] {
    const where: string[] = []
    const params: Array<string | number> = []

    if (filters?.libraryStatus && filters.libraryStatus !== 'all') {
      where.push('v.library_status = ?')
      params.push(filters.libraryStatus)
    }
    if (filters?.platform) {
      where.push('v.platform = ?')
      params.push(filters.platform)
    }
    if (filters?.accountId) {
      where.push('v.account_id = ?')
      params.push(filters.accountId)
    }
    if (filters?.categoryId) {
      where.push('v.category_id = ?')
      params.push(filters.categoryId)
    }
    if (filters?.keepVideoOnly) {
      where.push('v.keep_video = 1')
    }
    if (filters?.tag) {
      where.push(`EXISTS (
        SELECT 1 FROM video_tags vt JOIN tags t ON t.id = vt.tag_id
        WHERE vt.video_id = v.id AND (t.name = ? OR t.id = ?)
      )`)
      params.push(filters.tag, filters.tag)
    }
    if (filters?.entityId) {
      where.push(`EXISTS (
        SELECT 1 FROM graph_edges ge
        WHERE ge.source_type = 'video' AND ge.source_id = v.id
          AND ge.target_type = 'entity' AND ge.target_id = ?
      )`)
      params.push(filters.entityId)
    }
    if (filters?.topicId) {
      where.push(`EXISTS (
        SELECT 1 FROM topic_videos tv
        WHERE tv.video_id = v.id AND tv.topic_id = ?
      )`)
      params.push(filters.topicId)
    }

    const limit = Math.min(Math.max(filters?.limit ?? 50, 1), 10000)
    const sql = `
      SELECT v.*, a.name AS account_name, c.name AS category_name
      FROM videos v
      JOIN accounts a ON a.id = v.account_id
      JOIN categories c ON c.id = v.category_id
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY v.updated_at DESC
      LIMIT ?
    `
    params.push(limit)
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>
    return rows.map(r => this.attachTags(this.mapVideo(r)))
  }

  setVideoKeepVideo(videoId: string, keep: boolean): VideoRecord | null {
    this.db.prepare('UPDATE videos SET keep_video = ?, updated_at = ? WHERE id = ?').run(keep ? 1 : 0, nowIso(), videoId)
    return this.getVideoById(videoId)
  }

  updateVideoContent(
    videoId: string,
    patch: {
      title?: string
      categoryId?: string
      summary?: string
      keyPoints?: string[]
      chapters?: VideoChapter[]
      transcript?: string
      userNotes?: string
      tags?: string[]
    },
  ): VideoRecord | null {
    const existing = this.getVideoById(videoId)
    if (!existing) return null
    const nextCategory = patch.categoryId && this.getCategoryById(patch.categoryId)
      ? patch.categoryId
      : existing.categoryId
    this.db.prepare(`
      UPDATE videos SET
        title = ?,
        category_id = ?,
        summary = ?,
        key_points_json = ?,
        chapters_json = ?,
        transcript = ?,
        user_notes = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      patch.title !== undefined && patch.title.trim() ? patch.title.trim() : existing.title,
      nextCategory,
      patch.summary !== undefined ? patch.summary : existing.summary,
      JSON.stringify(patch.keyPoints !== undefined ? patch.keyPoints : existing.keyPoints),
      JSON.stringify(patch.chapters !== undefined ? patch.chapters : existing.chapters),
      patch.transcript !== undefined ? patch.transcript : existing.transcript,
      patch.userNotes !== undefined ? patch.userNotes : existing.userNotes,
      nowIso(),
      videoId,
    )
    if (patch.tags !== undefined) {
      this.replaceVideoTags(videoId, patch.tags)
    } else {
      this.reindexVideoFts(videoId)
    }
    return this.getVideoById(videoId)
  }

  getMindMapTree(options?: { videoId?: string; topicId?: string; categoryId?: string }): MindMapNode {
    if (options?.videoId) {
      const v = this.getVideoById(options.videoId)
      if (!v) return { id: 'root', label: '未找到视频', kind: 'root', children: [] }
      const chapterNodes: MindMapNode[] = (v.chapters ?? []).length > 0
        ? v.chapters.map((ch, idx) => ({
            id: `ch-${idx}`,
            label: ch.title,
            kind: 'chapter',
            meta: { startSec: ch.startSec, endSec: ch.endSec },
            children: ch.bullets.slice(0, 4).map((b, bi) => ({
              id: `ch-${idx}-b-${bi}`,
              label: b.slice(0, 46),
              kind: 'point',
              children: [],
            })),
          }))
        : v.keyPoints.slice(0, 6).map((kp, idx) => ({
            id: `kp-${idx}`,
            label: kp.slice(0, 48),
            kind: 'point',
            children: [],
          }))

      const ents = this.getEntitiesForVideo(v.id)
      if (ents.length > 0) {
        chapterNodes.push({
          id: 'ents-group',
          label: '关联知识点 / 项目',
          kind: 'topic',
          children: ents.slice(0, 8).map(e => ({
            id: `ent-${e.entity.id}`,
            label: e.entity.name,
            kind: 'entity',
            meta: { entityId: e.entity.id },
            children: [],
          })),
        })
      }
      return {
        id: `video-${v.id}`,
        label: v.title.slice(0, 38),
        kind: 'root',
        meta: { videoId: v.id },
        children: chapterNodes,
      }
    }

    const videos = this.listVideos({
      topicId: options?.topicId,
      categoryId: options?.categoryId,
      limit: 80,
    })
    const byCategory = new Map<string, { name: string; videos: VideoRecord[] }>()
    for (const v of videos) {
      const catId = v.categoryId
      const cur = byCategory.get(catId) ?? { name: v.categoryName || catId, videos: [] }
      cur.videos.push(v)
      byCategory.set(catId, cur)
    }

    const children: MindMapNode[] = [...byCategory.entries()].map(([catId, group]) => ({
      id: `cat-${catId}`,
      label: `${group.name} (${group.videos.length})`,
      kind: 'category',
      meta: { categoryId: catId },
      children: group.videos.slice(0, 12).map(v => ({
        id: `vid-${v.id}`,
        label: v.title.slice(0, 32),
        kind: 'video',
        meta: { videoId: v.id },
        children: (v.chapters.length > 0
          ? v.chapters.slice(0, 4).map((ch, i) => ({
              id: `v-${v.id}-c-${i}`,
              label: ch.title.slice(0, 34),
              kind: 'chapter' as const,
              children: [],
            }))
          : v.keyPoints.slice(0, 3).map((kp, i) => ({
              id: `v-${v.id}-p-${i}`,
              label: kp.slice(0, 34),
              kind: 'point' as const,
              children: [],
            }))),
      })),
    }))

    return {
      id: 'kb-root',
      label: `我的多媒体知识库 (${videos.length} 篇)`,
      kind: 'root',
      children,
    }
  }

  clearLocalVideoPath(videoId: string): void {
    this.db.prepare('UPDATE videos SET local_video_path = NULL, updated_at = ? WHERE id = ?').run(nowIso(), videoId)
  }

  updateVideoEnrichments(videoId: string, enrichments: VideoEnrichment[]): VideoRecord | null {
    const existing = this.getVideoById(videoId)
    if (!existing) return null
    this.db.prepare('UPDATE videos SET enrichments_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(enrichments), nowIso(), videoId)
    return this.getVideoById(videoId)
  }

  deleteVideo(videoId: string): boolean {
    const existing = this.getVideoById(videoId)
    if (!existing) return false
    this.db.prepare('DELETE FROM videos_fts WHERE video_id = ?').run(videoId)
    this.db.prepare(`
      DELETE FROM graph_edges
      WHERE (source_type = 'video' AND source_id = ?)
         OR (target_type = 'video' AND target_id = ?)
    `).run(videoId, videoId)
    this.db.prepare('DELETE FROM videos WHERE id = ?').run(videoId)
    // Remove orphaned entities that are no longer referenced by any remaining graph edge
    this.db.prepare(`
      DELETE FROM entities
      WHERE NOT EXISTS (
        SELECT 1 FROM graph_edges ge
        WHERE (ge.source_type = 'entity' AND ge.source_id = entities.id)
           OR (ge.target_type = 'entity' AND ge.target_id = entities.id)
      )
    `).run()
    return true
  }

  replaceVideoTags(videoId: string, tagNames: string[]): string[] {
    const clean = [...new Set(tagNames.map(t => t.trim()).filter(Boolean))]
    this.db.prepare('DELETE FROM video_tags WHERE video_id = ?').run(videoId)
    const upsertTag = this.db.prepare('INSERT OR IGNORE INTO tags (id, name) VALUES (?, ?)')
    const linkTag = this.db.prepare('INSERT OR IGNORE INTO video_tags (video_id, tag_id) VALUES (?, ?)')
    const findTag = this.db.prepare('SELECT id FROM tags WHERE name = ?')

    for (const name of clean) {
      const slug = slugify(name)
      upsertTag.run(slug, name)
      const row = findTag.get(name) as { id: string } | undefined
      if (row) linkTag.run(videoId, row.id)
    }
    this.reindexVideoFts(videoId)
    return clean
  }

  listTags(): Array<{ id: string; name: string; count: number }> {
    const rows = this.db.prepare(`
      SELECT t.id, t.name, COUNT(vt.video_id) AS cnt
      FROM tags t LEFT JOIN video_tags vt ON vt.tag_id = t.id
      GROUP BY t.id HAVING cnt > 0
      ORDER BY cnt DESC, t.name ASC
    `).all() as Array<{ id: string; name: string; cnt: number }>
    return rows.map(r => ({ id: r.id, name: r.name, count: Number(r.cnt) }))
  }

  upsertEntity(input: {
    id?: string
    kind: EntityKind
    name: string
    canonicalUrl?: string
    repoFullName?: string | null
    description?: string
    language?: string
    stars?: number | null
    topics?: string[]
    enrichedAt?: string | null
  }): EntityRecord {
    const normalizedRepo = input.repoFullName ? input.repoFullName.trim().toLowerCase() : null
    const id = input.id
      ?? (normalizedRepo ? `github:${normalizedRepo}` : `${input.kind}:${slugify(input.name)}`)
    const ts = nowIso()

    this.db.prepare(`
      INSERT INTO entities (
        id, kind, name, canonical_url, repo_full_name, description,
        language, stars, topics_json, enriched_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE entities.name END,
        canonical_url = CASE WHEN excluded.canonical_url <> '' THEN excluded.canonical_url ELSE entities.canonical_url END,
        repo_full_name = COALESCE(excluded.repo_full_name, entities.repo_full_name),
        description = CASE WHEN excluded.description <> '' THEN excluded.description ELSE entities.description END,
        language = CASE WHEN excluded.language <> '' THEN excluded.language ELSE entities.language END,
        stars = COALESCE(excluded.stars, entities.stars),
        topics_json = CASE WHEN excluded.topics_json <> '[]' THEN excluded.topics_json ELSE entities.topics_json END,
        enriched_at = COALESCE(excluded.enriched_at, entities.enriched_at),
        updated_at = excluded.updated_at
    `).run(
      id,
      input.kind,
      input.name,
      input.canonicalUrl ?? (normalizedRepo ? `https://github.com/${normalizedRepo}` : ''),
      normalizedRepo,
      input.description ?? '',
      input.language ?? '',
      input.stars ?? null,
      JSON.stringify(input.topics ?? []),
      input.enrichedAt ?? null,
      ts,
      ts,
    )
    return this.getEntityById(id)!
  }

  getEntityById(id: string): EntityRecord | null {
    const row = this.db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? this.mapEntity(row) : null
  }

  listEntities(filters?: { kind?: EntityKind; query?: string; limit?: number }): Array<
    EntityRecord & {
      videoCount: number
      categoryId: string | null
      categoryName: string | null
      parentEntityId: string | null
    }
  > {
    const where: string[] = []
    const params: Array<string | number> = []
    if (filters?.kind) {
      where.push('e.kind = ?')
      params.push(filters.kind)
    }
    if (filters?.query && filters.query.trim() !== '') {
      const like = `%${filters.query.trim()}%`
      where.push('(e.name LIKE ? OR e.repo_full_name LIKE ? OR e.description LIKE ? OR e.canonical_url LIKE ?)')
      params.push(like, like, like, like)
    }
    const limit = Math.min(Math.max(filters?.limit ?? 100, 1), 1000)
    params.push(limit)
    const rows = this.db.prepare(`
      SELECT
        e.*,
        COUNT(DISTINCT ge.source_id) AS video_count,
        (
          SELECT v.category_id
          FROM graph_edges ge2
          JOIN videos v ON v.id = ge2.source_id
          WHERE ge2.source_type = 'video' AND ge2.target_type = 'entity' AND ge2.target_id = e.id
          GROUP BY v.category_id
          ORDER BY COUNT(*) DESC
          LIMIT 1
        ) AS primary_category_id,
        (
          SELECT c.name
          FROM graph_edges ge2
          JOIN videos v ON v.id = ge2.source_id
          LEFT JOIN categories c ON c.id = v.category_id
          WHERE ge2.source_type = 'video' AND ge2.target_type = 'entity' AND ge2.target_id = e.id
          GROUP BY v.category_id
          ORDER BY COUNT(*) DESC
          LIMIT 1
        ) AS primary_category_name,
        (
          SELECT ge3.target_id
          FROM graph_edges ge3
          WHERE ge3.source_type = 'entity' AND ge3.source_id = e.id
            AND ge3.target_type = 'entity' AND ge3.relation = 'SUBTOPIC_OF'
          LIMIT 1
        ) AS parent_entity_id
      FROM entities e
      LEFT JOIN graph_edges ge
        ON ge.target_type = 'entity' AND ge.target_id = e.id AND ge.source_type = 'video'
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      GROUP BY e.id
      ORDER BY video_count DESC, COALESCE(e.stars, 0) DESC, e.updated_at DESC
      LIMIT ?
    `).all(...params) as Array<Record<string, unknown>>
    return rows.map(r => ({
      ...this.mapEntity(r),
      videoCount: Number(r.video_count ?? 0),
      categoryId: r.primary_category_id ? String(r.primary_category_id) : null,
      categoryName: r.primary_category_name ? String(r.primary_category_name) : null,
      parentEntityId: r.parent_entity_id ? String(r.parent_entity_id) : null,
    }))
  }

  getEntitiesForVideo(videoId: string): Array<{
    entity: EntityRecord
    aspect: string
    partOrder: number | null
    note: string
  }> {
    const rows = this.db.prepare(`
      SELECT e.*, ge.aspect, ge.part_order, ge.note
      FROM graph_edges ge
      JOIN entities e ON e.id = ge.target_id
      WHERE ge.source_type = 'video' AND ge.source_id = ?
        AND ge.target_type = 'entity' AND ge.relation = 'COVERS'
      ORDER BY COALESCE(ge.part_order, 9999) ASC, e.name ASC
    `).all(videoId) as Array<Record<string, unknown>>
    return rows.map(r => ({
      entity: this.mapEntity(r),
      aspect: String(r.aspect ?? ''),
      partOrder: r.part_order === null || r.part_order === undefined ? null : Number(r.part_order),
      note: String(r.note ?? ''),
    }))
  }

  getVideosForEntity(entityId: string): Array<{
    video: VideoRecord
    aspect: string
    partOrder: number | null
    note: string
  }> {
    const rows = this.db.prepare(`
      SELECT ge.source_id AS video_id, ge.aspect, ge.part_order, ge.note
      FROM graph_edges ge
      WHERE ge.source_type = 'video' AND ge.target_type = 'entity'
        AND ge.target_id = ? AND ge.relation = 'COVERS'
      ORDER BY COALESCE(ge.part_order, 9999) ASC, ge.created_at DESC
    `).all(entityId) as Array<{ video_id: string; aspect: string; part_order: number | null; note: string }>

    const result: Array<{ video: VideoRecord; aspect: string; partOrder: number | null; note: string }> = []
    for (const r of rows) {
      const video = this.getVideoById(r.video_id)
      if (video) {
        result.push({
          video,
          aspect: r.aspect ?? '',
          partOrder: r.part_order ?? null,
          note: r.note ?? '',
        })
      }
    }
    return result
  }

  upsertEdge(input: {
    sourceType: GraphNodeType
    sourceId: string
    relation: GraphRelation
    targetType: GraphNodeType
    targetId: string
    aspect?: string
    partOrder?: number | null
    note?: string
    weight?: number
  }): GraphEdgeRecord {
    const aspect = input.aspect?.trim() ?? ''
    const id = crypto
      .createHash('sha1')
      .update(`${input.sourceType}:${input.sourceId}|${input.relation}|${input.targetType}:${input.targetId}|${aspect}`)
      .digest('hex')
      .slice(0, 20)
    const ts = nowIso()

    this.db.prepare(`
      INSERT INTO graph_edges (
        id, source_type, source_id, relation, target_type, target_id,
        aspect, part_order, note, weight, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_type, source_id, relation, target_type, target_id, aspect) DO UPDATE SET
        part_order = COALESCE(excluded.part_order, graph_edges.part_order),
        note = CASE WHEN excluded.note <> '' THEN excluded.note ELSE graph_edges.note END,
        weight = excluded.weight
    `).run(
      id,
      input.sourceType,
      input.sourceId,
      input.relation,
      input.targetType,
      input.targetId,
      aspect,
      input.partOrder ?? null,
      input.note ?? '',
      input.weight ?? 1.0,
      ts,
    )

    if (input.sourceType === 'video') {
      this.reindexVideoFts(input.sourceId)
    }

    const row = this.db.prepare(`
      SELECT * FROM graph_edges
      WHERE source_type = ? AND source_id = ? AND relation = ? AND target_type = ? AND target_id = ? AND aspect = ?
    `).get(input.sourceType, input.sourceId, input.relation, input.targetType, input.targetId, aspect) as Record<string, unknown>
    return this.mapEdge(row)
  }

  getGraphView(options?: {
    centerType?: GraphNodeType
    centerId?: string
    depth?: number
    lod?: GraphLodMode
    includeArchived?: boolean
  }): GraphView {
    const lodMode: GraphLodMode = options?.lod ?? 'auto'
    const isGlobal = !(options?.centerType && options?.centerId)

    // Count total entities + videos + categories + accounts for auto LOD threshold
    const totalCounts = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM videos) +
        (SELECT COUNT(*) FROM entities) +
        (SELECT COUNT(*) FROM categories) +
        (SELECT COUNT(*) FROM accounts) AS total
    `).get() as { total?: number } | undefined
    const totalGraphNodes = Number(totalCounts?.total ?? 0)

    const shouldUseMacro = isGlobal && (lodMode === 'macro' || (lodMode === 'auto' && totalGraphNodes >= 60))
    if (shouldUseMacro) {
      return this.buildMacroGraphView(totalGraphNodes)
    }

    let selectedEdges: GraphEdgeRecord[]

    if (options?.centerType && options?.centerId) {
      const maxDepth = Math.min(Math.max(options.depth ?? 2, 1), 4)
      const visited = new Set<string>([`${options.centerType}:${options.centerId}`])
      const edgeMap = new Map<string, GraphEdgeRecord>()
      let frontier: Array<{ type: GraphNodeType; id: string }> = [
        { type: options.centerType, id: options.centerId },
      ]

      const stmt = this.db.prepare(`
        SELECT * FROM graph_edges
        WHERE (source_type = ? AND source_id = ?)
           OR (target_type = ? AND target_id = ?)
        ORDER BY created_at DESC
        LIMIT 500
      `)

      for (let d = 0; d < maxDepth; d++) {
        const next: Array<{ type: GraphNodeType; id: string }> = []
        for (const node of frontier) {
          const rows = stmt.all(node.type, node.id, node.type, node.id) as Array<Record<string, unknown>>
          for (const row of rows) {
            const e = this.mapEdge(row)
            if (!edgeMap.has(e.id)) edgeMap.set(e.id, e)
            const sKey = `${e.sourceType}:${e.sourceId}`
            const tKey = `${e.targetType}:${e.targetId}`
            if (!visited.has(sKey)) {
              visited.add(sKey)
              next.push({ type: e.sourceType, id: e.sourceId })
            }
            if (!visited.has(tKey)) {
              visited.add(tKey)
              next.push({ type: e.targetType, id: e.targetId })
            }
          }
        }
        frontier = next
        if (frontier.length === 0) break
      }
      selectedEdges = [...edgeMap.values()]
    } else {
      selectedEdges = (this.db.prepare('SELECT * FROM graph_edges ORDER BY created_at DESC LIMIT 500').all() as Array<Record<string, unknown>>)
        .map(r => this.mapEdge(r))
    }

    const nodeKeys = new Set<string>()
    for (const e of selectedEdges) {
      nodeKeys.add(`${e.sourceType}:${e.sourceId}`)
      nodeKeys.add(`${e.targetType}:${e.targetId}`)
    }
    if (options?.centerType && options?.centerId) {
      nodeKeys.add(`${options.centerType}:${options.centerId}`)
    }

    const nodes: GraphView['nodes'] = []
    for (const key of nodeKeys) {
      const idx = key.indexOf(':')
      const nodeType = key.slice(0, idx) as GraphNodeType
      const id = key.slice(idx + 1)
      if (nodeType === 'account') {
        const a = this.getAccountById(id)
        if (a) nodes.push({ id, nodeType, label: a.name, meta: { platform: a.platform, profileUrl: a.profileUrl } })
      } else if (nodeType === 'video') {
        const v = this.getVideoById(id)
        if (v && (options?.includeArchived || v.libraryStatus !== 'archived')) {
          nodes.push({ id, nodeType, label: v.title, meta: { platform: v.platform, categoryId: v.categoryId, sourceUrl: v.sourceUrl, qualityScore: v.qualityScore, valueTier: v.valueTier } })
        }
      } else if (nodeType === 'entity') {
        const e = this.getEntityById(id)
        if (e) nodes.push({ id, nodeType, label: e.name, meta: { kind: e.kind, canonicalUrl: e.canonicalUrl, stars: e.stars, language: e.language } })
      } else if (nodeType === 'category') {
        const c = this.getCategoryById(id)
        if (c) nodes.push({ id, nodeType, label: c.name, meta: { description: c.description } })
      }
    }

    const keptNodeKeys = new Set(nodes.map(n => `${n.nodeType}:${n.id}`))
    const keptEdges = selectedEdges.filter(e =>
      keptNodeKeys.has(`${e.sourceType}:${e.sourceId}`) && keptNodeKeys.has(`${e.targetType}:${e.targetId}`),
    )

    return {
      nodes,
      edges: keptEdges,
      lodApplied: 'detail',
      totalGraphNodes,
      hiddenDetailNodes: Math.max(0, totalGraphNodes - nodes.length),
    }
  }

  private buildMacroGraphView(totalGraphNodes: number): GraphView {
    const categories = this.listCategories()
    const entities = this.listEntities({ limit: 500 })
    const parentIds = new Set<string>()
    for (const e of entities) {
      if (e.parentEntityId) parentIds.add(e.parentEntityId)
    }

    // Keep: active categories, top-level/parent topic concepts, and notable GitHub repos
    const keptEntities = entities.filter(e =>
      parentIds.has(e.id)
      || (e.kind === 'topic' && !e.parentEntityId)
      || (e.kind === 'github_repo' && (e.videoCount >= 2 || (e.stars ?? 0) >= 1000))
      || e.videoCount >= 2,
    ).slice(0, 60)

    const keptEntityIds = new Set(keptEntities.map(e => e.id))
    const nodes: GraphView['nodes'] = []
    const usedCategoryIds = new Set<string>()
    const edges: GraphEdgeRecord[] = []
    const now = new Date().toISOString()

    for (const e of keptEntities) {
      const descendants = this.getEntityDescendantIds(e.id)
      nodes.push({
        id: e.id,
        nodeType: 'entity',
        label: e.name,
        meta: {
          kind: e.kind,
          canonicalUrl: e.canonicalUrl,
          stars: e.stars,
          language: e.language,
          videoCount: e.videoCount,
          subtopicCount: Math.max(0, descendants.length - 1),
        },
      })
      if (e.categoryId) {
        usedCategoryIds.add(e.categoryId)
        edges.push({
          id: `macro:cat:${e.categoryId}:${e.id}`,
          sourceType: 'category',
          sourceId: e.categoryId,
          relation: 'RELATED',
          targetType: 'entity',
          targetId: e.id,
          aspect: e.videoCount > 0 ? `含 ${e.videoCount} 篇` : '领域主题',
          partOrder: null,
          note: '',
          weight: Math.max(1, e.videoCount),
          createdAt: now,
        })
      }
    }

    // Include entity-to-entity semantic edges between kept macro nodes
    const entEdges = (this.db.prepare(`
      SELECT * FROM graph_edges
      WHERE source_type = 'entity' AND target_type = 'entity'
      LIMIT 400
    `).all() as Array<Record<string, unknown>>).map(r => this.mapEdge(r))
    for (const edge of entEdges) {
      if (keptEntityIds.has(edge.sourceId) && keptEntityIds.has(edge.targetId)) {
        edges.push(edge)
      }
    }

    for (const cat of categories) {
      if (usedCategoryIds.has(cat.id) || (cat.videoCount ?? 0) > 0) {
        nodes.push({
          id: cat.id,
          nodeType: 'category',
          label: cat.name,
          meta: { description: cat.description, videoCount: cat.videoCount ?? 0 },
        })
      }
    }

    return {
      nodes,
      edges,
      lodApplied: 'macro',
      totalGraphNodes,
      hiddenDetailNodes: Math.max(0, totalGraphNodes - nodes.length),
    }
  }

  /**
   * 沿 SUBTOPIC_OF 反向递归获取某上位主题及其所有下位子知识点 ID（含自身与防环保护）。
   */
  getEntityDescendantIds(rootEntityId: string): string[] {
    const visited = new Set<string>([rootEntityId])
    const queue: string[] = [rootEntityId]
    const childStmt = this.db.prepare(`
      SELECT source_id FROM graph_edges
      WHERE source_type = 'entity' AND target_type = 'entity'
        AND target_id = ? AND relation = 'SUBTOPIC_OF'
    `)
    while (queue.length > 0) {
      const cur = queue.shift()!
      const rows = childStmt.all(cur) as Array<{ source_id: string }>
      for (const r of rows) {
        if (!visited.has(r.source_id)) {
          visited.add(r.source_id)
          queue.push(r.source_id)
        }
      }
    }
    return [...visited]
  }

  /**
   * 沿 SUBTOPIC_OF 正向递归获取某实体的所有上位父主题 ID（含自身与防环保护）。
   */
  getEntityAncestorIds(entityId: string): string[] {
    const visited = new Set<string>([entityId])
    const queue: string[] = [entityId]
    const parentStmt = this.db.prepare(`
      SELECT target_id FROM graph_edges
      WHERE source_type = 'entity' AND target_type = 'entity'
        AND source_id = ? AND relation = 'SUBTOPIC_OF'
    `)
    while (queue.length > 0) {
      const cur = queue.shift()!
      const rows = parentStmt.all(cur) as Array<{ target_id: string }>
      for (const r of rows) {
        if (!visited.has(r.target_id)) {
          visited.add(r.target_id)
          queue.push(r.target_id)
        }
      }
    }
    return [...visited]
  }

  /**
   * 聚合某主题及其所有下位子知识点（NT）关联的去重视频列表。
   */
  getVideosForEntityTree(rootEntityId: string): Array<{
    video: VideoRecord
    matchedEntityName: string
    aspect: string
    note: string
  }> {
    const ids = this.getEntityDescendantIds(rootEntityId)
    if (ids.length === 0) return []
    const placeholders = ids.map(() => '?').join(', ')
    const rows = this.db.prepare(`
      SELECT v.*, a.name AS account_name, c.name AS category_name,
             e.name AS matched_entity_name, ge.aspect, ge.note
      FROM graph_edges ge
      JOIN videos v ON v.id = ge.source_id
      LEFT JOIN accounts a ON a.id = v.account_id
      LEFT JOIN categories c ON c.id = v.category_id
      LEFT JOIN entities e ON e.id = ge.target_id
      WHERE ge.source_type = 'video'
        AND ge.target_type = 'entity'
        AND ge.target_id IN (${placeholders})
      ORDER BY v.created_at DESC
    `).all(...ids) as Array<Record<string, unknown>>

    const seen = new Set<string>()
    const out: Array<{ video: VideoRecord; matchedEntityName: string; aspect: string; note: string }> = []
    for (const r of rows) {
      const vid = String(r.id)
      if (seen.has(vid)) continue
      seen.add(vid)
      out.push({
        video: this.mapVideo(r),
        matchedEntityName: String(r.matched_entity_name ?? ''),
        aspect: String(r.aspect ?? ''),
        note: String(r.note ?? ''),
      })
    }
    return out
  }

  /**
   * 事务化合并两个同义实体（sourceId -> targetId），重指向全部图谱边并去重，不丢失任何视频关联。
   */
  mergeEntities(sourceId: string, targetId: string): { merged: boolean; affectedVideoIds: string[] } {
    if (!sourceId || !targetId || sourceId === targetId) return { merged: false, affectedVideoIds: [] }
    const src = this.getEntityById(sourceId)
    const dst = this.getEntityById(targetId)
    if (!src || !dst) return { merged: false, affectedVideoIds: [] }

    const affectedVideos = new Set<string>()
    const srcEdges = (this.db.prepare(`
      SELECT * FROM graph_edges
      WHERE (source_type = 'entity' AND source_id = ?)
         OR (target_type = 'entity' AND target_id = ?)
    `).all(sourceId, sourceId) as Array<Record<string, unknown>>).map(r => this.mapEdge(r))

    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const e of srcEdges) {
        if (e.sourceType === 'video') affectedVideos.add(e.sourceId)
        if (e.targetType === 'video') affectedVideos.add(e.targetId)

        const nextSourceId = e.sourceType === 'entity' && e.sourceId === sourceId ? targetId : e.sourceId
        const nextTargetId = e.targetType === 'entity' && e.targetId === sourceId ? targetId : e.targetId
        // Drop self-loops created by merging two linked entities
        if (e.sourceType === e.targetType && nextSourceId === nextTargetId) {
          this.db.prepare('DELETE FROM graph_edges WHERE id = ?').run(e.id)
          continue
        }
        const dup = this.db.prepare(`
          SELECT id FROM graph_edges
          WHERE source_type = ? AND source_id = ? AND relation = ?
            AND target_type = ? AND target_id = ? AND aspect = ? AND id != ?
        `).get(e.sourceType, nextSourceId, e.relation, e.targetType, nextTargetId, e.aspect, e.id)
        if (dup) {
          this.db.prepare('DELETE FROM graph_edges WHERE id = ?').run(e.id)
        } else {
          this.db.prepare(`
            UPDATE graph_edges SET source_id = ?, target_id = ? WHERE id = ?
          `).run(nextSourceId, nextTargetId, e.id)
        }
      }

      // Preserve merged alias & metadata on target entity
      const mergedTopics = [...new Set([...(dst.topics ?? []), ...(src.topics ?? []), src.name])]
      const mergedDesc = dst.description || src.description || ''
      const mergedUrl = dst.canonicalUrl || src.canonicalUrl || ''
      const mergedStars = dst.stars !== null ? dst.stars : src.stars
      const mergedLang = dst.language || src.language || ''
      this.db.prepare(`
        UPDATE entities
        SET description = ?, canonical_url = ?, stars = ?, language = ?, topics_json = ?, updated_at = ?
        WHERE id = ?
      `).run(mergedDesc, mergedUrl, mergedStars, mergedLang, JSON.stringify(mergedTopics), new Date().toISOString(), targetId)

      this.db.prepare('DELETE FROM evergreen_wikis WHERE entity_id = ?').run(sourceId)
      this.db.prepare('DELETE FROM entities WHERE id = ?').run(sourceId)
      this.db.prepare('UPDATE evergreen_wikis SET is_dirty = 1 WHERE entity_id = ?').run(targetId)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }

    for (const vid of affectedVideos) {
      this.reindexVideoFts(vid)
    }
    return { merged: true, affectedVideoIds: [...affectedVideos] }
  }

  deleteEntity(entityId: string): boolean {
    const existing = this.getEntityById(entityId)
    if (!existing) return false
    const videoRows = this.db.prepare(`
      SELECT DISTINCT source_id FROM graph_edges
      WHERE source_type = 'video' AND target_type = 'entity' AND target_id = ?
    `).all(entityId) as Array<{ source_id: string }>
    this.db.prepare(`
      DELETE FROM graph_edges
      WHERE (source_type = 'entity' AND source_id = ?)
         OR (target_type = 'entity' AND target_id = ?)
    `).run(entityId, entityId)
    this.db.prepare('DELETE FROM evergreen_wikis WHERE entity_id = ?').run(entityId)
    this.db.prepare('DELETE FROM entities WHERE id = ?').run(entityId)
    for (const r of videoRows) {
      this.reindexVideoFts(r.source_id)
    }
    return true
  }

  getEvergreenWiki(entityId: string): EvergreenWikiRecord | null {
    const row = this.db.prepare(`
      SELECT w.*, e.name AS entity_name
      FROM evergreen_wikis w
      JOIN entities e ON e.id = w.entity_id
      WHERE w.entity_id = ?
    `).get(entityId) as Record<string, unknown> | undefined
    if (!row) return null
    return this.mapEvergreenWiki(row)
  }

  listEvergreenWikis(): EvergreenWikiRecord[] {
    const rows = this.db.prepare(`
      SELECT w.*, e.name AS entity_name
      FROM evergreen_wikis w
      JOIN entities e ON e.id = w.entity_id
      ORDER BY w.is_dirty DESC, w.updated_at DESC
    `).all() as Array<Record<string, unknown>>
    return rows.map(r => this.mapEvergreenWiki(r))
  }

  upsertEvergreenWiki(input: {
    entityId: string
    title: string
    summary: string
    consensusPoints: string[]
    perspectives: EvergreenWikiPerspective[]
    commandsAndTools: string[]
    markdownBody: string
    sourceVideoIds: string[]
    isDirty?: boolean
  }): EvergreenWikiRecord {
    const now = new Date().toISOString()
    const existing = this.db.prepare('SELECT generated_at FROM evergreen_wikis WHERE entity_id = ?')
      .get(input.entityId) as { generated_at?: string } | undefined
    const generatedAt = existing?.generated_at ?? now
    this.db.prepare(`
      INSERT INTO evergreen_wikis (
        entity_id, title, summary, consensus_json, perspectives_json, tools_json,
        markdown_body, source_video_ids_json, is_dirty, generated_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(entity_id) DO UPDATE SET
        title = excluded.title,
        summary = excluded.summary,
        consensus_json = excluded.consensus_json,
        perspectives_json = excluded.perspectives_json,
        tools_json = excluded.tools_json,
        markdown_body = excluded.markdown_body,
        source_video_ids_json = excluded.source_video_ids_json,
        is_dirty = excluded.is_dirty,
        updated_at = excluded.updated_at
    `).run(
      input.entityId,
      input.title,
      input.summary,
      JSON.stringify(input.consensusPoints),
      JSON.stringify(input.perspectives),
      JSON.stringify(input.commandsAndTools),
      input.markdownBody,
      JSON.stringify([...new Set(input.sourceVideoIds)]),
      input.isDirty ? 1 : 0,
      generatedAt,
      now,
    )
    return this.getEvergreenWiki(input.entityId)!
  }

  markEvergreenWikisDirtyForVideo(videoId: string): number {
    const linked = this.getEntitiesForVideo(videoId)
    const candidateIds = new Set<string>()
    for (const item of linked) {
      for (const anc of this.getEntityAncestorIds(item.entity.id)) {
        candidateIds.add(anc)
      }
    }
    if (candidateIds.size === 0) return 0
    const stmt = this.db.prepare('UPDATE evergreen_wikis SET is_dirty = 1 WHERE entity_id = ?')
    let marked = 0
    for (const eid of candidateIds) {
      const info = stmt.run(eid)
      marked += Number(info.changes ?? 0)
    }
    return marked
  }

  private mapEvergreenWiki(r: Record<string, unknown>): EvergreenWikiRecord {
    const entityId = String(r.entity_id)
    const sourceVideoIds = safeJsonArray<string>(r.source_video_ids_json)
    const currentTreeVideos = this.getVideosForEntityTree(entityId)
    const existingSet = new Set(sourceVideoIds)
    const pendingNewVideos = currentTreeVideos.filter(x => !existingSet.has(x.video.id)).length
    return {
      entityId,
      entityName: String(r.entity_name ?? entityId),
      title: String(r.title ?? ''),
      summary: String(r.summary ?? ''),
      consensusPoints: safeJsonArray<string>(r.consensus_json),
      perspectives: safeJsonArray<EvergreenWikiPerspective>(r.perspectives_json),
      commandsAndTools: safeJsonArray<string>(r.tools_json),
      markdownBody: String(r.markdown_body ?? ''),
      sourceVideoIds,
      sourceCount: sourceVideoIds.length,
      isDirty: Number(r.is_dirty ?? 0) === 1 || pendingNewVideos > 0,
      pendingNewVideos,
      generatedAt: String(r.generated_at ?? ''),
      updatedAt: String(r.updated_at ?? ''),
    }
  }

  upsertSkill(input: {
    id?: string
    slug: string
    name: string
    description: string
    categoryId?: string
    tags?: string[]
    skillMd: string
    referencesMd: string
    sourceVideoIds: string[]
    status?: SkillStatus
    installedPath?: string | null
    version?: number
  }): SkillRecord {
    const now = new Date().toISOString()
    const existing = input.id
      ? this.getSkillById(input.id)
      : this.getSkillBySlug(input.slug)
    const id = existing?.id ?? input.id ?? `skill-${crypto.randomUUID().slice(0, 12)}`
    const version = input.version ?? (existing ? existing.version + 1 : 1)
    const status: SkillStatus = input.status ?? existing?.status ?? 'draft'
    const installedPath = input.installedPath !== undefined ? input.installedPath : (existing?.installedPath ?? null)
    const createdAt = existing?.createdAt ?? now

    this.db.prepare(`
      INSERT INTO skills (
        id, slug, name, description, category_id, tags_json,
        skill_md, references_md, source_video_ids_json,
        status, installed_path, version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        slug = excluded.slug,
        name = excluded.name,
        description = excluded.description,
        category_id = excluded.category_id,
        tags_json = excluded.tags_json,
        skill_md = excluded.skill_md,
        references_md = excluded.references_md,
        source_video_ids_json = excluded.source_video_ids_json,
        status = excluded.status,
        installed_path = excluded.installed_path,
        version = excluded.version,
        updated_at = excluded.updated_at
    `).run(
      id,
      input.slug,
      input.name,
      input.description,
      input.categoryId || existing?.categoryId || 'other',
      JSON.stringify([...new Set((input.tags ?? existing?.tags ?? []).map(t => t.trim()).filter(Boolean))]),
      input.skillMd,
      input.referencesMd,
      JSON.stringify([...new Set(input.sourceVideoIds)]),
      status,
      installedPath,
      version,
      createdAt,
      now,
    )
    return this.getSkillById(id)!
  }

  getSkillById(id: string): SkillRecord | null {
    const row = this.db.prepare(`
      SELECT s.*, c.name AS category_name
      FROM skills s
      LEFT JOIN categories c ON c.id = s.category_id
      WHERE s.id = ?
    `).get(id) as Record<string, unknown> | undefined
    return row ? this.mapSkill(row) : null
  }

  getSkillBySlug(slug: string): SkillRecord | null {
    const row = this.db.prepare(`
      SELECT s.*, c.name AS category_name
      FROM skills s
      LEFT JOIN categories c ON c.id = s.category_id
      WHERE s.slug = ?
    `).get(slug) as Record<string, unknown> | undefined
    return row ? this.mapSkill(row) : null
  }

  listSkills(filters?: { status?: SkillStatus; categoryId?: string; query?: string }): SkillRecord[] {
    const where: string[] = []
    const params: Array<string | number> = []
    if (filters?.status) {
      where.push('s.status = ?')
      params.push(filters.status)
    }
    if (filters?.categoryId) {
      where.push('s.category_id = ?')
      params.push(filters.categoryId)
    }
    if (filters?.query && filters.query.trim()) {
      const like = `%${filters.query.trim()}%`
      where.push('(s.name LIKE ? OR s.slug LIKE ? OR s.description LIKE ? OR s.tags_json LIKE ?)')
      params.push(like, like, like, like)
    }
    const rows = this.db.prepare(`
      SELECT s.*, c.name AS category_name
      FROM skills s
      LEFT JOIN categories c ON c.id = s.category_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY CASE WHEN s.status = 'installed' THEN 0 ELSE 1 END, s.updated_at DESC
    `).all(...params) as Array<Record<string, unknown>>
    return rows.map(r => this.mapSkill(r))
  }

  updateSkill(
    id: string,
    patch: Partial<{
      slug: string
      name: string
      description: string
      categoryId: string
      tags: string[]
      skillMd: string
      referencesMd: string
      sourceVideoIds: string[]
      status: SkillStatus
      installedPath: string | null
      version: number
    }>,
  ): SkillRecord | null {
    const existing = this.getSkillById(id)
    if (!existing) return null
    return this.upsertSkill({
      id: existing.id,
      slug: patch.slug ?? existing.slug,
      name: patch.name ?? existing.name,
      description: patch.description ?? existing.description,
      categoryId: patch.categoryId ?? existing.categoryId,
      tags: patch.tags ?? existing.tags,
      skillMd: patch.skillMd ?? existing.skillMd,
      referencesMd: patch.referencesMd ?? existing.referencesMd,
      sourceVideoIds: patch.sourceVideoIds ?? existing.sourceVideoIds,
      status: patch.status ?? existing.status,
      installedPath: patch.installedPath !== undefined ? patch.installedPath : existing.installedPath,
      version: patch.version ?? existing.version,
    })
  }

  deleteSkill(id: string): boolean {
    const info = this.db.prepare('DELETE FROM skills WHERE id = ?').run(id)
    return Number(info.changes ?? 0) > 0
  }

  private mapSkill(r: Record<string, unknown>): SkillRecord {
    return {
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      description: String(r.description ?? ''),
      categoryId: String(r.category_id ?? 'other'),
      categoryName: r.category_name ? String(r.category_name) : undefined,
      tags: safeJsonArray<string>(r.tags_json),
      skillMd: String(r.skill_md ?? ''),
      referencesMd: String(r.references_md ?? ''),
      sourceVideoIds: safeJsonArray<string>(r.source_video_ids_json),
      status: (r.status === 'installed' ? 'installed' : 'draft') as SkillStatus,
      installedPath: r.installed_path ? String(r.installed_path) : null,
      version: Number(r.version ?? 1),
      createdAt: String(r.created_at ?? ''),
      updatedAt: String(r.updated_at ?? ''),
    }
  }

  reindexVideoFts(videoId: string): void {
    const video = this.getVideoById(videoId)
    if (!video) return
    const entities = this.getEntitiesForVideo(videoId)
    const tagsText = (video.tags ?? []).join(' ')
    const entitiesText = entities
      .map(e => `${e.entity.name} ${e.entity.repoFullName ?? ''} ${e.entity.canonicalUrl} ${e.aspect} ${e.note}`)
      .join(' ')
    const richMetaText = [
      ...(video.applicableScenarios ?? []),
      ...(video.actionableSteps ?? []),
      ...(video.pitfalls ?? []),
      ...(video.extractedArtifacts ?? []).map(a => `${a.label} ${a.content}`),
    ].join(' ')

    this.db.prepare('DELETE FROM videos_fts WHERE video_id = ?').run(videoId)
    this.db.prepare(`
      INSERT INTO videos_fts (video_id, title, summary, transcript, description, tags_text, entities_text)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      videoId,
      video.title,
      video.summary,
      `${video.transcript} ${richMetaText}`.trim(),
      `${video.description} ${video.pinnedComments}`,
      tagsText,
      entitiesText,
    )
  }

  updateVideoCuration(
    videoId: string,
    patch: Partial<{
      libraryStatus: LibraryStatus
      qualityScore: number
      valueTier: ValueTier
      noveltyStatus: NoveltyStatus
      similarVideoId: string | null
      curationNote: string
    }>,
  ): VideoRecord | null {
    const existing = this.getVideoById(videoId)
    if (!existing) return null
    const ts = nowIso()
    this.db.prepare(`
      UPDATE videos SET
        library_status = ?,
        quality_score = ?,
        value_tier = ?,
        novelty_status = ?,
        similar_video_id = ?,
        curation_note = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      patch.libraryStatus ?? existing.libraryStatus ?? 'verified',
      patch.qualityScore ?? existing.qualityScore ?? 3.5,
      patch.valueTier ?? existing.valueTier ?? 'L2',
      patch.noveltyStatus ?? existing.noveltyStatus ?? 'new',
      patch.similarVideoId === undefined ? (existing.similarVideoId ?? null) : patch.similarVideoId,
      patch.curationNote ?? existing.curationNote ?? '',
      ts,
      videoId,
    )
    return this.getVideoById(videoId)
  }

  mergeIncrementalIntoVideo(targetVideoId: string, source: VideoRecord): VideoRecord | null {
    const target = this.getVideoById(targetVideoId)
    if (!target) return null
    const mergedKeyPoints = [...new Set([...(target.keyPoints ?? []), ...(source.keyPoints ?? [])])].slice(0, 12)
    const mergedScenarios = [...new Set([...(target.applicableScenarios ?? []), ...(source.applicableScenarios ?? [])])].slice(0, 10)
    const mergedSteps = [...new Set([...(target.actionableSteps ?? []), ...(source.actionableSteps ?? [])])].slice(0, 12)
    const mergedPitfalls = [...new Set([...(target.pitfalls ?? []), ...(source.pitfalls ?? [])])].slice(0, 10)
    const existingArtKeys = new Set((target.extractedArtifacts ?? []).map(a => a.content.trim().toLowerCase()))
    const mergedArtifacts = [
      ...(target.extractedArtifacts ?? []),
      ...(source.extractedArtifacts ?? []).filter(a => !existingArtKeys.has(a.content.trim().toLowerCase())),
    ].slice(0, 15)
    const mergeNote = `\n\n> 🔄 [${nowIso().slice(0, 10)}] 自动融合增量来源：《${source.title}》${source.sourceUrl ? ` (${source.sourceUrl})` : ''}`
    const nextUserNotes = `${target.userNotes || ''}${mergeNote}`.trim()
    const ts = nowIso()
    this.db.prepare(`
      UPDATE videos SET
        key_points_json = ?,
        applicable_scenarios_json = ?,
        actionable_steps_json = ?,
        pitfalls_json = ?,
        artifacts_json = ?,
        user_notes = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      JSON.stringify(mergedKeyPoints),
      JSON.stringify(mergedScenarios),
      JSON.stringify(mergedSteps),
      JSON.stringify(mergedPitfalls),
      JSON.stringify(mergedArtifacts),
      nextUserNotes,
      ts,
      targetVideoId,
    )
    const mergedTags = [...new Set([...(target.tags ?? []), ...(source.tags ?? [])])].slice(0, 10)
    if (mergedTags.length > 0) this.replaceVideoTags(targetVideoId, mergedTags)
    this.reindexVideoFts(targetVideoId)
    return this.getVideoById(targetVideoId)
  }

  purgeArchivedVideos(): { deletedCount: number } {
    const rows = this.db.prepare(`SELECT id FROM videos WHERE library_status = 'archived'`).all() as Array<{ id: string }>
    let deletedCount = 0
    for (const r of rows) {
      if (this.deleteVideo(r.id)) deletedCount++
    }
    return { deletedCount }
  }

  async hybridSearch(req: SearchRequest, embeddingProvider?: EmbeddingProvider): Promise<SearchHit[]> {
    const limit = Math.min(Math.max(req.limit ?? 20, 1), 100)
    const filtered = this.listVideos({
      platform: req.platform,
      accountId: req.accountId,
      categoryId: req.categoryId,
      tag: req.tag,
      entityId: req.entityId,
      topicId: req.topicId,
      keepVideoOnly: req.keepVideoOnly,
      libraryStatus: req.libraryStatus ?? 'verified',
      limit: 5000,
    })

    const query = req.query?.trim() ?? ''
    if (!query) {
      return filtered.slice(0, limit).map(video => ({
        video,
        score: 1,
        ftsRank: null,
        vectorRank: null,
        matchedSnippet: video.summary || video.title,
        entities: this.getEntitiesForVideo(video.id),
      }))
    }

    const candidateMap = new Map(filtered.map(v => [v.id, v]))
    const candidateIds = new Set(candidateMap.keys())
    if (candidateIds.size === 0) return []

    const mode = req.mode ?? 'hybrid'
    const ftsRanks = new Map<string, { rank: number; snippet: string }>()
    const vecRanks = new Map<string, { rank: number; similarity: number }>()

    if (mode === 'hybrid' || mode === 'fts') {
      const ftsQuery = buildFtsQuery(query)
      if (ftsQuery) {
        try {
          const rows = this.db.prepare(`
            SELECT video_id, bm25(videos_fts) AS bm25_score,
                   snippet(videos_fts, 2, '[', ']', '...', 18) AS snip
            FROM videos_fts
            WHERE videos_fts MATCH ?
            ORDER BY bm25_score ASC
            LIMIT 200
          `).all(ftsQuery) as Array<{ video_id: string; bm25_score: number; snip: string }>

          let rank = 1
          for (const row of rows) {
            if (!candidateIds.has(row.video_id)) continue
            ftsRanks.set(row.video_id, { rank, snippet: row.snip || '' })
            rank++
          }
        } catch {
          /* fallback substring match below */
        }
      }

      // Chinese/multi-token substring fallback when unicode61 token boundaries miss CJK phrases
      if (ftsRanks.size === 0) {
        const tokens = query.toLowerCase().split(/[\s,，。；;、/|]+/).filter(Boolean)
        let rank = 1
        for (const v of filtered) {
          const hay = `${v.title} ${v.summary} ${v.transcript} ${v.description} ${(v.tags ?? []).join(' ')}`.toLowerCase()
          if (tokens.length > 0 && tokens.every(t => hay.includes(t))) {
            ftsRanks.set(v.id, { rank, snippet: v.summary || v.title })
            rank++
          }
        }
      }
    }

    if ((mode === 'hybrid' || mode === 'vector') && embeddingProvider) {
      const qVec = await embeddingProvider.embed(query)
      const vecRows = this.dbWrap.searchByVector(qVec, 200, candidateIds)
      let rank = 1
      for (const row of vecRows) {
        if (row.similarity <= 0) continue
        vecRanks.set(row.videoId, { rank, similarity: row.similarity })
        rank++
      }
    }

    const rrfK = 60
    const allIds = new Set<string>([...ftsRanks.keys(), ...vecRanks.keys()])
    const hits: SearchHit[] = []

    for (const videoId of allIds) {
      const video = candidateMap.get(videoId)
      if (!video) continue
      const fts = ftsRanks.get(videoId)
      const vec = vecRanks.get(videoId)
      const score =
        (fts ? 1.0 / (rrfK + fts.rank) : 0)
        + (vec ? 1.0 / (rrfK + vec.rank) : 0)

      hits.push({
        video,
        score,
        ftsRank: fts?.rank ?? null,
        vectorRank: vec?.rank ?? null,
        matchedSnippet: fts?.snippet || video.summary || video.title,
        entities: this.getEntitiesForVideo(videoId),
      })
    }

    hits.sort((a, b) => b.score - a.score)
    return hits.slice(0, limit)
  }

  getStats(): {
    accounts: number
    videos: number
    analyzedVideos: number
    entities: number
    githubRepos: number
    edges: number
    tags: number
    sqliteVecLoaded: boolean
  } {
    const count = (sql: string) => Number((this.db.prepare(sql).get() as { c: number }).c)
    return {
      accounts: count('SELECT COUNT(*) AS c FROM accounts'),
      videos: count('SELECT COUNT(*) AS c FROM videos'),
      analyzedVideos: count("SELECT COUNT(*) AS c FROM videos WHERE status = 'analyzed'"),
      entities: count('SELECT COUNT(*) AS c FROM entities'),
      githubRepos: count("SELECT COUNT(*) AS c FROM entities WHERE kind = 'github_repo'"),
      edges: count('SELECT COUNT(*) AS c FROM graph_edges'),
      tags: count('SELECT COUNT(*) AS c FROM tags'),
      sqliteVecLoaded: this.dbWrap.sqliteVecLoaded,
    }
  }

  private mapTopicRow(row: Record<string, unknown>, includeLearningStats = false): TopicRecord {
    const kindRaw = String(row.kind ?? 'product')
    const kind: TopicKind = (kindRaw === 'product' || kindRaw === 'industry' || kindRaw === 'tech' || kindRaw === 'learning')
      ? kindRaw
      : 'product'
    const id = String(row.id)
    const record: TopicRecord = {
      id,
      name: String(row.name),
      description: String(row.description ?? ''),
      kind,
      goal: String(row.goal ?? ''),
      autoExpand: Number(row.auto_expand ?? 0) === 1,
      lastExpandedAt: row.last_expanded_at ? String(row.last_expanded_at) : null,
      breadthRadar: row.breadth_radar_json ? safeJsonParse<TopicBreadthRadar | null>(String(row.breadth_radar_json), null) : null,
      researchedTopics: safeJsonParse<string[]>(String(row.researched_topics_json ?? '[]'), []),
      mindmap: row.mindmap_json ? safeJsonParse<MindMapNode | null>(String(row.mindmap_json), null) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      videoCount: row.video_count !== undefined ? Number(row.video_count ?? 0) : undefined,
      docCount: row.doc_count !== undefined ? Number(row.doc_count ?? 0) : undefined,
    }
    if (includeLearningStats && kind === 'learning') {
      record.learningStats = this.getLearningOverviewStats(id)
    }
    return record
  }

  upsertTopic(input: {
    id?: string
    name: string
    description?: string
    kind?: TopicKind
    goal?: string
    autoExpand?: boolean
  }): TopicRecord {
    const name = input.name.trim()
    const kind: TopicKind = input.kind ?? 'product'
    const id = input.id?.trim() || `topic-${slugify(name)}-${crypto.createHash('sha1').update(`${kind}:${name}`).digest('hex').slice(0, 6)}`
    const now = nowIso()
    const existingById = input.id?.trim()
      ? (this.db.prepare('SELECT id, kind FROM topics WHERE id = ?').get(input.id.trim()) as { id: string; kind: string } | undefined)
      : undefined
    const existingByName = !existingById
      ? (this.db.prepare('SELECT id, kind FROM topics WHERE name = ?').get(name) as { id: string; kind: string } | undefined)
      : undefined
    const targetId = existingById?.id ?? existingByName?.id ?? id
    const resolvedKind = input.kind ?? ((existingById?.kind ?? existingByName?.kind ?? 'product') as TopicKind)
    this.db.prepare(`
      INSERT INTO topics (id, name, description, kind, goal, auto_expand, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = COALESCE(NULLIF(excluded.description, ''), topics.description),
        kind = excluded.kind,
        goal = COALESCE(NULLIF(excluded.goal, ''), topics.goal),
        auto_expand = excluded.auto_expand,
        updated_at = excluded.updated_at
    `).run(
      targetId,
      name,
      input.description?.trim() ?? '',
      resolvedKind,
      input.goal?.trim() ?? '',
      input.autoExpand ? 1 : 0,
      now,
      now,
    )
    return this.getTopicById(targetId)!
  }

  updateTopic(id: string, patch: {
    name?: string
    description?: string
    kind?: TopicKind
    goal?: string
    autoExpand?: boolean
    lastExpandedAt?: string | null
    breadthRadar?: TopicBreadthRadar | null
    researchedTopics?: string[]
    mindmap?: MindMapNode | null
  }): TopicRecord | null {
    const existing = this.getTopicById(id)
    if (!existing) return null
    const now = nowIso()
    this.db.prepare(`
      UPDATE topics SET
        name = ?,
        description = ?,
        kind = ?,
        goal = ?,
        auto_expand = ?,
        last_expanded_at = ?,
        breadth_radar_json = ?,
        researched_topics_json = ?,
        mindmap_json = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      patch.name !== undefined ? patch.name.trim() || existing.name : existing.name,
      patch.description !== undefined ? patch.description.trim() : existing.description,
      patch.kind !== undefined ? patch.kind : existing.kind,
      patch.goal !== undefined ? patch.goal.trim() : existing.goal,
      patch.autoExpand !== undefined ? (patch.autoExpand ? 1 : 0) : (existing.autoExpand ? 1 : 0),
      patch.lastExpandedAt !== undefined ? patch.lastExpandedAt : existing.lastExpandedAt,
      patch.breadthRadar !== undefined ? (patch.breadthRadar ? JSON.stringify(patch.breadthRadar) : null) : (existing.breadthRadar ? JSON.stringify(existing.breadthRadar) : null),
      JSON.stringify(patch.researchedTopics !== undefined ? patch.researchedTopics : existing.researchedTopics),
      patch.mindmap !== undefined ? (patch.mindmap ? JSON.stringify(patch.mindmap) : null) : (existing.mindmap ? JSON.stringify(existing.mindmap) : null),
      now,
      id,
    )
    return this.getTopicById(id)
  }

  getTopicById(id: string): TopicRecord | null {
    const row = this.db.prepare(`
      SELECT t.*,
        (SELECT COUNT(*) FROM topic_videos tv WHERE tv.topic_id = t.id) AS video_count,
        (SELECT COUNT(*) FROM topic_documents td WHERE td.topic_id = t.id) AS doc_count
      FROM topics t
      WHERE t.id = ?
    `).get(id) as Record<string, unknown> | undefined
    if (!row) return null
    return this.mapTopicRow(row, true)
  }

  listTopics(filter?: { kind?: TopicKind | 'topic' | 'all' }): TopicRecord[] {
    const kind = filter?.kind
    let where = ''
    const params: string[] = []
    if (kind === 'topic') {
      where = `WHERE t.kind != 'learning'`
    } else if (kind && kind !== 'all') {
      where = `WHERE t.kind = ?`
      params.push(kind)
    }
    const rows = this.db.prepare(`
      SELECT t.*,
        (SELECT COUNT(*) FROM topic_videos tv WHERE tv.topic_id = t.id) AS video_count,
        (SELECT COUNT(*) FROM topic_documents td WHERE td.topic_id = t.id) AS doc_count
      FROM topics t
      ${where}
      ORDER BY t.updated_at DESC
    `).all(...params) as Array<Record<string, unknown>>
    return rows.map(row => this.mapTopicRow(row, true))
  }

  deleteTopic(id: string): boolean {
    const res = this.db.prepare('DELETE FROM topics WHERE id = ?').run(id)
    return Number(res.changes ?? 0) > 0
  }

  purgeEmptyTopics(kind?: TopicKind | 'topic'): number {
    const cond = kind === 'topic'
      ? `AND t.kind != 'learning'`
      : kind
        ? `AND t.kind = '${kind.replace(/[^a-z]/g, '')}'`
        : ''
    const res = this.db.prepare(`
      DELETE FROM topics
      WHERE id IN (
        SELECT t.id FROM topics t
        WHERE NOT EXISTS (SELECT 1 FROM topic_videos tv WHERE tv.topic_id = t.id)
          AND NOT EXISTS (SELECT 1 FROM topic_documents td WHERE td.topic_id = t.id)
          AND NOT EXISTS (SELECT 1 FROM learning_plans lp WHERE lp.topic_id = t.id)
          ${cond}
      )
    `).run()
    return Number(res.changes ?? 0)
  }

  addVideoToTopic(topicId: string, videoId: string, note = ''): void {
    this.db.prepare(`
      INSERT INTO topic_videos (topic_id, video_id, sort_order, note)
      VALUES (?, ?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM topic_videos WHERE topic_id = ?), ?)
      ON CONFLICT(topic_id, video_id) DO UPDATE SET note = COALESCE(NULLIF(excluded.note, ''), topic_videos.note)
    `).run(topicId, videoId, topicId, note)
    this.db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(nowIso(), topicId)
  }

  batchUpdateTopicVideos(topicId: string, addVideoIds: string[], removeVideoIds: string[]): void {
    for (const vid of removeVideoIds) {
      if (vid) this.db.prepare('DELETE FROM topic_videos WHERE topic_id = ? AND video_id = ?').run(topicId, vid)
    }
    for (const vid of addVideoIds) {
      if (vid) this.addVideoToTopic(topicId, vid)
    }
    this.db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(nowIso(), topicId)
  }

  removeVideoFromTopic(topicId: string, videoId: string): void {
    this.db.prepare('DELETE FROM topic_videos WHERE topic_id = ? AND video_id = ?').run(topicId, videoId)
    this.db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(nowIso(), topicId)
  }

  getTopicVideos(topicId: string): VideoRecord[] {
    const rows = this.db.prepare(`
      SELECT v.*, a.name AS account_name, c.name AS category_name
      FROM videos v
      JOIN accounts a ON a.id = v.account_id
      JOIN categories c ON c.id = v.category_id
      JOIN topic_videos tv ON tv.video_id = v.id
      WHERE tv.topic_id = ?
      ORDER BY tv.sort_order ASC, v.updated_at DESC
    `).all(topicId) as Array<Record<string, unknown>>
    return rows.map(r => this.attachTags(this.mapVideo(r)))
  }

  getTopicsForVideo(videoId: string): TopicRecord[] {
    const rows = this.db.prepare(`
      SELECT t.* FROM topics t
      JOIN topic_videos tv ON tv.topic_id = t.id
      WHERE tv.video_id = ?
      ORDER BY t.name ASC
    `).all(videoId) as Array<Record<string, unknown>>
    return rows.map(row => this.mapTopicRow(row, false))
  }

  getTopicGraphView(topicId: string): GraphView {
    const topic = this.getTopicById(topicId)
    if (!topic) return { nodes: [], edges: [] }
    const videos = this.getTopicVideos(topicId)
    const nodes = new Map<string, GraphView['nodes'][number]>()
    const edges: GraphEdgeRecord[] = []
    const seenEdge = new Set<string>()
    const now = nowIso()
    const pushEdge = (e: GraphEdgeRecord) => {
      const key = `${e.sourceType}:${e.sourceId}|${e.targetType}:${e.targetId}|${e.relation}`
      if (seenEdge.has(key)) return
      seenEdge.add(key)
      edges.push(e)
    }

    const topicNodeId = `category:${topic.id}`
    nodes.set(topicNodeId, {
      id: topicNodeId,
      nodeType: 'category',
      label: topic.name,
      meta: { topicId: topic.id, kind: topic.kind, goal: topic.goal, subLabel: topic.kind === 'learning' ? '学习课程' : '专题中心' },
    })

    const videoIdSet = new Set(videos.map(v => v.id))
    const entityIds = new Set<string>()

    for (const v of videos) {
      const vNodeId = `video:${v.id}`
      nodes.set(vNodeId, {
        id: vNodeId,
        nodeType: 'video',
        label: v.title,
        meta: { videoId: v.id, platform: v.platform, summary: v.summary.slice(0, 140), qualityScore: v.qualityScore },
      })
      pushEdge({
        id: `e-topic-${topic.id}-${v.id}`,
        sourceType: 'category',
        sourceId: topic.id,
        relation: 'COVERS',
        targetType: 'video',
        targetId: v.id,
        aspect: '',
        partOrder: null,
        note: '包含',
        weight: 1,
        createdAt: now,
      })

      const ents = this.getEntitiesForVideo(v.id)
      for (const { entity: ent } of ents) {
        entityIds.add(ent.id)
        const eNodeId = `entity:${ent.id}`
        if (!nodes.has(eNodeId)) {
          nodes.set(eNodeId, {
            id: eNodeId,
            nodeType: 'entity',
            label: ent.name,
            meta: {
              entityId: ent.id,
              kind: ent.kind,
              canonicalUrl: ent.canonicalUrl,
              repoFullName: ent.repoFullName,
              description: ent.description,
            },
          })
        }
        pushEdge({
          id: `e-v-ent-${v.id}-${ent.id}`,
          sourceType: 'video',
          sourceId: v.id,
          relation: 'COVERS',
          targetType: 'entity',
          targetId: ent.id,
          aspect: '',
          partOrder: null,
          note: '涉及',
          weight: 1,
          createdAt: now,
        })
      }
    }

    if (entityIds.size > 1) {
      const entRows = this.db.prepare(`
        SELECT id, source_type, source_id, target_type, target_id, relation, aspect, part_order, note, weight, created_at
        FROM graph_edges
        WHERE source_type = 'entity' AND target_type = 'entity'
      `).all() as Array<Record<string, unknown>>
      for (const r of entRows) {
        const sId = String(r.source_id)
        const dId = String(r.target_id)
        if (!entityIds.has(sId) || !entityIds.has(dId)) continue
        pushEdge({
          id: String(r.id),
          sourceType: 'entity',
          sourceId: sId,
          relation: String(r.relation) as GraphRelation,
          targetType: 'entity',
          targetId: dId,
          aspect: String(r.aspect ?? ''),
          partOrder: r.part_order != null ? Number(r.part_order) : null,
          note: String(r.note ?? ''),
          weight: Number(r.weight ?? 1),
          createdAt: String(r.created_at ?? now),
        })
      }
    }

    if (videoIdSet.size > 1) {
      const vRows = this.db.prepare(`
        SELECT id, source_id, target_id, relation, aspect, part_order, note, weight, created_at
        FROM graph_edges
        WHERE source_type = 'video' AND target_type = 'video'
      `).all() as Array<Record<string, unknown>>
      for (const r of vRows) {
        const sId = String(r.source_id)
        const dId = String(r.target_id)
        if (!videoIdSet.has(sId) || !videoIdSet.has(dId)) continue
        pushEdge({
          id: String(r.id),
          sourceType: 'video',
          sourceId: sId,
          relation: String(r.relation) as GraphRelation,
          targetType: 'video',
          targetId: dId,
          aspect: String(r.aspect ?? ''),
          partOrder: r.part_order != null ? Number(r.part_order) : null,
          note: String(r.note ?? ''),
          weight: Number(r.weight ?? 1),
          createdAt: String(r.created_at ?? now),
        })
      }
    }

    return { nodes: Array.from(nodes.values()), edges }
  }

  getTopicMindMap(topicId: string): MindMapNode | null {
    const topic = this.getTopicById(topicId)
    if (!topic) return null
    const videos = this.getTopicVideos(topicId)
    const children: MindMapNode[] = []

    if (topic.mindmap) {
      children.push({
        id: `mm-imported-${topic.id}`,
        label: `🧠 导入导图：${topic.mindmap.label}`,
        kind: 'topic',
        children: topic.mindmap.children ?? [],
      })
    }

    const byCat = new Map<string, VideoRecord[]>()
    for (const v of videos) {
      const catName = v.categoryName || '综合知识'
      const arr = byCat.get(catName) ?? []
      arr.push(v)
      byCat.set(catName, arr)
    }

    for (const [catName, list] of byCat.entries()) {
      children.push({
        id: `mm-cat-${slugify(catName)}-${children.length}`,
        label: `${catName} (${list.length})`,
        kind: 'category',
        children: list.map(v => ({
          id: `mm-v-${v.id}`,
          label: v.title,
          kind: 'video' as const,
          meta: { videoId: v.id },
          children: (v.keyPoints ?? []).slice(0, 4).map((kp, idx) => ({
            id: `mm-kp-${v.id}-${idx}`,
            label: kp.length > 48 ? `${kp.slice(0, 47)}…` : kp,
            kind: 'point' as const,
            children: [],
          })),
        })),
      })
    }

    if (topic.breadthRadar && topic.breadthRadar.gaps.length > 0) {
      children.push({
        id: `mm-gaps-${topic.id}`,
        label: `🔭 待补齐知识盲区 (${topic.breadthRadar.gaps.length})`,
        kind: 'category',
        children: topic.breadthRadar.gaps.map((g, i) => ({
          id: `mm-gap-${topic.id}-${i}`,
          label: `[${g.priority.toUpperCase()}] ${g.title}`,
          kind: 'point' as const,
          children: [],
        })),
      })
    }

    return {
      id: `mm-topic-${topic.id}`,
      label: topic.name,
      kind: 'root',
      children,
    }
  }

  // ==================== Topic Documents ====================

  listTopicDocuments(topicId: string): TopicDocumentRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM topic_documents WHERE topic_id = ? ORDER BY updated_at DESC
    `).all(topicId) as Array<Record<string, unknown>>
    return rows.map(r => ({
      id: String(r.id),
      topicId: String(r.topic_id),
      docKind: (String(r.doc_kind || 'analysis') as TopicDocumentKind),
      title: String(r.title),
      markdownContent: String(r.markdown_content ?? ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }))
  }

  getTopicDocumentById(docId: string): TopicDocumentRecord | null {
    const r = this.db.prepare('SELECT * FROM topic_documents WHERE id = ?').get(docId) as Record<string, unknown> | undefined
    if (!r) return null
    return {
      id: String(r.id),
      topicId: String(r.topic_id),
      docKind: (String(r.doc_kind || 'analysis') as TopicDocumentKind),
      title: String(r.title),
      markdownContent: String(r.markdown_content ?? ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }
  }

  createTopicDocument(input: {
    topicId: string
    docKind: TopicDocumentKind
    title: string
    markdownContent: string
  }): TopicDocumentRecord {
    const id = `tdoc-${crypto.randomBytes(6).toString('hex')}`
    const now = nowIso()
    this.db.prepare(`
      INSERT INTO topic_documents (id, topic_id, doc_kind, title, markdown_content, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.topicId, input.docKind, input.title.trim(), input.markdownContent, now, now)
    this.db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(now, input.topicId)
    return this.getTopicDocumentById(id)!
  }

  updateTopicDocument(docId: string, patch: { title?: string; markdownContent?: string }): TopicDocumentRecord | null {
    const existing = this.getTopicDocumentById(docId)
    if (!existing) return null
    const now = nowIso()
    this.db.prepare(`
      UPDATE topic_documents SET title = ?, markdown_content = ?, updated_at = ? WHERE id = ?
    `).run(
      patch.title !== undefined ? patch.title.trim() || existing.title : existing.title,
      patch.markdownContent !== undefined ? patch.markdownContent : existing.markdownContent,
      now,
      docId,
    )
    this.db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(now, existing.topicId)
    return this.getTopicDocumentById(docId)
  }

  deleteTopicDocument(docId: string): boolean {
    const res = this.db.prepare('DELETE FROM topic_documents WHERE id = ?').run(docId)
    return Number(res.changes ?? 0) > 0
  }

  searchTopicDocuments(query: string, limit = 2): Array<{
    id: string
    topicId: string
    topicName: string
    docKind: TopicDocumentKind
    title: string
    excerpt: string
  }> {
    const qLower = query.trim().toLowerCase()
    if (!qLower) return []
    const tokens = qLower.split(/\s+/).filter(t => t.length >= 2)
    const rows = this.db.prepare(`
      SELECT td.*, t.name AS topic_name
      FROM topic_documents td
      JOIN topics t ON t.id = td.topic_id
      ORDER BY td.updated_at DESC
      LIMIT 40
    `).all() as Array<Record<string, unknown>>
    const matched: Array<{
      id: string
      topicId: string
      topicName: string
      docKind: TopicDocumentKind
      title: string
      excerpt: string
    }> = []
    for (const r of rows) {
      const hay = `${String(r.topic_name ?? '')} ${String(r.title ?? '')} ${String(r.markdown_content ?? '').slice(0, 600)}`.toLowerCase()
      const hit = tokens.some(tok => hay.includes(tok)) || (qLower.length >= 2 && hay.includes(qLower.slice(0, 6)))
      if (!hit) continue
      matched.push({
        id: String(r.id),
        topicId: String(r.topic_id),
        topicName: String(r.topic_name ?? ''),
        docKind: String(r.doc_kind || 'analysis') as TopicDocumentKind,
        title: String(r.title),
        excerpt: String(r.markdown_content ?? '').replace(/^#.*$/gm, '').trim().slice(0, 150),
      })
      if (matched.length >= limit) break
    }
    return matched
  }

  // ==================== Learning Plans & Exams ====================

  getLearningPlan(topicId: string): LearningPlanRecord | null {
    const row = this.db.prepare('SELECT * FROM learning_plans WHERE topic_id = ?').get(topicId) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      topicId: String(row.topic_id),
      targetDays: Number(row.target_days ?? 7),
      dailyMinutes: Number(row.daily_minutes ?? 30),
      goal: String(row.goal ?? ''),
      steps: safeJsonParse<LearningPlanStep[]>(String(row.steps_json ?? '[]'), []),
      updatedAt: String(row.updated_at),
    }
  }

  upsertLearningPlan(plan: Omit<LearningPlanRecord, 'updatedAt'>): LearningPlanRecord {
    const now = nowIso()
    this.db.prepare(`
      INSERT INTO learning_plans (topic_id, target_days, daily_minutes, goal, steps_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(topic_id) DO UPDATE SET
        target_days = excluded.target_days,
        daily_minutes = excluded.daily_minutes,
        goal = excluded.goal,
        steps_json = excluded.steps_json,
        updated_at = excluded.updated_at
    `).run(plan.topicId, plan.targetDays, plan.dailyMinutes, plan.goal, JSON.stringify(plan.steps), now)
    this.db.prepare('UPDATE topics SET updated_at = ? WHERE id = ?').run(now, plan.topicId)
    return this.getLearningPlan(plan.topicId)!
  }

  toggleLearningPlanStep(topicId: string, stepId: string, completed: boolean): LearningPlanRecord | null {
    const plan = this.getLearningPlan(topicId)
    if (!plan) return null
    const now = nowIso()
    const nextSteps = plan.steps.map(s => (
      s.id === stepId
        ? { ...s, completed, completedAt: completed ? now : null }
        : s
    ))
    return this.upsertLearningPlan({ ...plan, steps: nextSteps })
  }

  listActiveLearningTodayTasks(limit = 3): Array<{
    topicId: string
    topicName: string
    stepId: string
    phase: string
    title: string
    estimatedMinutes: number
    progressPct: number
  }> {
    const rows = this.db.prepare(`
      SELECT lp.*, t.name AS topic_name
      FROM learning_plans lp
      JOIN topics t ON t.id = lp.topic_id
      WHERE t.kind = 'learning'
      ORDER BY lp.updated_at DESC
    `).all() as Array<Record<string, unknown>>
    const tasks: Array<{
      topicId: string
      topicName: string
      stepId: string
      phase: string
      title: string
      estimatedMinutes: number
      progressPct: number
    }> = []
    for (const r of rows) {
      const steps = safeJsonParse<LearningPlanStep[]>(String(r.steps_json ?? '[]'), [])
      if (steps.length === 0) continue
      const nextStep = steps.find(s => !s.completed)
      if (!nextStep) continue
      const done = steps.filter(s => s.completed).length
      tasks.push({
        topicId: String(r.topic_id),
        topicName: String(r.topic_name ?? ''),
        stepId: nextStep.id,
        phase: nextStep.phase,
        title: nextStep.title,
        estimatedMinutes: nextStep.estimatedMinutes,
        progressPct: Math.round((done / steps.length) * 100),
      })
      if (tasks.length >= limit) break
    }
    return tasks
  }

  private mapLearningExamRow(row: Record<string, unknown>): LearningExamRecord {
    return {
      id: String(row.id),
      topicId: String(row.topic_id),
      title: String(row.title),
      difficulty: String(row.difficulty || 'intermediate') as ExamDifficulty,
      scopeLabel: String(row.scope_label || '全课程'),
      questions: safeJsonParse<LearningExamQuestion[]>(String(row.questions_json ?? '[]'), []),
      answers: safeJsonParse<Record<string, string>>(String(row.answers_json ?? '{}'), {}),
      grading: safeJsonParse<LearningExamGradingItem[]>(String(row.grading_json ?? '[]'), []),
      weakPoints: safeJsonParse<string[]>(String(row.weak_points_json ?? '[]'), []),
      score: Number(row.score ?? 0),
      maxScore: Number(row.max_score ?? 100),
      status: String(row.status) === 'graded' ? 'graded' : 'pending',
      createdAt: String(row.created_at),
      gradedAt: row.graded_at ? String(row.graded_at) : null,
    }
  }

  listLearningExams(topicId: string): LearningExamRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM learning_exams WHERE topic_id = ? ORDER BY created_at DESC
    `).all(topicId) as Array<Record<string, unknown>>
    return rows.map(r => this.mapLearningExamRow(r))
  }

  getLearningExamById(examId: string): LearningExamRecord | null {
    const row = this.db.prepare('SELECT * FROM learning_exams WHERE id = ?').get(examId) as Record<string, unknown> | undefined
    return row ? this.mapLearningExamRow(row) : null
  }

  createLearningExam(input: {
    topicId: string
    title: string
    difficulty: ExamDifficulty
    scopeLabel: string
    questions: LearningExamQuestion[]
  }): LearningExamRecord {
    const id = `exam-${crypto.randomBytes(6).toString('hex')}`
    const now = nowIso()
    const maxScore = input.questions.reduce((acc, q) => acc + (q.points || 10), 0)
    this.db.prepare(`
      INSERT INTO learning_exams (id, topic_id, title, difficulty, scope_label, questions_json, answers_json, grading_json, weak_points_json, score, max_score, status, created_at, graded_at)
      VALUES (?, ?, ?, ?, ?, ?, '{}', '[]', '[]', 0, ?, 'pending', ?, NULL)
    `).run(id, input.topicId, input.title, input.difficulty, input.scopeLabel, JSON.stringify(input.questions), maxScore, now)
    return this.getLearningExamById(id)!
  }

  updateLearningExamGrading(
    examId: string,
    answers: Record<string, string>,
    grading: LearningExamGradingItem[],
    score: number,
    maxScore: number,
    weakPoints: string[],
  ): LearningExamRecord | null {
    const now = nowIso()
    this.db.prepare(`
      UPDATE learning_exams
      SET answers_json = ?, grading_json = ?, score = ?, max_score = ?, weak_points_json = ?, status = 'graded', graded_at = ?
      WHERE id = ?
    `).run(JSON.stringify(answers), JSON.stringify(grading), score, maxScore, JSON.stringify(weakPoints), now, examId)
    return this.getLearningExamById(examId)
  }

  listWrongQuestions(topicId: string): LearningWrongQuestion[] {
    const exams = this.listLearningExams(topicId).filter(e => e.status === 'graded')
    const result: LearningWrongQuestion[] = []
    for (const exam of exams) {
      const qMap = new Map(exam.questions.map(q => [q.id, q]))
      for (const g of exam.grading) {
        if (g.correct) continue
        const q = qMap.get(g.questionId)
        if (!q) continue
        const sourceVideo = q.sourceVideoId ? this.getVideoById(q.sourceVideoId) : null
        result.push({
          examId: exam.id,
          examTitle: exam.title,
          questionId: q.id,
          type: q.type,
          prompt: q.prompt,
          options: q.options,
          userAnswer: g.userAnswer,
          correctAnswer: q.correctAnswer,
          explanation: q.explanation,
          feedback: g.feedback,
          knowledgePoint: q.knowledgePoint,
          sourceVideoId: q.sourceVideoId ?? null,
          sourceVideoTitle: sourceVideo?.title ?? null,
          score: g.score,
          maxScore: g.maxScore,
          mastered: Boolean(g.mastered),
          gradedAt: exam.gradedAt ?? exam.createdAt,
        })
      }
    }
    return result
  }

  markWrongQuestionMastered(examId: string, questionId: string, mastered: boolean): LearningExamRecord | null {
    const exam = this.getLearningExamById(examId)
    if (!exam) return null
    const nextGrading = exam.grading.map(g => (
      g.questionId === questionId ? { ...g, mastered } : g
    ))
    this.db.prepare('UPDATE learning_exams SET grading_json = ? WHERE id = ?').run(JSON.stringify(nextGrading), examId)
    return this.getLearningExamById(examId)
  }

  getLearningOverviewStats(topicId: string): LearningOverviewStats {
    const plan = this.getLearningPlan(topicId)
    const totalSteps = plan?.steps.length ?? 0
    const completedSteps = plan?.steps.filter(s => s.completed).length ?? 0
    const progressPct = totalSteps > 0 ? Math.round((completedSteps / totalSteps) * 100) : 0
    const exams = this.listLearningExams(topicId).filter(e => e.status === 'graded')
    const pcts = exams.map(e => (e.maxScore > 0 ? Math.round((e.score / e.maxScore) * 100) : 0))
    const latestScorePct = pcts.length > 0 ? pcts[0]! : null
    const avgScorePct = pcts.length > 0 ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) : null
    const unmasteredWrongCount = this.listWrongQuestions(topicId).filter(w => !w.mastered).length
    return { totalSteps, completedSteps, progressPct, examCount: exams.length, latestScorePct, avgScorePct, unmasteredWrongCount }
  }

  searchLearningHints(query: string, limit = 2): Array<{
    kind: 'wrong-question' | 'learning-step'
    topicId: string
    topicName: string
    title: string
    detail: string
  }> {
    const qLower = query.trim().toLowerCase()
    if (!qLower) return []
    const tokens = qLower.split(/\s+/).filter(t => t.length >= 2)
    const hits: Array<{
      kind: 'wrong-question' | 'learning-step'
      topicId: string
      topicName: string
      title: string
      detail: string
    }> = []
    const courses = this.listTopics({ kind: 'learning' })
    for (const c of courses) {
      const wrongs = this.listWrongQuestions(c.id).filter(w => !w.mastered)
      for (const w of wrongs) {
        const hay = `${c.name} ${w.knowledgePoint} ${w.prompt}`.toLowerCase()
        if (tokens.some(t => hay.includes(t)) || hay.includes(qLower.slice(0, 6))) {
          hits.push({
            kind: 'wrong-question',
            topicId: c.id,
            topicName: c.name,
            title: `错题回看：${w.knowledgePoint}`,
            detail: w.prompt.slice(0, 120),
          })
          if (hits.length >= limit) return hits
        }
      }
      const plan = this.getLearningPlan(c.id)
      const nextStep = plan?.steps.find(s => !s.completed)
      if (nextStep) {
        const hay = `${c.name} ${nextStep.phase} ${nextStep.title} ${nextStep.objective}`.toLowerCase()
        if (tokens.some(t => hay.includes(t)) || hay.includes(qLower.slice(0, 6))) {
          hits.push({
            kind: 'learning-step',
            topicId: c.id,
            topicName: c.name,
            title: `待学任务：${nextStep.title}`,
            detail: `${nextStep.phase} · 预计 ${nextStep.estimatedMinutes} 分钟`,
          })
          if (hits.length >= limit) return hits
        }
      }
    }
    return hits
  }

  getSetting<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value_json FROM kv_settings WHERE key = ?').get(key) as { value_json: string } | undefined
    if (!row) return null
    try {
      return JSON.parse(row.value_json) as T
    } catch {
      return null
    }
  }

  setSetting(key: string, value: unknown): void {
    this.db.prepare(`
      INSERT INTO kv_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `).run(key, JSON.stringify(value), nowIso())
  }

  private attachTags(video: VideoRecord): VideoRecord {
    const rows = this.db.prepare(`
      SELECT t.name FROM tags t
      JOIN video_tags vt ON vt.tag_id = t.id
      WHERE vt.video_id = ?
      ORDER BY t.name ASC
    `).all(video.id) as Array<{ name: string }>
    video.tags = rows.map(r => r.name)
    return video
  }

  private mapAccount(r: Record<string, unknown>): AccountRecord {
    return {
      id: String(r.id),
      platform: r.platform as Platform,
      externalId: String(r.external_id),
      name: String(r.name),
      bio: String(r.bio ?? ''),
      profileUrl: String(r.profile_url ?? ''),
      avatarUrl: String(r.avatar_url ?? ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }
  }

  private mapCategory(r: Record<string, unknown>): CategoryRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      keepVideoByDefault: Number(r.keep_video_by_default) === 1,
    }
  }

  private mapVideo(r: Record<string, unknown>): VideoRecord {
    return {
      id: String(r.id),
      platform: r.platform as Platform,
      externalVideoId: String(r.external_video_id),
      accountId: String(r.account_id),
      categoryId: String(r.category_id),
      title: String(r.title),
      description: String(r.description ?? ''),
      pinnedComments: String(r.pinned_comments ?? ''),
      sourceUrl: String(r.source_url),
      publishedAt: String(r.published_at ?? ''),
      durationSec: Number(r.duration_sec ?? 0),
      captureMode: r.capture_mode as CaptureMode,
      analysisMode: (r.analysis_mode as AnalysisMode | undefined) || 'audio-visual',
      transcript: String(r.transcript ?? ''),
      summary: String(r.summary ?? ''),
      keyPoints: safeJsonArray<string>(r.key_points_json),
      chapters: safeJsonArray<VideoChapter>(r.chapters_json),
      enrichments: safeJsonArray<VideoEnrichment>(r.enrichments_json),
      userNotes: String(r.user_notes ?? ''),
      keyframes: safeJsonArray<string>(r.keyframes_json),
      localVideoPath: r.local_video_path ? String(r.local_video_path) : null,
      keepVideo: Number(r.keep_video) === 1,
      status: r.status as VideoStatus,
      libraryStatus: ((r.library_status as LibraryStatus | undefined) || 'verified'),
      qualityScore: r.quality_score !== undefined && r.quality_score !== null ? Number(r.quality_score) : 3.5,
      valueTier: ((r.value_tier as ValueTier | undefined) || 'L2'),
      noveltyStatus: ((r.novelty_status as NoveltyStatus | undefined) || 'new'),
      similarVideoId: r.similar_video_id ? String(r.similar_video_id) : null,
      curationNote: String(r.curation_note ?? ''),
      applicableScenarios: safeJsonArray<string>(r.applicable_scenarios_json),
      actionableSteps: safeJsonArray<string>(r.actionable_steps_json),
      pitfalls: safeJsonArray<string>(r.pitfalls_json),
      extractedArtifacts: safeJsonArray<ExtractedArtifact>(r.artifacts_json),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      accountName: r.account_name ? String(r.account_name) : undefined,
      categoryName: r.category_name ? String(r.category_name) : undefined,
    }
  }

  private mapEntity(r: Record<string, unknown>): EntityRecord {
    const kind = r.kind as EntityKind
    const repoFullName = r.repo_full_name ? String(r.repo_full_name) : null
    const rawUrl = String(r.canonical_url ?? '')
    const canonicalUrl = rawUrl || (kind === 'github_repo' && repoFullName ? `https://github.com/${repoFullName}` : '')
    return {
      id: String(r.id),
      kind,
      name: String(r.name),
      canonicalUrl,
      repoFullName,
      description: String(r.description ?? ''),
      language: String(r.language ?? ''),
      stars: r.stars === null || r.stars === undefined ? null : Number(r.stars),
      topics: safeJsonArray<string>(r.topics_json),
      enrichedAt: r.enriched_at ? String(r.enriched_at) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }
  }

  private mapEdge(r: Record<string, unknown>): GraphEdgeRecord {
    return {
      id: String(r.id),
      sourceType: r.source_type as GraphNodeType,
      sourceId: String(r.source_id),
      relation: r.relation as GraphRelation,
      targetType: r.target_type as GraphNodeType,
      targetId: String(r.target_id),
      aspect: String(r.aspect ?? ''),
      partOrder: r.part_order === null || r.part_order === undefined ? null : Number(r.part_order),
      note: String(r.note ?? ''),
      weight: Number(r.weight ?? 1),
      createdAt: String(r.created_at),
    }
  }
}
