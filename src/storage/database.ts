import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_CATEGORIES } from '../shared/config.ts'

export interface VectorSearchRow {
  videoId: string
  similarity: number
}

export class VideoKbDatabase {
  readonly dbPath: string
  readonly db: DatabaseSync
  readonly sqliteVecLoaded: boolean

  constructor(dbPath: string, sqliteVecExtensionPath?: string) {
    this.dbPath = dbPath
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath, { allowExtension: Boolean(sqliteVecExtensionPath) })
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')

    let vecLoaded = false
    if (sqliteVecExtensionPath && fs.existsSync(sqliteVecExtensionPath)) {
      try {
        this.db.loadExtension(sqliteVecExtensionPath)
        vecLoaded = true
      } catch {
        vecLoaded = false
      }
    }
    this.sqliteVecLoaded = vecLoaded
    this.initSchema()
    this.seedDefaultCategories()
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        external_id TEXT NOT NULL,
        name TEXT NOT NULL,
        bio TEXT NOT NULL DEFAULT '',
        profile_url TEXT NOT NULL DEFAULT '',
        avatar_url TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(platform, external_id)
      );

      CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        keep_video_by_default INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS videos (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        external_video_id TEXT NOT NULL,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        category_id TEXT NOT NULL REFERENCES categories(id),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        pinned_comments TEXT NOT NULL DEFAULT '',
        source_url TEXT NOT NULL,
        published_at TEXT NOT NULL DEFAULT '',
        duration_sec INTEGER NOT NULL DEFAULT 0,
        capture_mode TEXT NOT NULL,
        analysis_mode TEXT NOT NULL DEFAULT 'audio-visual',
        transcript TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        key_points_json TEXT NOT NULL DEFAULT '[]',
        chapters_json TEXT NOT NULL DEFAULT '[]',
        enrichments_json TEXT NOT NULL DEFAULT '[]',
        user_notes TEXT NOT NULL DEFAULT '',
        keyframes_json TEXT NOT NULL DEFAULT '[]',
        local_video_path TEXT,
        keep_video INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'collected',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(platform, external_video_id)
      );

      CREATE INDEX IF NOT EXISTS idx_videos_account ON videos(account_id);
      CREATE INDEX IF NOT EXISTS idx_videos_category ON videos(category_id);
      CREATE INDEX IF NOT EXISTS idx_videos_platform ON videos(platform);

      CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE
      );

      CREATE TABLE IF NOT EXISTS video_tags (
        video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
        tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        PRIMARY KEY (video_id, tag_id)
      );

      CREATE INDEX IF NOT EXISTS idx_video_tags_tag ON video_tags(tag_id);

      CREATE TABLE IF NOT EXISTS entities (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        canonical_url TEXT NOT NULL DEFAULT '',
        repo_full_name TEXT UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        language TEXT NOT NULL DEFAULT '',
        stars INTEGER,
        topics_json TEXT NOT NULL DEFAULT '[]',
        enriched_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_entities_kind ON entities(kind);

      CREATE TABLE IF NOT EXISTS graph_edges (
        id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        aspect TEXT NOT NULL DEFAULT '',
        part_order INTEGER,
        note TEXT NOT NULL DEFAULT '',
        weight REAL NOT NULL DEFAULT 1.0,
        created_at TEXT NOT NULL,
        UNIQUE(source_type, source_id, relation, target_type, target_id, aspect)
      );

      CREATE INDEX IF NOT EXISTS idx_edges_source ON graph_edges(source_type, source_id);
      CREATE INDEX IF NOT EXISTS idx_edges_target ON graph_edges(target_type, target_id);
      CREATE INDEX IF NOT EXISTS idx_edges_relation ON graph_edges(relation);

      CREATE VIRTUAL TABLE IF NOT EXISTS videos_fts USING fts5(
        video_id UNINDEXED,
        title,
        summary,
        transcript,
        description,
        tags_text,
        entities_text,
        tokenize = 'unicode61'
      );

      CREATE TABLE IF NOT EXISTS video_embeddings (
        video_id TEXT PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        dims INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS topic_videos (
        topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
        video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (topic_id, video_id)
      );

      CREATE INDEX IF NOT EXISTS idx_topic_videos_video ON topic_videos(video_id);

      CREATE TABLE IF NOT EXISTS evergreen_wikis (
        entity_id TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        consensus_json TEXT NOT NULL DEFAULT '[]',
        perspectives_json TEXT NOT NULL DEFAULT '[]',
        tools_json TEXT NOT NULL DEFAULT '[]',
        markdown_body TEXT NOT NULL DEFAULT '',
        source_video_ids_json TEXT NOT NULL DEFAULT '[]',
        is_dirty INTEGER NOT NULL DEFAULT 0,
        generated_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category_id TEXT NOT NULL DEFAULT 'other',
        tags_json TEXT NOT NULL DEFAULT '[]',
        skill_md TEXT NOT NULL DEFAULT '',
        references_md TEXT NOT NULL DEFAULT '',
        source_video_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'draft',
        installed_path TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_skills_status ON skills(status);
      CREATE INDEX IF NOT EXISTS idx_skills_category ON skills(category_id);

      CREATE TABLE IF NOT EXISTS topic_documents (
        id TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
        doc_kind TEXT NOT NULL DEFAULT 'analysis',
        title TEXT NOT NULL,
        markdown_content TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_topic_documents_topic ON topic_documents(topic_id);

      CREATE TABLE IF NOT EXISTS learning_plans (
        topic_id TEXT PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
        target_days INTEGER NOT NULL DEFAULT 7,
        daily_minutes INTEGER NOT NULL DEFAULT 30,
        goal TEXT NOT NULL DEFAULT '',
        steps_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS learning_exams (
        id TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        difficulty TEXT NOT NULL DEFAULT 'intermediate',
        scope_label TEXT NOT NULL DEFAULT '全课程',
        questions_json TEXT NOT NULL DEFAULT '[]',
        answers_json TEXT NOT NULL DEFAULT '{}',
        grading_json TEXT NOT NULL DEFAULT '[]',
        weak_points_json TEXT NOT NULL DEFAULT '[]',
        score REAL NOT NULL DEFAULT 0,
        max_score REAL NOT NULL DEFAULT 100,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        graded_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_learning_exams_topic ON learning_exams(topic_id);
    `)
    this.ensureMigrations()
  }

  private ensureMigrations(): void {
    const cols = (this.db.prepare('PRAGMA table_info(videos)').all() as Array<{ name: string }>).map(c => c.name)
    if (!cols.includes('chapters_json')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN chapters_json TEXT NOT NULL DEFAULT '[]';`)
    }
    if (!cols.includes('user_notes')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN user_notes TEXT NOT NULL DEFAULT '';`)
    }
    if (!cols.includes('analysis_mode')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN analysis_mode TEXT NOT NULL DEFAULT 'audio-visual';`)
    }
    if (!cols.includes('enrichments_json')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN enrichments_json TEXT NOT NULL DEFAULT '[]';`)
    }
    if (!cols.includes('library_status')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN library_status TEXT NOT NULL DEFAULT 'verified';`)
    }
    if (!cols.includes('quality_score')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN quality_score REAL NOT NULL DEFAULT 3.5;`)
    }
    if (!cols.includes('value_tier')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN value_tier TEXT NOT NULL DEFAULT 'L2';`)
    }
    if (!cols.includes('novelty_status')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN novelty_status TEXT NOT NULL DEFAULT 'new';`)
    }
    if (!cols.includes('similar_video_id')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN similar_video_id TEXT;`)
    }
    if (!cols.includes('curation_note')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN curation_note TEXT NOT NULL DEFAULT '';`)
    }
    if (!cols.includes('applicable_scenarios_json')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN applicable_scenarios_json TEXT NOT NULL DEFAULT '[]';`)
    }
    if (!cols.includes('actionable_steps_json')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN actionable_steps_json TEXT NOT NULL DEFAULT '[]';`)
    }
    if (!cols.includes('pitfalls_json')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN pitfalls_json TEXT NOT NULL DEFAULT '[]';`)
    }
    if (!cols.includes('artifacts_json')) {
      this.db.exec(`ALTER TABLE videos ADD COLUMN artifacts_json TEXT NOT NULL DEFAULT '[]';`)
    }

    const topicCols = (this.db.prepare('PRAGMA table_info(topics)').all() as Array<{ name: string }>).map(c => c.name)
    if (!topicCols.includes('kind')) {
      this.db.exec(`ALTER TABLE topics ADD COLUMN kind TEXT NOT NULL DEFAULT 'product';`)
    }
    if (!topicCols.includes('goal')) {
      this.db.exec(`ALTER TABLE topics ADD COLUMN goal TEXT NOT NULL DEFAULT '';`)
    }
    if (!topicCols.includes('auto_expand')) {
      this.db.exec(`ALTER TABLE topics ADD COLUMN auto_expand INTEGER NOT NULL DEFAULT 0;`)
    }
    if (!topicCols.includes('last_expanded_at')) {
      this.db.exec(`ALTER TABLE topics ADD COLUMN last_expanded_at TEXT;`)
    }
    if (!topicCols.includes('breadth_radar_json')) {
      this.db.exec(`ALTER TABLE topics ADD COLUMN breadth_radar_json TEXT;`)
    }
    if (!topicCols.includes('researched_topics_json')) {
      this.db.exec(`ALTER TABLE topics ADD COLUMN researched_topics_json TEXT NOT NULL DEFAULT '[]';`)
    }
    if (!topicCols.includes('mindmap_json')) {
      this.db.exec(`ALTER TABLE topics ADD COLUMN mindmap_json TEXT;`)
    }
  }

  private seedDefaultCategories(): void {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO categories (id, name, description, keep_video_by_default)
      VALUES (?, ?, ?, ?)
    `)
    for (const cat of DEFAULT_CATEGORIES) {
      stmt.run(cat.id, cat.name, cat.description, cat.keepVideoByDefault ? 1 : 0)
    }
  }

  upsertVideoEmbedding(videoId: string, model: string, vector: Float32Array): void {
    const bytes = new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)
    this.db.prepare(`
      INSERT INTO video_embeddings (video_id, model, dims, vector_blob, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET
        model = excluded.model,
        dims = excluded.dims,
        vector_blob = excluded.vector_blob,
        updated_at = excluded.updated_at
    `).run(videoId, model, vector.length, bytes, new Date().toISOString())
  }

  searchByVector(queryVector: Float32Array, limit: number, candidateIds?: Set<string>): VectorSearchRow[] {
    const rows = this.db.prepare(`
      SELECT video_id, dims, vector_blob FROM video_embeddings
    `).all() as Array<{ video_id: string; dims: number; vector_blob: Uint8Array }>

    const scored: VectorSearchRow[] = []
    for (const row of rows) {
      if (candidateIds && !candidateIds.has(row.video_id)) continue
      if (row.dims !== queryVector.length) continue
      const blob = row.vector_blob
      const aligned = new Uint8Array(blob.byteLength)
      aligned.set(blob)
      const vec = new Float32Array(aligned.buffer)
      const sim = cosineSimilarity(queryVector, vec)
      if (Number.isFinite(sim)) {
        scored.push({ videoId: row.video_id, similarity: sim })
      }
    }

    scored.sort((a, b) => b.similarity - a.similarity)
    return scored.slice(0, limit)
  }

  close(): void {
    this.db.close()
  }
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    dot += x * y
    normA += x * x
    normB += y * y
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom === 0 ? 0 : dot / denom
}
