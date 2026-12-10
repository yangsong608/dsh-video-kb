import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DshLlmServiceLike, DshModelSelection } from './llm-provider.ts'
import { fail } from '../shared/errors.ts'
import type { SkillDistillInput, SkillRecord, VideoRecord } from '../shared/types.ts'
import type { MarkdownSync } from '../storage/markdown-sync.ts'
import type { VideoKbRepository } from '../storage/repository.ts'

const MANAGED_MARKER_FILE = '.vkb-managed'

function sanitizeSlug(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (ascii.length >= 3) return ascii
  return `kb-skill-${Date.now().toString(36).slice(-6)}`
}

function yamlStr(val: string): string {
  return JSON.stringify(val.replace(/\r?\n/g, ' ').trim())
}

// Minimal zero-dependency STORE ZIP builder for exporting Skill packages
function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function buildZipBuffer(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8')
    const data = entry.content
    const crc = crc32(data)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0x0800, 6) // UTF-8
    localHeader.writeUInt16LE(0, 8) // STORE
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(data.length, 18)
    localHeader.writeUInt32LE(data.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)
    localParts.push(localHeader, nameBuf, data)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0x0800, 8)
    centralHeader.writeUInt16LE(0, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(data.length, 20)
    centralHeader.writeUInt32LE(data.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)
    centralParts.push(centralHeader, nameBuf)

    offset += localHeader.length + nameBuf.length + data.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

interface DistilledSkillDraft {
  slug: string
  name: string
  description: string
  tags: string[]
  skillMdBody: string
}

export class SkillDistiller {
  private readonly repo: VideoKbRepository
  private readonly getMdSync: () => MarkdownSync
  private readonly getDshLlm?: () => DshLlmServiceLike | undefined
  private readonly getModelSelection?: () => DshModelSelection | null | undefined

  constructor(deps: {
    repo: VideoKbRepository
    getMdSync: () => MarkdownSync
    getDshLlm?: () => DshLlmServiceLike | undefined
    getModelSelection?: () => DshModelSelection | null | undefined
  }) {
    this.repo = deps.repo
    this.getMdSync = deps.getMdSync
    this.getDshLlm = deps.getDshLlm
    this.getModelSelection = deps.getModelSelection
  }

  getDshSkillsRoot(): string {
    return path.resolve(process.env.VKB_DSH_SKILLS_DIR || path.join(os.homedir(), '.dsh', 'skills'))
  }

  /**
   * 从单篇/多篇视频、专题或核心知识点子树蒸馏标准 Agent Skill，或增量融合升级已有 Skill。
   */
  async distill(input: SkillDistillInput): Promise<SkillRecord> {
    const existing = input.existingSkillId ? this.repo.getSkillById(input.existingSkillId) : null
    if (input.existingSkillId && !existing) {
      fail('NOT_FOUND', `目标 Skill 不存在：${input.existingSkillId}`)
    }

    const videos = this.resolveSourceVideos(input, existing)
    if (videos.length === 0) {
      fail('INVALID_INPUT', '请至少选择 1 篇已分析的笔记、专题或知识点来进行 Skill 蒸馏')
    }

    const primaryCategoryId = existing?.categoryId || videos[0]!.categoryId || 'other'
    const fallback = this.buildHeuristicDraft(videos, input, existing)
    const aiDraft = await this.tryLlmDistill(videos, input, existing).catch(() => null)
    const draft = aiDraft ?? fallback

    const rawSlug = input.preferredSlug?.trim() || existing?.slug || draft.slug
    const slug = this.allocateUniqueSlug(rawSlug, existing?.id)

    const skillMd = this.composeFullSkillMd(slug, draft.description, draft.skillMdBody)
    const referencesMd = this.buildReferencesMd(draft.name, videos)
    const allSourceIds = [...new Set([...(existing?.sourceVideoIds ?? []), ...videos.map(v => v.id)])]

    const saved = this.repo.upsertSkill({
      id: existing?.id,
      slug,
      name: draft.name,
      description: draft.description,
      categoryId: primaryCategoryId,
      tags: draft.tags,
      skillMd,
      referencesMd,
      sourceVideoIds: allSourceIds,
      status: existing?.status ?? 'draft',
      installedPath: existing?.installedPath ?? null,
      version: existing ? existing.version + 1 : 1,
    })

    this.getMdSync().syncSkill(saved.id)
    // If already installed in ~/.dsh/skills/, keep installed copy in sync
    if (saved.status === 'installed' && saved.installedPath && fs.existsSync(path.join(saved.installedPath, MANAGED_MARKER_FILE))) {
      this.writeSkillFilesToDir(saved, saved.installedPath)
    }
    return saved
  }

  /**
   * 一键安装到 ~/.dsh/skills/<slug>/（含 .vkb-managed 防覆盖保护）。
   */
  installToDsh(skillId: string, customSlug?: string): SkillRecord {
    const skill = this.repo.getSkillById(skillId)
    if (!skill) fail('NOT_FOUND', `Skill 不存在：${skillId}`)

    const targetSlug = customSlug?.trim() ? sanitizeSlug(customSlug.trim()) : skill.slug
    if (targetSlug !== skill.slug) {
      const clash = this.repo.getSkillBySlug(targetSlug)
      if (clash && clash.id !== skill.id) {
        fail('INVALID_INPUT', `Skill 标识「${targetSlug}」在库中已存在，请换一个英文短横线名称`)
      }
    }

    const skillsRoot = this.getDshSkillsRoot()
    const targetDir = path.join(skillsRoot, targetSlug)
    if (fs.existsSync(targetDir)) {
      const markerPath = path.join(targetDir, MANAGED_MARKER_FILE)
      if (!fs.existsSync(markerPath)) {
        fail(
          'INVALID_INPUT',
          `SKILL_SLUG_CONFLICT: 目录 ${targetDir} 已存在且不是本插件创建的 Skill（防覆盖保护已拦截）。请修改 Skill 英文标识（例如改为 ${targetSlug}-kb）后再安装。`,
        )
      }
    }

    const updatedSkill = targetSlug !== skill.slug
      ? this.repo.updateSkill(skill.id, {
          slug: targetSlug,
          skillMd: this.rewriteFrontmatterName(skill.skillMd, targetSlug),
        })!
      : skill

    this.writeSkillFilesToDir(updatedSkill, targetDir)
    const installed = this.repo.updateSkill(updatedSkill.id, {
      status: 'installed',
      installedPath: targetDir,
    })!
    this.getMdSync().syncSkill(installed.id)
    return installed
  }

  /**
   * 更新 Skill 元数据/正文；若已安装且修改了 slug，自动迁移 ~/.dsh/skills/ 并防止未托管同名冲突。
   */
  updateSkill(
    skillId: string,
    patch: Partial<{ slug: string; name: string; description: string; tags: string[]; skillMd: string; referencesMd: string }>,
  ): SkillRecord {
    const existing = this.repo.getSkillById(skillId)
    if (!existing) fail('NOT_FOUND', `Skill 不存在：${skillId}`)

    const nextSlug = patch.slug?.trim() ? sanitizeSlug(patch.slug.trim()) : existing.slug
    if (nextSlug !== existing.slug) {
      const clash = this.repo.getSkillBySlug(nextSlug)
      if (clash && clash.id !== existing.id) {
        fail('INVALID_INPUT', `Skill 标识「${nextSlug}」在库中已存在，请换一个英文短横线名称`)
      }
      if (existing.status === 'installed') {
        const nextDir = path.join(this.getDshSkillsRoot(), nextSlug)
        if (fs.existsSync(nextDir) && !fs.existsSync(path.join(nextDir, MANAGED_MARKER_FILE))) {
          fail(
            'INVALID_INPUT',
            `SKILL_SLUG_CONFLICT: 目录 ${nextDir} 已存在且不是本插件创建的 Skill（防覆盖保护已拦截）。`,
          )
        }
      }
    }

    const oldInstalledDir = existing.status === 'installed' ? (existing.installedPath || path.join(this.getDshSkillsRoot(), existing.slug)) : null
    const nextSkillMd = patch.skillMd !== undefined
      ? patch.skillMd
      : (nextSlug !== existing.slug ? this.rewriteFrontmatterName(existing.skillMd, nextSlug) : existing.skillMd)

    const updated = this.repo.updateSkill(existing.id, {
      slug: nextSlug,
      name: patch.name,
      description: patch.description,
      tags: patch.tags,
      skillMd: nextSkillMd,
      referencesMd: patch.referencesMd,
    })!

    if (nextSlug !== existing.slug) {
      const oldVaultDir = path.join(this.getMdSync().vaultRoot, '03_Skills', existing.slug)
      if (fs.existsSync(oldVaultDir)) {
        try { fs.rmSync(oldVaultDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }
    this.getMdSync().syncSkill(updated.id)

    if (updated.status === 'installed') {
      const newDir = path.join(this.getDshSkillsRoot(), updated.slug)
      this.writeSkillFilesToDir(updated, newDir)
      if (oldInstalledDir && oldInstalledDir !== newDir && fs.existsSync(path.join(oldInstalledDir, MANAGED_MARKER_FILE))) {
        try { fs.rmSync(oldInstalledDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
      return this.repo.updateSkill(updated.id, { installedPath: newDir })!
    }
    return updated
  }

  /**
   * 安全删除 Skill（同时安全卸载已安装副本并清理 03_Skills/<slug> 目录）。
   */
  deleteSkill(skillId: string): void {
    const existing = this.repo.getSkillById(skillId)
    if (!existing) fail('NOT_FOUND', `Skill 不存在：${skillId}`)
    if (existing.status === 'installed') {
      try { this.uninstallFromDsh(skillId) } catch { /* ignore */ }
    }
    const vaultDir = path.join(this.getMdSync().vaultRoot, '03_Skills', existing.slug)
    if (fs.existsSync(vaultDir)) {
      try { fs.rmSync(vaultDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    this.repo.deleteSkill(skillId)
  }

  /**
   * 安全卸载 ~/.dsh/skills/<slug>/（仅卸载包含 .vkb-managed 标记的目录）。
   */
  uninstallFromDsh(skillId: string): SkillRecord {
    const skill = this.repo.getSkillById(skillId)
    if (!skill) fail('NOT_FOUND', `Skill 不存在：${skillId}`)

    const targetDir = skill.installedPath || path.join(this.getDshSkillsRoot(), skill.slug)
    if (fs.existsSync(targetDir) && fs.existsSync(path.join(targetDir, MANAGED_MARKER_FILE))) {
      fs.rmSync(targetDir, { recursive: true, force: true })
    }
    return this.repo.updateSkill(skill.id, {
      status: 'draft',
      installedPath: null,
    })!
  }

  exportSkillZip(skillId: string): { filename: string; buffer: Buffer } {
    const skill = this.repo.getSkillById(skillId)
    if (!skill) fail('NOT_FOUND', `Skill 不存在：${skillId}`)
    const buf = buildZipBuffer([
      { name: `${skill.slug}/SKILL.md`, content: Buffer.from(skill.skillMd, 'utf8') },
      { name: `${skill.slug}/references/sources.md`, content: Buffer.from(skill.referencesMd, 'utf8') },
    ])
    return { filename: `${skill.slug}.zip`, buffer: buf }
  }

  private writeSkillFilesToDir(skill: SkillRecord, dir: string): void {
    const refDir = path.join(dir, 'references')
    fs.mkdirSync(refDir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), skill.skillMd, 'utf8')
    fs.writeFileSync(path.join(refDir, 'sources.md'), skill.referencesMd, 'utf8')
    fs.writeFileSync(
      path.join(dir, MANAGED_MARKER_FILE),
      JSON.stringify({
        managedBy: 'dsh-video-kb',
        skillId: skill.id,
        slug: skill.slug,
        version: skill.version,
        installedAt: new Date().toISOString(),
      }, null, 2),
      'utf8',
    )
  }

  private resolveSourceVideos(input: SkillDistillInput, existing: SkillRecord | null): VideoRecord[] {
    const map = new Map<string, VideoRecord>()
    const addVideo = (v: VideoRecord | null) => { if (v) map.set(v.id, v) }

    for (const id of input.videoIds ?? []) {
      addVideo(this.repo.getVideoById(id))
    }
    if (input.topicId) {
      for (const v of this.repo.listVideos({ topicId: input.topicId, limit: 30 })) {
        addVideo(v)
      }
    }
    if (input.entityId) {
      for (const item of this.repo.getVideosForEntityTree(input.entityId)) {
        addVideo(item.video)
      }
    }
    if (map.size === 0 && existing) {
      for (const id of existing.sourceVideoIds) {
        addVideo(this.repo.getVideoById(id))
      }
    }
    return [...map.values()]
  }

  private allocateUniqueSlug(raw: string, excludeId?: string): string {
    const base = sanitizeSlug(raw)
    let candidate = base
    let n = 2
    while (true) {
      const found = this.repo.getSkillBySlug(candidate)
      if (!found || found.id === excludeId) return candidate
      candidate = `${base}-${n++}`
    }
  }

  private rewriteFrontmatterName(md: string, nextSlug: string): string {
    if (/^---\r?\n[\s\S]*?\r?\n---/.test(md)) {
      return md.replace(/^(---\r?\n[\s\S]*?^name:\s*).+$/m, `$1${nextSlug}`)
    }
    return `---\nname: ${nextSlug}\ndescription: "Video KB Skill"\n---\n\n${md}`
  }

  private composeFullSkillMd(slug: string, description: string, body: string): string {
    const stripped = body.trim().replace(/^---\r?\n[\s\S]*?\r?\n---\s*/m, '')
    return [
      '---',
      `name: ${slug}`,
      `description: ${yamlStr(description)}`,
      '---',
      '',
      stripped,
      '',
    ].join('\n')
  }

  private buildReferencesMd(skillName: string, videos: VideoRecord[]): string {
    const lines: string[] = [
      `# ${skillName} · 来源知识参考（References）`,
      '',
      `> 本文件由 \`dsh-video-kb\` 自动蒸馏生成，共汇聚 **${videos.length} 篇**原始视频/图文笔记。`,
      '',
    ]
    videos.forEach((v, idx) => {
      lines.push(`## ${idx + 1}. ${v.title}`)
      lines.push(`- **来源**：${v.accountName || v.accountId} (${v.platform}) · ${v.publishedAt || v.createdAt.slice(0, 10)}`)
      if (v.sourceUrl) lines.push(`- **原始链接**：${v.sourceUrl}`)
      if (v.summary) lines.push(`- **核心摘要**：${v.summary}`)
      if (v.keyPoints.length > 0) {
        lines.push('- **干货要点**：')
        v.keyPoints.slice(0, 6).forEach(kp => lines.push(`  - ${kp}`))
      }
      if (v.enrichments && v.enrichments.length > 0) {
        lines.push('- **关联开源项目 / 网站**：')
        v.enrichments.slice(0, 4).forEach(e => lines.push(`  - ${e.name}${e.stars ? ` (★${e.stars})` : ''}: ${e.url}`))
      }
      lines.push('')
    })
    return lines.join('\n')
  }

  private buildHeuristicDraft(
    videos: VideoRecord[],
    input: SkillDistillInput,
    existing: SkillRecord | null,
  ): DistilledSkillDraft {
    const lead = videos[0]!
    const name = existing?.name || `${lead.title.slice(0, 26)} 实战技能`
    const asciiHint = (lead.tags ?? []).concat([lead.categoryId]).find(t => /[a-zA-Z]{2,}/.test(t)) || 'video-sop'
    const slug = existing?.slug || sanitizeSlug(`${asciiHint}-skill`)
    const description = existing?.description
      || `当需要执行「${lead.title.slice(0, 40)}」相关操作、排障或落地实践时使用。${input.prompt ? `侧重：${input.prompt}` : ''}`.trim()

    const allPoints = [...new Set(videos.flatMap(v => v.keyPoints ?? []).filter(Boolean))].slice(0, 10)
    const allChapters = videos.flatMap(v => v.chapters ?? []).slice(0, 8)
    const allTools = [...new Set(
      videos.flatMap(v => (v.enrichments ?? []).map(e => `- **${e.name}**：${e.url}${e.reason ? `（${e.reason}）` : ''}`)),
    )].slice(0, 8)

    const body = [
      `# ${name}`,
      '',
      '## 适用场景与触发条件',
      `- ${description}`,
      ...(input.prompt ? [`- **用户定制要求**：${input.prompt}`] : []),
      '',
      '## 前置条件与环境依赖',
      '- 确认目标环境与工具链已就绪，参考 `references/sources.md` 核对版本与依赖。',
      '',
      '## 标准执行流程（SOP）',
      ...(allChapters.length > 0
        ? allChapters.map((ch, i) => `### 步骤 ${i + 1}：${ch.title}\n${ch.summary || ''}\n${(ch.bullets ?? []).map(b => `- ${b}`).join('\n')}`.trim())
        : allPoints.map((p, i) => `${i + 1}. ${p}`)),
      '',
      '## 常用命令 / 关联工具',
      ...(allTools.length > 0 ? allTools : ['- 详见 `references/sources.md` 中的原始笔记与提取命令。']),
      '',
      '## 避坑指南与检查清单（Checklist）',
      '- [ ] 执行前核对环境依赖、参数与权限配置',
      '- [ ] 关键步骤执行后检查输出日志与预期结果一致',
      '- [ ] 如遇报错优先对照 `references/sources.md` 中的实战案例排查',
      '',
      '## 验收标准',
      '- 完整跑通上述 SOP 步骤且产出符合预期结果。',
    ].join('\n')

    return {
      slug,
      name,
      description,
      tags: [...new Set(videos.flatMap(v => v.tags ?? []))].slice(0, 6),
      skillMdBody: body,
    }
  }

  private async tryLlmDistill(
    videos: VideoRecord[],
    input: SkillDistillInput,
    existing: SkillRecord | null,
  ): Promise<DistilledSkillDraft | null> {
    const llm = this.getDshLlm?.()
    if (!llm || typeof llm.prepareCall !== 'function') return null

    let selector = this.getModelSelection?.() ?? null
    if (!selector?.provider || !selector?.model) {
      if (typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
        const providers = llm.listProviders()
        for (const p of providers) {
          const models = await llm.listModels(p.id)
          if (models[0]?.id) {
            selector = { provider: p.id, model: models[0].id }
            break
          }
        }
      }
    }
    if (!selector?.provider || !selector?.model) return null

    const system = [
      '你是资深的 AI Agent Skill 架构师（精通 DeepSeek Harness / Claude Code / Antigravity 标准 SKILL.md 编写规范）。',
      '请把用户提供的视频/图文笔记内容，去粗取精、蒸馏成一份**可直接被 AI Agent 严格执行的标准工程化 SKILL.md**。',
      '要求：',
      '1. slug：小写英文短横线命名（如 ascend-vllm-deploy、orca-multi-agent-workflow），3-40字符；',
      '2. description：一句话清晰说明「何时触发使用本 Skill」（包含具体场景关键词），供 Agent 自动路由匹配；',
      '3. skillMdBody：必须使用简体中文 Markdown，包含以下标准章节（直接写正文，不要包含 YAML frontmatter）：',
      '   - # 技能标题',
      '   - ## 适用场景与触发条件',
      '   - ## 前置条件与环境依赖',
      '   - ## 标准执行流程（SOP）（分步骤写清楚输入、动作、决策分支）',
      '   - ## 常用命令 / 配置模板（提取视频中的真实命令、参数、代码片段）',
      '   - ## 避坑指南与检查清单（Checklist）',
      '   - ## 验收标准',
      '只返回严格 JSON：{"slug":"...","name":"中文技能名","description":"触发条件与用途","tags":["标签1","标签2"],"skillMdBody":"完整Markdown正文"}',
    ].join('\n')

    const notesText = videos.slice(0, 10).map((v, i) => [
      `[笔记${i + 1}] 《${v.title}》（${v.accountName || v.accountId} · ${v.categoryName || v.categoryId}）`,
      `摘要：${v.summary}`,
      v.keyPoints.length ? `要点：${v.keyPoints.join('；')}` : '',
      v.chapters?.length
        ? `章节拆解：\n${v.chapters.slice(0, 6).map(c => `- ${c.title}: ${c.summary} ${(c.bullets ?? []).join('；')}`).join('\n')}`
        : '',
      v.transcript ? `原文节选：${v.transcript.slice(0, 900)}` : '',
    ].filter(Boolean).join('\n')).join('\n\n')

    const user = [
      existing ? `【增量演化模式】已有旧版 SKILL.md（请在保留成熟规则基础上，把新笔记中的步骤、命令与避坑经验融合升级）：\n${existing.skillMd.slice(0, 2800)}` : '',
      input.prompt ? `【用户定制要求】：${input.prompt}` : '',
      `【来源知识笔记（共 ${videos.length} 篇）】：\n${notesText}`,
    ].filter(Boolean).join('\n\n')

    const call = await llm.prepareCall(selector)
    let text = ''
    for await (const chunk of call.stream({
      ...call.config,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    })) {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (chunk.type === 'finish' && chunk.reason?.kind === 'error') return null
    }
    const stripped = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
    const start = stripped.indexOf('{')
    const end = stripped.lastIndexOf('}')
    if (start === -1 || end <= start) return null
    const parsed = JSON.parse(stripped.slice(start, end + 1)) as Partial<DistilledSkillDraft>
    if (!parsed.skillMdBody || !parsed.name) return null
    return {
      slug: sanitizeSlug(parsed.slug || parsed.name),
      name: String(parsed.name).trim().slice(0, 60),
      description: String(parsed.description || parsed.name).trim().slice(0, 240),
      tags: Array.isArray(parsed.tags) ? parsed.tags.map(String).filter(Boolean).slice(0, 6) : [],
      skillMdBody: String(parsed.skillMdBody).trim(),
    }
  }
}
