export type Platform = 'douyin' | 'bilibili' | 'xiaohongshu' | 'zhihu' | 'web' | 'local' | 'image' | 'note'
export type CaptureMode = 'hybrid' | 'scrcpy-only' | 'direct-url' | 'local-upload' | 'image-upload'
export type AnalysisMode = 'audio-visual' | 'visual-only' | 'auto'
export type VideoStatus = 'collected' | 'analyzed' | 'failed'
export type LibraryStatus = 'verified' | 'inbox' | 'archived'
export type ValueTier = 'L0' | 'L1' | 'L2' | 'L3'
export type NoveltyStatus = 'new' | 'incremental' | 'duplicate'

export interface ExtractedArtifact {
  kind: 'command' | 'config' | 'metric' | 'tool' | 'pitfall' | 'link'
  label: string
  content: string
}

export interface CurationResult {
  libraryStatus: LibraryStatus
  qualityScore: number
  valueTier: ValueTier
  noveltyStatus: NoveltyStatus
  similarVideoId: string | null
  similarVideoTitle?: string | null
  similarity?: number
  mergedIntoVideoId?: string | null
  autoDistilledSkillId?: string | null
  autoDistilledSkillName?: string | null
  curationNote: string
}

export interface AutomationSettings {
  /** 是否启用入库自动质检与防污染分流（默认 true） */
  autoCurateEnabled: boolean
  /** L3 可执行资产且评分 >= 阈值时自动蒸馏草稿 Skill（默认 true） */
  autoDistillL3Skill: boolean
  /** 自动蒸馏 Skill 最低评分（默认 4.0） */
  autoDistillMinScore: number
  /** 低于等于该分数自动隔离至 archived（默认 2.5） */
  autoArchiveMaxScore: number
  /** 每日/每周微信抗遗忘日报模式（默认 daily） */
  digestSchedule: 'daily' | 'weekly' | 'both' | 'off'
  /** 每日/每周推送时刻 HH:MM（默认 21:00） */
  digestTime: string
}
export type EntityKind = 'github_repo' | 'resource_link' | 'topic'
export type GraphNodeType = 'account' | 'video' | 'entity' | 'category'
export type GraphRelation =
  | 'PUBLISHED'
  | 'COVERS'
  | 'SUBTOPIC_OF'
  | 'RELATED'
  | 'COMPARES'
  | 'DEPENDS_ON'
  | 'ALTERNATIVE_TO'

export interface AccountRecord {
  id: string
  platform: Platform
  externalId: string
  name: string
  bio: string
  profileUrl: string
  avatarUrl: string
  createdAt: string
  updatedAt: string
}

export interface CategoryRecord {
  id: string
  name: string
  description: string
  keepVideoByDefault: boolean
}

export interface TimestampedKeyframe {
  path: string
  timestampSec: number
}

export interface VisualFrameNote {
  timestampSec: number
  screenTitle: string
  ocrText: string
  codeOrCommands: string
  visualAction: string
  keyTakeaway: string
}

export interface VideoEnrichment {
  kind: 'github_repo' | 'website' | 'app' | 'doc'
  name: string
  url: string
  description: string
  reason: string
  stars?: number
  language?: string
  source: 'github-search' | 'web-search' | 'llm'
}

export interface VideoChapter {
  title: string
  startSec: number
  endSec: number
  summary: string
  bullets: string[]
  keyframePath?: string
}

export interface MindMapNode {
  id: string
  label: string
  kind: 'root' | 'category' | 'topic' | 'video' | 'chapter' | 'point' | 'entity'
  meta?: Record<string, unknown>
  children: MindMapNode[]
}

export interface RagChatCitation {
  index: number
  videoId: string
  title: string
  accountName: string
  snippet: string
}

export interface RagChatRequest {
  question: string
  history?: Array<{ role: 'user' | 'assistant'; content: string }>
  topicId?: string
  categoryId?: string
  accountId?: string
  tag?: string
  entityId?: string
  videoIds?: string[]
}

export interface RagChatResult {
  answer: string
  citations: RagChatCitation[]
  usedVideoCount: number
  modelUsed: string
}

export interface VideoRecord {
  id: string
  platform: Platform
  externalVideoId: string
  accountId: string
  categoryId: string
  title: string
  description: string
  pinnedComments: string
  sourceUrl: string
  publishedAt: string
  durationSec: number
  captureMode: CaptureMode
  analysisMode: AnalysisMode
  transcript: string
  summary: string
  keyPoints: string[]
  chapters: VideoChapter[]
  enrichments: VideoEnrichment[]
  userNotes: string
  keyframes: string[]
  localVideoPath: string | null
  keepVideo: boolean
  status: VideoStatus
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
  createdAt: string
  updatedAt: string
  tags?: string[]
  accountName?: string
  categoryName?: string
}

export interface EntityRecord {
  id: string
  kind: EntityKind
  name: string
  canonicalUrl: string
  repoFullName: string | null
  description: string
  language: string
  stars: number | null
  topics: string[]
  enrichedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface GraphEdgeRecord {
  id: string
  sourceType: GraphNodeType
  sourceId: string
  relation: GraphRelation
  targetType: GraphNodeType
  targetId: string
  aspect: string
  partOrder: number | null
  note: string
  weight: number
  createdAt: string
}

export interface CollectedMediaItem {
  platform: Platform
  externalVideoId: string
  accountExternalId: string
  accountName: string
  accountProfileUrl?: string
  title: string
  description: string
  pinnedComments: string
  sourceUrl: string
  publishedAt: string
  durationSec: number
  captureMode: CaptureMode
  usedFallbackScrcpy?: boolean
  localVideoPath: string | null
  keyframes?: string[]
  /** 网页/小红书/知乎直接提取出的结构化 Markdown 正文 */
  prebuiltTranscript?: string
}

export interface CollectRequest {
  platform: Platform
  mode?: CaptureMode
  accountName?: string
  url?: string
  limit?: number
  recordDurationSec?: number
  autoStopOnLoop?: boolean
  autoAnalyze?: boolean
  analysisMode?: AnalysisMode
  keepVideo?: boolean
  /** 可选：网页/小红书/知乎的自定义分析要求 */
  customPrompt?: string
  /** 可选：网页/小红书/知乎是否强制开启配图视觉识图 */
  analyzeImages?: boolean
  /** 是否在笔记分析入库后自动蒸馏生成标准 Agent Skill */
  distillSkill?: boolean
  /** 可选：蒸馏 Skill 时的聚焦侧重点或命名提示 */
  distillSkillPrompt?: string
}

export interface MentionExtraction {
  kind: EntityKind
  name: string
  url?: string
  repoFullName?: string
  aspect: string
  partOrder?: number | null
  note: string
}

export interface EntityRelationExtraction {
  from: string
  to: string
  relation: Exclude<GraphRelation, 'PUBLISHED' | 'COVERS'>
  note: string
}

export interface VideoAnalysisResult {
  /** 根据内容自动提炼的精炼中文知识标题（对图片/本地文件名无意义场景自动替换） */
  title?: string
  summary: string
  keyPoints: string[]
  chapters?: VideoChapter[]
  cleanedTranscript?: string
  categoryId: string
  categoryName?: string
  topicName?: string
  tags: string[]
  mentions: MentionExtraction[]
  entityRelations: EntityRelationExtraction[]
  qualityScore?: number
  valueTier?: ValueTier
  curationNote?: string
  applicableScenarios?: string[]
  actionableSteps?: string[]
  pitfalls?: string[]
  extractedArtifacts?: ExtractedArtifact[]
}

export interface SearchRequest {
  query?: string
  mode?: 'hybrid' | 'fts' | 'vector'
  platform?: Platform
  accountId?: string
  categoryId?: string
  tag?: string
  entityId?: string
  topicId?: string
  keepVideoOnly?: boolean
  libraryStatus?: LibraryStatus | 'all'
  limit?: number
}

export type TopicKind = 'product' | 'industry' | 'tech' | 'learning'
export type TopicDocumentKind = 'analysis' | 'prd' | 'design' | 'brief'

export interface TopicBreadthRadar {
  updatedAt: string
  summary: string
  landscape: Array<{ area: string; status: 'covered' | 'partial' | 'gap'; note: string }>
  gaps: Array<{ title: string; rationale: string; priority: 'high' | 'medium' | 'low'; suggestedQuery: string }>
  webRefs?: Array<{ title: string; url: string; snippet: string }>
}

export interface LearningOverviewStats {
  totalSteps: number
  completedSteps: number
  progressPct: number
  examCount: number
  latestScorePct: number | null
  avgScorePct: number | null
  unmasteredWrongCount: number
}

export interface TopicRecord {
  id: string
  name: string
  description: string
  kind: TopicKind
  goal: string
  autoExpand: boolean
  lastExpandedAt: string | null
  breadthRadar: TopicBreadthRadar | null
  researchedTopics: string[]
  mindmap: MindMapNode | null
  createdAt: string
  updatedAt: string
  videoCount?: number
  docCount?: number
  learningStats?: LearningOverviewStats
}

export interface TopicDocumentRecord {
  id: string
  topicId: string
  docKind: TopicDocumentKind
  title: string
  markdownContent: string
  createdAt: string
  updatedAt: string
}

export interface LearningPlanStep {
  id: string
  phase: string
  title: string
  objective: string
  estimatedMinutes: number
  videoIds: string[]
  actionTask: string
  completed: boolean
  completedAt?: string | null
}

export interface LearningPlanRecord {
  topicId: string
  targetDays: number
  dailyMinutes: number
  goal: string
  steps: LearningPlanStep[]
  updatedAt: string
}

export type ExamQuestionType = 'single_choice' | 'true_false' | 'short_answer'
export type ExamDifficulty = 'basic' | 'intermediate' | 'practical'

export interface LearningExamQuestion {
  id: string
  type: ExamQuestionType
  prompt: string
  options?: string[]
  correctAnswer: string
  explanation: string
  knowledgePoint: string
  sourceVideoId?: string | null
  points: number
}

export interface LearningExamGradingItem {
  questionId: string
  userAnswer: string
  correct: boolean
  score: number
  maxScore: number
  feedback: string
  mastered?: boolean
}

export interface LearningExamRecord {
  id: string
  topicId: string
  title: string
  difficulty: ExamDifficulty
  scopeLabel: string
  questions: LearningExamQuestion[]
  answers: Record<string, string>
  grading: LearningExamGradingItem[]
  score: number
  maxScore: number
  status: 'pending' | 'graded'
  weakPoints: string[]
  createdAt: string
  gradedAt: string | null
}

export interface LearningWrongQuestion {
  examId: string
  examTitle: string
  questionId: string
  type: ExamQuestionType
  prompt: string
  options?: string[]
  userAnswer: string
  correctAnswer: string
  explanation: string
  feedback: string
  knowledgePoint: string
  sourceVideoId?: string | null
  sourceVideoTitle?: string | null
  score: number
  maxScore: number
  mastered: boolean
  gradedAt: string
}

export interface GraphChatMessage {
  role: 'user' | 'assistant'
  content: string
  useWeb?: boolean
  createdAt?: string
}

export type SynthesisFormat = 'markdown' | 'pdf' | 'pptx'

export interface SynthesisRequest {
  title?: string
  accountId?: string
  categoryId?: string
  tag?: string
  entityId?: string
  topicId?: string
  videoIds?: string[]
  formats?: SynthesisFormat[]
}

export interface SynthesizedDocument {
  title: string
  subtitle: string
  overview: string
  sections: Array<{
    heading: string
    explanation: string
    bullets: string[]
    sourceVideos: string[]
  }>
  projects: Array<{
    name: string
    url: string
    description: string
  }>
  takeaways: string[]
}

export interface SynthesisResult {
  scopeLabel: string
  videoCount: number
  doc: SynthesizedDocument
  markdown: string
  files: Array<{
    format: SynthesisFormat
    filename: string
    fullPath: string
  }>
}

export interface SearchHit {
  video: VideoRecord
  score: number
  ftsRank: number | null
  vectorRank: number | null
  matchedSnippet: string
  entities: Array<{
    entity: EntityRecord
    aspect: string
    partOrder: number | null
    note: string
  }>
}

export type GraphLodMode = 'auto' | 'macro' | 'detail'

export interface GraphView {
  nodes: Array<{
    id: string
    nodeType: GraphNodeType
    label: string
    meta: Record<string, unknown>
  }>
  edges: GraphEdgeRecord[]
  lodApplied?: 'macro' | 'detail'
  totalGraphNodes?: number
  hiddenDetailNodes?: number
}

export interface ConsolidationMergeSuggestion {
  id: string
  sourceEntityId: string
  sourceName: string
  targetEntityId: string
  targetName: string
  reason: string
  confidence: 'high' | 'medium'
  sourceVideoCount: number
  targetVideoCount: number
}

export interface ConsolidationHierarchySuggestion {
  id: string
  childEntityId: string
  childName: string
  parentEntityId?: string
  parentName: string
  reason: string
  confidence: 'high' | 'medium'
}

export interface ConsolidationPruneSuggestion {
  id: string
  entityId: string
  name: string
  videoCount: number
  reason: string
}

export interface ConsolidationPlan {
  scannedAt: string
  totalEntities: number
  merges: ConsolidationMergeSuggestion[]
  hierarchies: ConsolidationHierarchySuggestion[]
  prunes: ConsolidationPruneSuggestion[]
  usedAi: boolean
}

export interface ConsolidationApplyInput {
  merges?: Array<{ sourceEntityId: string; targetEntityId: string }>
  hierarchies?: Array<{ childEntityId: string; parentEntityId?: string; parentName: string; reason?: string }>
  pruneEntityIds?: string[]
}

export interface ConsolidationApplyResult {
  mergedCount: number
  hierarchyAddedCount: number
  prunedCount: number
  affectedVideoIds: string[]
}

export interface EvergreenWikiPerspective {
  angle: string
  detail: string
  videoIds: string[]
}

export interface EvergreenWikiRecord {
  entityId: string
  entityName: string
  title: string
  summary: string
  consensusPoints: string[]
  perspectives: EvergreenWikiPerspective[]
  commandsAndTools: string[]
  markdownBody: string
  sourceVideoIds: string[]
  sourceCount: number
  isDirty: boolean
  pendingNewVideos: number
  generatedAt: string
  updatedAt: string
}

export type SkillStatus = 'draft' | 'installed'

export interface SkillRecord {
  id: string
  slug: string
  name: string
  description: string
  categoryId: string
  categoryName?: string
  tags: string[]
  skillMd: string
  referencesMd: string
  sourceVideoIds: string[]
  status: SkillStatus
  installedPath: string | null
  version: number
  createdAt: string
  updatedAt: string
}

export interface SkillDistillInput {
  videoIds?: string[]
  topicId?: string
  entityId?: string
  prompt?: string
  existingSkillId?: string
  preferredSlug?: string
}

export interface AsrSegment {
  start: number
  end: number
  text: string
}

export interface AsrTranscriptResult {
  text: string
  segments: AsrSegment[]
}

export interface AsrProvider {
  readonly name: string
  transcribe(audioPath: string): Promise<string>
  transcribeWithSegments?(audioPath: string): Promise<AsrTranscriptResult>
}

export interface LlmVisionProvider {
  readonly name: string
  analyzeVideo(input: {
    platform: Platform
    title: string
    description: string
    pinnedComments: string
    transcript: string
    keyframes: string[]
    categories: CategoryRecord[]
    durationSec?: number
    customPrompt?: string
  }): Promise<VideoAnalysisResult>
  analyzeVisualFramesBatch?(input: {
    title: string
    description: string
    frames: TimestampedKeyframe[]
    batchIndex: number
    totalBatches: number
    customPrompt?: string
  }): Promise<VisualFrameNote[]>
}

export interface EmbeddingProvider {
  readonly name: string
  readonly dimensions: number
  embed(text: string): Promise<Float32Array>
}

export interface GitHubRepoInfo {
  fullName: string
  htmlUrl: string
  description: string
  language: string
  stars: number
  topics: string[]
}

export interface VideoKbConfig {
  dataRoot: string
  vaultRoot: string
  mediaRoot: string
  dbPath: string
  defaultCaptureMode: CaptureMode
  keepVideoByDefault: boolean
  android: {
    adbPath: string
    scrcpyPath: string
    deviceSerial?: string
    defaultRecordSec: number
  }
  media: {
    ffmpegPath: string
    ytDlpPath: string
    maxKeyframes: number
    visualMaxKeyframes: number
  }
  asr: {
    provider: 'local-whisper' | 'local-funasr' | 'cloud-openai' | 'mock'
    command?: string
    model: string
    apiBaseUrl?: string
    apiKey?: string
  }
  llm: {
    provider: 'dsh' | 'openai-compatible' | 'ollama' | 'heuristic'
    model: string
    apiBaseUrl?: string
    apiKey?: string
  }
  embedding: {
    provider: 'openai-compatible' | 'ollama' | 'local-hash'
    model: string
    dimensions: number
    apiBaseUrl?: string
    apiKey?: string
  }
  github: {
    enrichOnline: boolean
    token?: string
    apiBaseUrl: string
  }
  sqliteVecExtensionPath?: string
  port: number
}
