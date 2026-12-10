# Visual-Only Video Analysis & Audio Parsing Switch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Support screenshot-based knowledge extraction for silent or non-speech videos via hybrid scene-change keyframe sampling, an independent Vision LLM slot with two-stage Map-Reduce analysis, and a 3-mode audio/visual switch (`audio-visual` / `visual-only` / `auto`) across all entrypoints.

**Architecture:** `MediaDownloader` probes audio tracks and extracts deduplicated timestamped keyframes using `ffmpeg` scene-change detection, gap fill-in, and 16×16 grayscale MAD fingerprints. `VideoKnowledgePipeline` routes each video by `analysisMode` (skipping ASR in `visual-only` or auto-upgrading silent/BGM videos in `auto`), runs batched Vision LLM frame reading (5 frames/batch) via an independently configurable Vision provider, and feeds the resulting timestamped visual timeline into the Primary LLM for structured chapters, tags, topics, and universal knowledge graph generation.

**Architecture Diagram:**

```mermaid
graph TD
    subgraph "Entrypoints (UI / HTTP / DSH Tools)"
        E1[Collect / Upload / Reanalyze] --> APP[VideoKbApplication]
        CFG[ModelStageSettings: visionProvider & defaultAnalysisMode] --> APP
    end
    subgraph "Media & Analysis Pipeline"
        APP --> PIPE[VideoKnowledgePipeline]
        PIPE -->|visual-only / auto-fallback| DL[MediaDownloader.extractSmartVisualKeyframes]
        PIPE -->|audio-visual| ASR[AsrProvider]
        DL --> VLLM[Vision LLM - 5 frames/batch Map]
        VLLM -->|VisualFrameNote timeline| PLLM[Primary LLM - Reduce]
        ASR -->|transcript| PLLM
    end
    subgraph "Storage & Downstream"
        PLLM --> REPO[VideoKbRepository + SQLite]
        REPO --> MD[MarkdownSync]
        REPO --> RAG[Search / Graph / MindMap / vkb_ask]
    end
```

**Tech Stack:** TypeScript (ESM, Node 24 built-in `node:sqlite` & `node:test`), zero runtime npm dependencies, `ffmpeg`/`ffprobe`, vanilla HTML/CSS/JS panel (`src/web/panel.html`).

**Spec:** [visual_analysis_design.md](file:///Users/ysmac/.gemini/antigravity/brain/73fd382a-c315-450d-8f7e-ea6e64f6b8e2/visual_analysis_design.md)

## Global Constraints

- Zero runtime dependencies in `package.json` (only Node built-ins and system `ffmpeg`/`ffprobe`).
- Preserve existing `dsh-opencode-palette` theme tokens (`--dsw-alias-*`) and beginner-friendly Chinese UI copy.
- All `kv_settings` and existing SQLite databases must migrate idempotently without data loss.
- Run commands with `export PATH="/Users/ysmac/.nvm/versions/node/v24.21.0/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"`.
- In `visual-only` mode, if the configured Vision LLM does not support images, fail explicitly with `VISION_MODEL_REQUIRED` and actionable Chinese guidance—never silently fall back to an empty text-only note.

## Review Focus

- **Text-only Vision model in `visual-only` mode:** Must throw `VISION_MODEL_REQUIRED` with clear guidance instead of silently returning a heuristic/empty summary (tested in Task 3).
- **`auto` mode on a BGM-only video (has audio track, `< 30` chars or `< 15` chars/min):** Must automatically upgrade to `visual-only` smart keyframe extraction and Map-Reduce vision analysis (tested in Task 3).
- **Near-identical / static video with 0 scene changes:** `extractSmartVisualKeyframes` must fall back to gap fill-in sampling so it never returns 0 frames on a valid video (tested in Task 2).
- **>5 keyframes (e.g., 12 frames) in `visual-only` mode:** Must batch into multiple Vision LLM calls (5 frames/batch) and merge all frame notes chronologically rather than truncating at 4 frames (tested in Task 3).
- **Reanalyzing an existing video with a different `analysisMode`:** Must persist the updated `analysis_mode`, rewrite the Markdown note with the matching section heading, and preserve `user_notes` (tested in Task 4).

---

### Task 1: Types, Config, SQLite Migration & Markdown Sync for `AnalysisMode`

**Files:**
- Modify: [types.ts](file:///workspace/dsh-video-kb/src/shared/types.ts)
- Modify: [config.ts](file:///workspace/dsh-video-kb/src/shared/config.ts)
- Modify: [database.ts](file:///workspace/dsh-video-kb/src/storage/database.ts)
- Modify: [repository.ts](file:///workspace/dsh-video-kb/src/storage/repository.ts)
- Modify: [markdown-sync.ts](file:///workspace/dsh-video-kb/src/storage/markdown-sync.ts)
- Test: [01-storage-and-graph.test.ts](file:///workspace/dsh-video-kb/tests/01-storage-and-graph.test.ts), [02-github-and-markdown.test.ts](file:///workspace/dsh-video-kb/tests/02-github-and-markdown.test.ts)

**Interfaces:**
- Produces:
  - `export type AnalysisMode = 'audio-visual' | 'visual-only' | 'auto'` in `src/shared/types.ts`
  - `export interface TimestampedKeyframe { path: string; timestampSec: number }` in `src/shared/types.ts`
  - `export interface VisualFrameNote { timestampSec: number; screenTitle: string; ocrText: string; codeOrCommands: string; visualAction: string; keyTakeaway: string }` in `src/shared/types.ts`
  - `VideoRecord.analysisMode: AnalysisMode`, `CollectRequest.analysisMode?: AnalysisMode`, `VideoKbConfig.media.visualMaxKeyframes: number` (default `24`)

- [ ] **Step 1: Write failing tests for `analysisMode` persistence and Markdown rendering**

In `tests/01-storage-and-graph.test.ts`, assert `repo.upsertVideo({ ..., analysisMode: 'visual-only' })` persists and reads back `analysisMode === 'visual-only'` and defaults to `'audio-visual'` when omitted.
In `tests/02-github-and-markdown.test.ts`, assert syncing a `visual-only` video writes `analysis_mode: visual-only` in frontmatter and uses `## 画面解析记录（视觉提取）` as the transcript section heading.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `export PATH="/Users/ysmac/.nvm/versions/node/v24.21.0/bin:$PATH" && node --test tests/01-storage-and-graph.test.ts tests/02-github-and-markdown.test.ts`
Expected: FAIL on missing `analysisMode` / heading mismatch.

- [ ] **Step 3: Implement types, config default, SQLite migration, repository mapping, and Markdown heading**

1. Add `AnalysisMode`, `TimestampedKeyframe`, `VisualFrameNote`, `VideoRecord.analysisMode`, `CollectRequest.analysisMode`, and `VideoKbConfig.media.visualMaxKeyframes` (default `24`) in `src/shared/types.ts` and `src/shared/config.ts`.
2. Add `analysis_mode TEXT NOT NULL DEFAULT 'audio-visual'` to `CREATE TABLE IF NOT EXISTS videos` and idempotent `ALTER TABLE videos ADD COLUMN analysis_mode` in `src/storage/database.ts`.
3. Persist and map `analysis_mode` in `src/storage/repository.ts` (`upsertVideo`, `mapVideo`).
4. Update `src/storage/markdown-sync.ts` to emit `analysis_mode` in frontmatter and render `## 画面解析记录（视觉提取）` when `video.analysisMode === 'visual-only'` (otherwise `## 口播与画面记录`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `export PATH="/Users/ysmac/.nvm/versions/node/v24.21.0/bin:$PATH" && node --test tests/01-storage-and-graph.test.ts tests/02-github-and-markdown.test.ts`
Expected: PASS.

---

### Task 2: Hybrid Smart Keyframe Extraction & Audio Stream Probe

**Files:**
- Modify: [media-downloader.ts](file:///workspace/dsh-video-kb/src/collector/media-downloader.ts)
- Test: [03-collector-and-pipeline.test.ts](file:///workspace/dsh-video-kb/tests/03-collector-and-pipeline.test.ts)

**Interfaces:**
- Consumes: `TimestampedKeyframe` from `src/shared/types.ts`
- Produces:
  - `export function parseShowinfoTimestamps(stderr: string): number[]`
  - `export function planGapFillTimestamps(existingSec: number[], durationSec: number, maxFrames: number): number[]`
  - `export function deduplicateFrameFingerprints<T>(items: Array<{ item: T; fingerprint: Uint8Array }>, madThreshold?: number): T[]`
  - `IMediaDownloader.hasAudioStream?(videoPath: string): Promise<boolean>`
  - `IMediaDownloader.extractSmartVisualKeyframes?(videoPath: string, outputDir: string, options?: { maxFrames?: number; sceneThreshold?: number }): Promise<TimestampedKeyframe[]>`

- [ ] **Step 1: Write failing unit tests for pure smart-keyframe helpers**

In `tests/03-collector-and-pipeline.test.ts`, add tests verifying:
1. `parseShowinfoTimestamps` parses `pts_time:1.25` and `pts_time:14.8` from ffmpeg `showinfo` stderr.
2. `planGapFillTimestamps([], 60, 12)` generates evenly spaced timestamps for a static video with 0 scene changes, and fills gaps `> max(8, durationSec / maxFrames)` between existing scene timestamps.
3. `deduplicateFrameFingerprints` drops consecutive near-identical fingerprints (`MAD < 6`) while keeping distinct frames.

- [ ] **Step 2: Run test to verify it fails**

Run: `export PATH="/Users/ysmac/.nvm/versions/node/v24.21.0/bin:$PATH" && node --test tests/03-collector-and-pipeline.test.ts`
Expected: FAIL (exports not defined).

- [ ] **Step 3: Implement helpers, `hasAudioStream`, and `extractSmartVisualKeyframes` in `src/collector/media-downloader.ts`**

- `hasAudioStream(videoPath)`: run `ffprobe -v error -select_streams a -show_entries stream=index -of csv=p=0 <videoPath>`, return `stdout.trim().length > 0` (on probe error, return `true` so callers don't falsely skip audio).
- `extractSmartVisualKeyframes(videoPath, outputDir, options)`:
  1. Probe `durationSec` via `ffprobe`.
  2. Run `ffmpeg -y -i <videoPath> -vf "select='gt(scene,0.22)',showinfo,scale=1280:-1" -vsync vfr <outputDir>/scene-%03d.jpg` and collect timestamps via `parseShowinfoTimestamps(stderr)`.
  3. Compute gap-fill timestamps via `planGapFillTimestamps` and extract them with `extractKeyframesAtTimestamps`.
  4. Sort all frames by `timestampSec`, compute 16×16 grayscale raw bytes via `ffmpeg`, deduplicate with `deduplicateFrameFingerprints`, and downsample evenly if length exceeds `maxFrames` (default `24`).

- [ ] **Step 4: Run test to verify it passes**

Run: `export PATH="/Users/ysmac/.nvm/versions/node/v24.21.0/bin:$PATH" && node --test tests/03-collector-and-pipeline.test.ts`
Expected: PASS.

---

### Task 3: Independent Vision LLM & Two-Stage Map-Reduce Visual Pipeline

**Files:**
- Modify: [llm-provider.ts](file:///workspace/dsh-video-kb/src/analyzer/llm-provider.ts)
- Modify: [pipeline.ts](file:///workspace/dsh-video-kb/src/analyzer/pipeline.ts)
- Test: [03-collector-and-pipeline.test.ts](file:///workspace/dsh-video-kb/tests/03-collector-and-pipeline.test.ts)

**Interfaces:**
- Consumes: `AnalysisMode`, `TimestampedKeyframe`, `VisualFrameNote`, `IMediaDownloader.hasAudioStream`, `IMediaDownloader.extractSmartVisualKeyframes`
- Produces:
  - `LlmVisionProvider.analyzeVisualFramesBatch?(input: { title: string; description: string; frames: TimestampedKeyframe[]; batchIndex: number; totalBatches: number }): Promise<VisualFrameNote[]>`
  - `export function formatVisualTimeline(notes: VisualFrameNote[]): string`
  - `export function createVisionLlmProvider(config: { provider: 'follow-llm' | 'dsh' | 'openai-compatible' | 'ollama'; model?: string; apiBaseUrl?: string; apiKey?: string }, primaryLlm: LlmVisionProvider, dshLlm?: DshLlmServiceLike | (() => DshLlmServiceLike | undefined), getVisionSelection?: () => DshModelSelection | null | undefined): LlmVisionProvider`
  - `VideoKnowledgePipeline` constructor accepts optional `visionLlm?: LlmVisionProvider` and `processCollectedItem(item, options?: { keepVideo?: boolean; prebuiltTranscript?: string; analysisMode?: AnalysisMode })`

- [ ] **Step 1: Write failing tests in `tests/03-collector-and-pipeline.test.ts`**

Add tests covering all 4 pipeline scenarios:
1. `analysisMode: 'visual-only'` skips `extractAudio` and `asr.transcribe`, calls `extractSmartVisualKeyframes`, batches 12 frames into 3 batches (5 + 5 + 2) via `visionLlm.analyzeVisualFramesBatch`, formats timeline into `video.transcript`, and sets `video.analysisMode === 'visual-only'`.
2. `analysisMode: 'auto'` with an audio track whose ASR returns `"嗯"` (`< 30` chars) automatically upgrades to `visual-only` smart keyframe extraction and Map-Reduce vision analysis.
3. `analysisMode: 'visual-only'` when `visionLlm` fails/does not support vision throws `VideoKbError` with code `'VISION_MODEL_REQUIRED'`.
4. `formatVisualTimeline` produces chronological `[MM:SS]` blocks containing screenTitle, ocrText, codeOrCommands, and keyTakeaway.

- [ ] **Step 2: Run test to verify it fails**

Run: `export PATH="/Users/ysmac/.nvm/versions/node/v24.21.0/bin:$PATH" && node --test tests/03-collector-and-pipeline.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement Vision Map-Reduce in `llm-provider.ts` and `pipeline.ts`**

1. In `src/analyzer/llm-provider.ts`:
   - Add `analyzeVisualFramesBatch` to `LlmVisionProvider`, `OpenAICompatibleLlmProvider`, `DshHostLlmProvider`, and `HeuristicLlmProvider`.
   - In `DshHostLlmProvider.analyzeVisualFramesBatch` and `OpenAICompatibleLlmProvider.analyzeVisualFramesBatch`: send all frames in the batch (up to 6 per batch), parse JSON array of `VisualFrameNote`; if the model errors on image input or returns empty/unsupported, throw `fail('VISION_MODEL_REQUIRED', '当前视觉模型不支持看图或调用失败，请在「⚙ 配置 → 选 AI 模型」中为「视觉看图模型」选择支持多模态的模型（如 Gemini、GPT-4o、Qwen-VL）。')`.
   - Export `formatVisualTimeline` and `createVisionLlmProvider`.
2. In `src/analyzer/pipeline.ts`:
   - Accept optional `visionLlm?: LlmVisionProvider` (defaults to `this.llm`).
   - Implement `analysisMode` routing (`audio-visual` / `visual-only` / `auto`):
     - In `visual-only`: skip subtitles & ASR, run `extractSmartVisualKeyframes`, run `analyzeVisualFramesBatch` in chunks of 5 frames, format visual timeline as `transcript`, then call `this.llm.analyzeVideo` (Stage 2 Reduce) to produce chapters/summary/tags/entities.
     - In `auto`: check `hasAudioStream`; if false or ASR yields `< 30` non-whitespace chars (or `< 15` chars/min for videos `> 60s`), upgrade to `visual-only` flow.

- [ ] **Step 4: Run test to verify it passes**

Run: `export PATH="/Users/ysmac/.nvm/versions/node/v24.21.0/bin:$PATH" && node --test tests/03-collector-and-pipeline.test.ts`
Expected: PASS.

---

### Task 4: Host Application, HTTP Routes & DSH Tools Integration

**Files:**
- Modify: [application.ts](file:///workspace/dsh-video-kb/src/host/application.ts)
- Modify: [routes.ts](file:///workspace/dsh-video-kb/src/host/routes.ts)
- Modify: [tools.ts](file:///workspace/dsh-video-kb/src/host/tools.ts)
- Test: [04-dsh-host-and-http-api.test.ts](file:///workspace/dsh-video-kb/tests/04-dsh-host-and-http-api.test.ts)

**Interfaces:**
- Consumes: `AnalysisMode`, `createVisionLlmProvider`, `VideoKnowledgePipeline` with `visionLlm` & `analysisMode`
- Produces:
  - `ModelStageSettings` extended with `visionProvider: 'follow-llm' | 'dsh' | 'openai-compatible' | 'ollama'`, `visionDshModel: { provider: string; model: string } | null`, `visionModel?: string`, `visionApiBaseUrl?: string`, `visionApiKey?: string`, `defaultAnalysisMode: AnalysisMode`, `visualMaxKeyframes: number`
  - `PublicModelStageSettings` extended with `hasVisionApiKey: boolean`
  - HTTP routes accepting `analysisMode`: `POST /jobs/collect`, `POST /jobs/upload` (query/header `x-analysis-mode`), `POST /videos/:id/reanalyze`
  - DSH tools `vkb_collect` and `vkb_analyze` accepting optional `analysisMode`

- [ ] **Step 1: Write failing API/host tests in `tests/04-dsh-host-and-http-api.test.ts`**

Add tests verifying:
1. `PATCH /api/video-kb/settings/models` persists `visionProvider`, `visionDshModel`, `defaultAnalysisMode: 'visual-only'`, `visualMaxKeyframes: 16`, and masks `visionApiKey` as `hasVisionApiKey: true`.
2. `POST /api/video-kb/videos/:id/reanalyze` with `{ analysisMode: 'visual-only' }` updates the video's `analysisMode` and preserves existing `userNotes`.
3. `vkb_collect` and `vkb_analyze` tool schemas declare `analysisMode`.

- [ ] **Step 2: Run test to verify it fails**

Run: `export PATH="/Users/ysmac/.nvm/versions/node/v24.21.0/bin:$PATH" && node --test tests/04-dsh-host-and-http-api.test.ts`
Expected: FAIL.

- [ ] **Step 3: Wire settings, `visionLlm` hot-reload, routes, and tools**

1. Update `ModelStageSettings`, `PublicModelStageSettings`, `getModelSettings`, `getPublicModelSettings`, `updateModelSettings`, `buildPipeline`, `collect`, `enqueueCollect`, `enqueueUpload`, and `reanalyzeVideo` in `src/host/application.ts`.
2. Pass `analysisMode` in `src/host/routes.ts` for `/jobs/collect`, `/jobs/upload`, and `/videos/:id/reanalyze`.
3. Add optional `analysisMode` parameter (`enum: ['audio-visual', 'visual-only', 'auto']`) to `vkb_collect` and `vkb_analyze` in `src/host/tools.ts`.

- [ ] **Step 4: Run test to verify it passes**

Run: `export PATH="/Users/ysmac/.nvm/versions/node/v24.21.0/bin:$PATH" && node --test tests/04-dsh-host-and-http-api.test.ts`
Expected: PASS.

---

### Task 5: Web Panel UI, Build & Full Regression Check

**Files:**
- Modify: [panel.html](file:///workspace/dsh-video-kb/src/web/panel.html)

**Interfaces:**
- Consumes: `PATCH /settings/models` (vision & default analysis mode fields), `POST /jobs/collect`, `POST /jobs/upload`, `POST /videos/:id/reanalyze`

- [ ] **Step 1: Add 3-mode selector & Vision Model UI to `src/web/panel.html`**

1. **Collect bar & Local upload area**: Add compact 3-option analysis mode selector (`音画融合` / `仅画面分析（跳过音频）` / `智能判断`), defaulting to `settings.defaultAnalysisMode`.
2. **Reading drawer & Video cards**: Show mode badge (`🎬 仅画面解析` / `🎙️ 音画融合`); rename transcript heading to `画面解析记录（视觉提取）` for `visual-only` videos; add quick action button `🔄 仅画面重分析` / `🔄 音画重分析` in the reading drawer header.
3. **Settings (`⚙ 配置 → 选 AI 模型`)**: Add「👁️ 视觉看图模型（纯画面分析专用）」section (selector: `跟随主模型` / `DSH 模型列表` / `云端 OpenAI 兼容` / `本地 Ollama 视觉模型` + API URL / Key / Model inputs), plus「默认分析模式」and「纯画面最大抽帧数（8–48，默认 24）」.
4. Surface `VISION_MODEL_REQUIRED` errors with a direct button jumping to「⚙ 配置 → 选 AI 模型」.

- [ ] **Step 2: Run full typecheck, build, and all test suites**

Run: `export PATH="/Users/ysmac/.nvm/versions/node/v24.21.0/bin:$PATH" && cd /workspace/dsh-video-kb && pnpm run check`
Expected: `tsc --noEmit` 0 errors, `lib/` built cleanly, all 4 test suites PASS.
