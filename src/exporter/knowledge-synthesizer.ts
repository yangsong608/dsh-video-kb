import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { DshLlmServiceLike, DshModelSelection } from '../analyzer/llm-provider.ts'
import { buildChildProcessEnv } from '../shared/env.ts'
import { fail } from '../shared/errors.ts'
import type {
  SynthesisFormat,
  SynthesisRequest,
  SynthesisResult,
  SynthesizedDocument,
  VideoRecord,
} from '../shared/types.ts'
import type { VideoKbRepository } from '../storage/repository.ts'

const execFileAsync = promisify(execFile)

function xmlEsc(v: string): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function htmlEsc(v: string): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function safeSlug(raw: string): string {
  return raw
    .replace(/[\\/:*?"<>|#[\]\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'knowledge-guide'
}

function findHeadlessBrowser(): string | null {
  const candidates = [
    process.env.VKB_CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/opt/homebrew/bin/chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p))
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

export class KnowledgeSynthesizer {
  private readonly repo: VideoKbRepository
  private readonly getVaultRoot: () => string
  private readonly getDshLlm?: () => DshLlmServiceLike | undefined
  private readonly getModelSelection?: () => DshModelSelection | null | undefined

  constructor(deps: {
    repo: VideoKbRepository
    getVaultRoot: () => string
    getDshLlm?: () => DshLlmServiceLike | undefined
    getModelSelection?: () => DshModelSelection | null | undefined
  }) {
    this.repo = deps.repo
    this.getVaultRoot = deps.getVaultRoot
    this.getDshLlm = deps.getDshLlm
    this.getModelSelection = deps.getModelSelection
  }

  private resolveVideos(req: SynthesisRequest): { videos: VideoRecord[]; scopeLabel: string } {
    if (req.videoIds && req.videoIds.length > 0) {
      const videos = req.videoIds
        .map(id => this.repo.getVideoById(id))
        .filter((v): v is VideoRecord => v !== null)
      return { videos, scopeLabel: `已选 ${videos.length} 篇视频` }
    }

    const parts: string[] = []
    if (req.topicId) {
      const topic = this.repo.getTopicById(req.topicId)
      if (topic) parts.push(`专题：${topic.name}`)
    }
    if (req.accountId) {
      const acc = this.repo.getAccountById(req.accountId)
      if (acc) parts.push(`博主：${acc.name}`)
    }
    if (req.categoryId) {
      const cat = this.repo.getCategoryById(req.categoryId)
      if (cat) parts.push(`领域：${cat.name}`)
    }
    if (req.entityId) {
      const ent = this.repo.getEntityById(req.entityId)
      if (ent) parts.push(`项目：${ent.name}`)
    }
    if (req.tag) {
      parts.push(`标签：#${req.tag}`)
    }

    const videos = this.repo.listVideos({
      accountId: req.accountId,
      categoryId: req.categoryId,
      tag: req.tag,
      entityId: req.entityId,
      topicId: req.topicId,
      limit: 60,
    })

    return {
      videos,
      scopeLabel: parts.length > 0 ? parts.join(' · ') : '全部知识库',
    }
  }

  private buildHeuristicDoc(
    req: SynthesisRequest,
    videos: VideoRecord[],
    scopeLabel: string,
  ): SynthesizedDocument {
    const title = req.title?.trim() || `${scopeLabel} · 知识讲解与总结`
    const entityMap = new Map<string, { name: string; url: string; description: string; count: number }>()

    const sections = videos.slice(0, 12).map((v, idx) => {
      const ents = this.repo.getEntitiesForVideo(v.id)
      for (const e of ents) {
        const key = e.entity.id
        const prev = entityMap.get(key)
        entityMap.set(key, {
          name: e.entity.name,
          url: e.entity.canonicalUrl,
          description: e.entity.description || e.note || e.aspect || '',
          count: (prev?.count ?? 0) + 1,
        })
      }
      const bullets = v.keyPoints.length > 0
        ? v.keyPoints.slice(0, 5)
        : [v.summary || v.title]
      return {
        heading: `${idx + 1}. ${v.title}`,
        explanation: v.summary || v.description || v.transcript.slice(0, 260) || v.title,
        bullets,
        sourceVideos: [`${v.accountName || v.accountId} · ${v.title}`],
      }
    })

    const projects = [...entityMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 12)
      .map(p => ({
        name: p.name,
        url: p.url,
        description: p.description || `被 ${p.count} 篇视频重点讲解`,
      }))

    const allTags = [...new Set(videos.flatMap(v => v.tags ?? []))].slice(0, 8)
    const overview = `本总结基于「${scopeLabel}」范围内的 ${videos.length} 篇视频笔记自动整合，覆盖 ${allTags.length > 0 ? allTags.join('、') : '核心实践主题'}，提炼出分章节知识讲解、关键要点与关联开源项目清单。`

    const takeaways = [
      `共沉淀 ${videos.length} 篇核心视频要点，建议按章节顺序结合关键帧与原视频复盘。`,
      ...(projects.length > 0 ? [`重点关注高频提及项目：${projects.slice(0, 3).map(p => p.name).join('、')}。`] : []),
      '可将关联视频归入同一「专题」，持续补充后续分集与不同博主的对比视角。',
    ]

    return {
      title,
      subtitle: `${scopeLabel} · 共整合 ${videos.length} 篇视频知识`,
      overview,
      sections,
      projects,
      takeaways,
    }
  }

  private async tryLlmSynthesize(
    req: SynthesisRequest,
    videos: VideoRecord[],
    scopeLabel: string,
    fallback: SynthesizedDocument,
  ): Promise<SynthesizedDocument> {
    const llm = this.getDshLlm?.()
    if (!llm || typeof llm.prepareCall !== 'function') return fallback

    const digest = videos.slice(0, 18).map((v, i) => {
      const ents = this.repo.getEntitiesForVideo(v.id)
      const entLine = ents.map(e => `${e.entity.name}(${e.aspect || '提及'})`).join(', ')
      return [
        `[${i + 1}] 标题：${v.title}（博主：${v.accountName || v.accountId}）`,
        `摘要：${v.summary}`,
        `要点：${v.keyPoints.join('；')}`,
        entLine ? `关联项目/主题：${entLine}` : '',
        v.transcript ? `口播摘录：${v.transcript.slice(0, 360)}` : '',
      ].filter(Boolean).join('\n')
    }).join('\n\n')

    const system = [
      '你是资深技术布道师与知识整理专家。',
      '请根据提供的多篇视频笔记，整合撰写一份结构清晰、深入浅出、适合做成 PDF 讲义和 PPT 演示文稿的知识讲解与总结文档。',
      '严格输出合法 JSON（不要 markdown 代码块）：',
      '{',
      '  "title": "主标题",',
      '  "subtitle": "副标题",',
      '  "overview": "3-4句全景综述",',
      '  "sections": [{"heading":"章节标题","explanation":"2-3句深度讲解","bullets":["要点1","要点2","要点3"],"sourceVideos":["来源视频"]}],',
      '  "projects": [{"name":"项目或工具名","url":"链接","description":"核心价值与定位"}],',
      '  "takeaways": ["行动建议1","行动建议2","行动建议3"]',
      '}',
    ].join('\n')

    const user = `知识范围：${scopeLabel}\n期望标题：${req.title || '自动拟定'}\n\n参考素材（共 ${videos.length} 篇）：\n${digest}`

    try {
      const sel = this.getModelSelection?.()
      const call = await llm.prepareCall(sel?.provider && sel?.model ? { provider: sel.provider, model: sel.model } : {})
      let text = ''
      for await (const chunk of call.stream({
        ...call.config,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      })) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
        if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
          return fallback
        }
      }
      const stripped = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
      const s = stripped.indexOf('{')
      const e = stripped.lastIndexOf('}')
      if (s === -1 || e <= s) return fallback
      const parsed = JSON.parse(stripped.slice(s, e + 1)) as Partial<SynthesizedDocument>
      return {
        title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : fallback.title,
        subtitle: typeof parsed.subtitle === 'string' && parsed.subtitle.trim() ? parsed.subtitle.trim() : fallback.subtitle,
        overview: typeof parsed.overview === 'string' && parsed.overview.trim() ? parsed.overview.trim() : fallback.overview,
        sections: Array.isArray(parsed.sections) && parsed.sections.length > 0 ? parsed.sections : fallback.sections,
        projects: Array.isArray(parsed.projects) && parsed.projects.length > 0 ? parsed.projects : fallback.projects,
        takeaways: Array.isArray(parsed.takeaways) && parsed.takeaways.length > 0 ? parsed.takeaways : fallback.takeaways,
      }
    } catch {
      return fallback
    }
  }

  private renderMarkdown(doc: SynthesizedDocument, dateStr: string): string {
    const lines: string[] = [
      '---',
      `title: "${doc.title.replace(/"/g, '\\"')}"`,
      `subtitle: "${doc.subtitle.replace(/"/g, '\\"')}"`,
      `generated_at: "${dateStr}"`,
      'type: knowledge-synthesis',
      '---',
      '',
      `# ${doc.title}`,
      '',
      `> ${doc.subtitle}`,
      '',
      '## 一、核心综述',
      '',
      doc.overview,
      '',
      '## 二、专题讲解与要点拆解',
      '',
    ]

    for (const sec of doc.sections) {
      lines.push(`### ${sec.heading}`, '', sec.explanation, '')
      for (const b of sec.bullets) {
        lines.push(`- ${b}`)
      }
      if (sec.sourceVideos.length > 0) {
        lines.push('', `> 来源：${sec.sourceVideos.join(' | ')}`)
      }
      lines.push('')
    }

    if (doc.projects.length > 0) {
      lines.push('## 三、关联开源项目与资源', '', '| 项目 / 主题 | 说明 | 链接 |', '| :--- | :--- | :--- |')
      for (const p of doc.projects) {
        const link = p.url ? `[访问](${p.url})` : '-'
        lines.push(`| **${p.name}** | ${p.description.replace(/\|/g, '/')} | ${link} |`)
      }
      lines.push('')
    }

    if (doc.takeaways.length > 0) {
      lines.push('## 四、实践建议与行动清单', '')
      for (const t of doc.takeaways) lines.push(`- ${t}`)
      lines.push('')
    }

    return lines.join('\n')
  }

  private renderPrintableHtml(doc: SynthesizedDocument, dateStr: string): string {
    const sectionsHtml = doc.sections.map(sec => `
      <section class="sec">
        <h3>${htmlEsc(sec.heading)}</h3>
        <p class="exp">${htmlEsc(sec.explanation)}</p>
        <ul>${sec.bullets.map(b => `<li>${htmlEsc(b)}</li>`).join('')}</ul>
        ${sec.sourceVideos.length ? `<div class="src">来源：${htmlEsc(sec.sourceVideos.join(' · '))}</div>` : ''}
      </section>
    `).join('')

    const projectsHtml = doc.projects.length ? `
      <section class="sec">
        <h2>关联开源项目与资源</h2>
        <table>
          <thead><tr><th>项目 / 主题</th><th>核心定位</th><th>链接</th></tr></thead>
          <tbody>
            ${doc.projects.map(p => `
              <tr>
                <td><strong>${htmlEsc(p.name)}</strong></td>
                <td>${htmlEsc(p.description)}</td>
                <td>${p.url ? `<a href="${htmlEsc(p.url)}">${htmlEsc(p.url)}</a>` : '-'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </section>
    ` : ''

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>${htmlEsc(doc.title)}</title>
<style>
  @page { size: A4; margin: 18mm 16mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; color: #1f2335; line-height: 1.65; margin: 0; font-size: 13.5px; }
  .cover { border-left: 5px solid #5b5bd6; padding: 14px 20px; background: #f6f7fb; border-radius: 8px; margin-bottom: 22px; }
  .cover h1 { margin: 0 0 6px; font-size: 24px; color: #16161e; }
  .cover .sub { color: #565f89; font-size: 13px; }
  .overview { background: #ffffff; border: 1px solid #e2e5f0; border-radius: 8px; padding: 14px 16px; margin-bottom: 20px; }
  h2 { font-size: 17px; color: #1a1b26; border-bottom: 1.5px solid #e2e5f0; padding-bottom: 6px; margin: 22px 0 12px; }
  .sec { break-inside: avoid; margin-bottom: 16px; padding: 12px 14px; border: 1px solid #e8eaf2; border-radius: 8px; }
  .sec h3 { margin: 0 0 6px; font-size: 15px; color: #3b4261; }
  .exp { margin: 0 0 8px; color: #2f354d; }
  ul { margin: 0; padding-left: 18px; }
  li { margin-bottom: 4px; }
  .src { margin-top: 8px; font-size: 11.5px; color: #6c7293; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { border: 1px solid #dfe3ef; padding: 7px 9px; text-align: left; }
  th { background: #f3f5fb; }
  .footer { margin-top: 26px; font-size: 11px; color: #8c92ad; text-align: right; }
</style>
</head>
<body>
  <div class="cover">
    <h1>${htmlEsc(doc.title)}</h1>
    <div class="sub">${htmlEsc(doc.subtitle)} · 生成日期 ${htmlEsc(dateStr)}</div>
  </div>
  <div class="overview"><strong>核心综述：</strong>${htmlEsc(doc.overview)}</div>
  <h2>专题讲解与核心拆解</h2>
  ${sectionsHtml}
  ${projectsHtml}
  ${doc.takeaways.length ? `<h2>行动清单与学习建议</h2><ul>${doc.takeaways.map(t => `<li>${htmlEsc(t)}</li>`).join('')}</ul>` : ''}
  <div class="footer">Generated by DSH Video KB</div>
</body>
</html>`
  }

  private async exportPdf(html: string, pdfPath: string): Promise<{ pdfPath: string; fallbackHtmlPath?: string }> {
    const browser = findHeadlessBrowser()
    const tmpHtml = path.join(os.tmpdir(), `vkb-export-${Date.now()}.html`)
    fs.writeFileSync(tmpHtml, html, 'utf8')
    try {
      if (browser) {
        await execFileAsync(
          browser,
          [
            '--headless=new',
            '--disable-gpu',
            '--no-sandbox',
            '--no-pdf-header-footer',
            `--print-to-pdf=${pdfPath}`,
            `file://${tmpHtml}`,
          ],
          { timeout: 60_000, env: buildChildProcessEnv() },
        )
        if (fs.existsSync(pdfPath) && fs.statSync(pdfPath).size > 0) {
          return { pdfPath }
        }
      }
      const fallbackHtmlPath = pdfPath.replace(/\.pdf$/i, '.print.html')
      fs.writeFileSync(fallbackHtmlPath, html, 'utf8')
      return { pdfPath: fallbackHtmlPath, fallbackHtmlPath }
    } finally {
      try { fs.unlinkSync(tmpHtml) } catch { /* ignore */ }
    }
  }

  private async exportPptx(doc: SynthesizedDocument, dateStr: string, pptxPath: string): Promise<string> {
    // Build slides spec: Cover + Overview + Sections + Projects + Takeaways
    const slides: Array<{ kind: 'cover' | 'content'; title: string; subtitle?: string; body: string[]; footer?: string }> = [
      {
        kind: 'cover',
        title: doc.title,
        subtitle: `${doc.subtitle}  |  ${dateStr}`,
        body: [doc.overview],
        footer: 'DSH Video KB · 知识讲解与总结',
      },
    ]

    for (const sec of doc.sections.slice(0, 14)) {
      slides.push({
        kind: 'content',
        title: sec.heading,
        subtitle: sec.explanation.slice(0, 140),
        body: sec.bullets.slice(0, 6).map(b => `• ${b}`),
        footer: sec.sourceVideos.length ? `来源：${sec.sourceVideos.join(' / ')}` : 'DSH Video KB',
      })
    }

    if (doc.projects.length > 0) {
      slides.push({
        kind: 'content',
        title: '关联开源项目与资源清单',
        subtitle: '视频中重点提及的 GitHub 仓库与工具汇总',
        body: doc.projects.slice(0, 7).map(p => `• ${p.name} — ${p.description.slice(0, 60)}${p.url ? ` (${p.url})` : ''}`),
        footer: 'DSH Video KB',
      })
    }

    if (doc.takeaways.length > 0) {
      slides.push({
        kind: 'content',
        title: '实践建议与行动清单',
        subtitle: '下一步落地与复盘方向',
        body: doc.takeaways.slice(0, 6).map(t => `• ${t}`),
        footer: 'DSH Video KB',
      })
    }

    const slideXmlList = slides.map((sl) => {
      const bgHex = sl.kind === 'cover' ? '1A1B26' : 'FFFFFF'
      const titleHex = sl.kind === 'cover' ? 'C0CAF5' : '1A1B26'
      const subHex = sl.kind === 'cover' ? '7AA2F7' : '565F89'
      const bodyHex = sl.kind === 'cover' ? 'A9B1D6' : '2F354D'
      const accentHex = '7AA2F7'

      const bodyParagraphs = sl.body.map(line => `
        <a:p>
          <a:pPr marL="180000" indent="0" spcBef="80000"><a:lnSpc><a:spcPct val="125000"/></a:lnSpc></a:pPr>
          <a:r><a:rPr lang="zh-CN" sz="1800" dirty="0"><a:solidFill><a:srgbClr val="${bodyHex}"/></a:solidFill><a:ea typeface="PingFang SC"/><a:latin typeface="Inter"/></a:rPr><a:t>${xmlEsc(line)}</a:t></a:r>
        </a:p>`).join('')

      return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="AccentBar"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="110000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${accentHex}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="${sl.kind === 'cover' ? '1300000' : '450000'}"/><a:ext cx="10820400" cy="950000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
        <p:txBody><a:bodyPr wrap="square"/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="${sl.kind === 'cover' ? '3600' : '2600'}" b="1" dirty="0"><a:solidFill><a:srgbClr val="${titleHex}"/></a:solidFill><a:ea typeface="PingFang SC"/><a:latin typeface="Inter"/></a:rPr><a:t>${xmlEsc(sl.title)}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="4" name="Subtitle"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="${sl.kind === 'cover' ? '2350000' : '1350000'}"/><a:ext cx="10820400" cy="700000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
        <p:txBody><a:bodyPr wrap="square"/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="1600" dirty="0"><a:solidFill><a:srgbClr val="${subHex}"/></a:solidFill><a:ea typeface="PingFang SC"/><a:latin typeface="Inter"/></a:rPr><a:t>${xmlEsc(sl.subtitle ?? '')}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="5" name="Body"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="${sl.kind === 'cover' ? '3250000' : '2150000'}"/><a:ext cx="10820400" cy="3950000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
        <p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${bodyParagraphs}</p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="6" name="Footer"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="6300000"/><a:ext cx="10820400" cy="380000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
        <p:txBody><a:bodyPr wrap="square"/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="1100" dirty="0"><a:solidFill><a:srgbClr val="8C92AD"/></a:solidFill><a:ea typeface="PingFang SC"/><a:latin typeface="Inter"/></a:rPr><a:t>${xmlEsc(sl.footer ?? '')}</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`
    })

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkb-pptx-'))
    try {
      const write = (rel: string, content: string) => {
        const full = path.join(tmpDir, rel)
        fs.mkdirSync(path.dirname(full), { recursive: true })
        fs.writeFileSync(full, content, 'utf8')
      }

      const slideOverrides = slideXmlList.map((_, i) =>
        `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
      ).join('')

      write('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
  ${slideOverrides}
</Types>`)

      write('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`)

      const sldIdLst = slideXmlList.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')
      write('ppt/presentation.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>${sldIdLst}</p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`)

      const presRels = slideXmlList.map((_, i) =>
        `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`,
      ).join('')
      write('ppt/_rels/presentation.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  ${presRels}
</Relationships>`)

      write('ppt/slideMasters/slideMaster1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`)

      write('ppt/slideMasters/_rels/slideMaster1.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`)

      write('ppt/slideLayouts/slideLayout1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`)

      write('ppt/slideLayouts/_rels/slideLayout1.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`)

      write('ppt/theme/theme1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="VideoKBTheme">
  <a:themeElements>
    <a:clrScheme name="TokyoNight">
      <a:dk1><a:srgbClr val="1A1B26"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="24283B"/></a:dk2><a:lt2><a:srgbClr val="F4F5F7"/></a:lt2>
      <a:accent1><a:srgbClr val="7AA2F7"/></a:accent1><a:accent2><a:srgbClr val="9ECE6A"/></a:accent2>
      <a:accent3><a:srgbClr val="E0AF68"/></a:accent3><a:accent4><a:srgbClr val="BB9AF7"/></a:accent4>
      <a:accent5><a:srgbClr val="7DCFFF"/></a:accent5><a:accent6><a:srgbClr val="F7768E"/></a:accent6>
      <a:hlink><a:srgbClr val="7AA2F7"/></a:hlink><a:folHlink><a:srgbClr val="BB9AF7"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="Standard">
      <a:majorFont><a:latin typeface="Inter"/><a:ea typeface="PingFang SC"/><a:cs typeface="Arial"/></a:majorFont>
      <a:minorFont><a:latin typeface="Inter"/><a:ea typeface="PingFang SC"/><a:cs typeface="Arial"/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Standard"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>
  </a:themeElements>
</a:theme>`)

      slideXmlList.forEach((xml, i) => {
        write(`ppt/slides/slide${i + 1}.xml`, xml)
        write(`ppt/slides/_rels/slide${i + 1}.xml.rels`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`)
      })

      await execFileAsync(
        'python3',
        [
          '-c',
          'import os, sys, zipfile\nsrc, out = sys.argv[1], sys.argv[2]\nwith zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:\n  for root, _, files in os.walk(src):\n    for f in files:\n      full = os.path.join(root, f)\n      zf.write(full, os.path.relpath(full, src))\n',
          tmpDir,
          pptxPath,
        ],
        { timeout: 30_000, env: buildChildProcessEnv() },
      )
      return pptxPath
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  async synthesize(req: SynthesisRequest): Promise<SynthesisResult> {
    const { videos, scopeLabel } = this.resolveVideos(req)
    if (videos.length === 0) {
      fail('NOT_FOUND', `在所选范围（${scopeLabel}）下未找到任何视频知识，请先收藏或放宽筛选条件`)
    }

    const fallbackDoc = this.buildHeuristicDoc(req, videos, scopeLabel)
    const doc = await this.tryLlmSynthesize(req, videos, scopeLabel, fallbackDoc)

    const formats: SynthesisFormat[] = (req.formats && req.formats.length > 0)
      ? [...new Set(req.formats)]
      : ['markdown', 'pdf', 'pptx']

    const exportDir = path.join(this.getVaultRoot(), 'exports')
    fs.mkdirSync(exportDir, { recursive: true })
    const dateStr = new Date().toISOString().slice(0, 10)
    const stamp = `${dateStr}-${Date.now().toString().slice(-4)}-${safeSlug(doc.title)}`

    const markdown = this.renderMarkdown(doc, dateStr)
    const files: SynthesisResult['files'] = []

    if (formats.includes('markdown')) {
      const mdName = `${stamp}.md`
      const mdPath = path.join(exportDir, mdName)
      fs.writeFileSync(mdPath, markdown, 'utf8')
      files.push({ format: 'markdown', filename: mdName, fullPath: mdPath })
    }

    if (formats.includes('pdf')) {
      const html = this.renderPrintableHtml(doc, dateStr)
      const pdfName = `${stamp}.pdf`
      const pdfTarget = path.join(exportDir, pdfName)
      const pdfOut = await this.exportPdf(html, pdfTarget)
      files.push({
        format: 'pdf',
        filename: path.basename(pdfOut.pdfPath),
        fullPath: pdfOut.pdfPath,
      })
    }

    if (formats.includes('pptx')) {
      const pptxName = `${stamp}.pptx`
      const pptxPath = path.join(exportDir, pptxName)
      await this.exportPptx(doc, dateStr, pptxPath)
      files.push({ format: 'pptx', filename: pptxName, fullPath: pptxPath })
    }

    return {
      scopeLabel,
      videoCount: videos.length,
      doc,
      markdown,
      files,
    }
  }

  /**
   * 直接将已有 Markdown 专业文档（如专题库 PRD / 行业分析 / 系统设计）导出为 Markdown / PDF / PPTX。
   */
  async exportMarkdownDocument(input: {
    title: string
    subtitle?: string
    markdown: string
    formats: SynthesisFormat[]
  }): Promise<SynthesisResult['files']> {
    const lines = input.markdown.replace(/\r\n/g, '\n').split('\n')
    const sections: SynthesizedDocument['sections'] = []
    let currentHeading = '核心内容'
    let currentParas: string[] = []
    let currentBullets: string[] = []

    const flush = () => {
      if (currentParas.length === 0 && currentBullets.length === 0) return
      sections.push({
        heading: currentHeading,
        explanation: currentParas.join('\n').trim() || currentBullets.slice(0, 2).join('；'),
        bullets: currentBullets.slice(0, 12),
        sourceVideos: [],
      })
      currentParas = []
      currentBullets = []
    }

    for (const raw of lines) {
      const t = raw.trim()
      if (!t || t.startsWith('# ')) continue
      const h2 = t.match(/^#{2,3}\s+(.+)$/)
      if (h2) {
        flush()
        currentHeading = h2[1]!.trim()
        continue
      }
      const b = t.match(/^(?:[-*+]|\d+\.)\s+(.+)$/)
      if (b) {
        currentBullets.push(b[1]!.trim())
      } else if (!t.startsWith('>')) {
        currentParas.push(t)
      }
    }
    flush()

    if (sections.length === 0) {
      sections.push({
        heading: input.title,
        explanation: input.markdown.slice(0, 600),
        bullets: [],
        sourceVideos: [],
      })
    }

    const doc: SynthesizedDocument = {
      title: input.title,
      subtitle: input.subtitle || '多媒体知识库专题专业文档',
      overview: sections[0]?.explanation.slice(0, 240) || input.title,
      sections,
      projects: [],
      takeaways: sections.slice(0, 4).map(s => s.heading),
    }

    const exportDir = path.join(this.getVaultRoot(), 'exports')
    fs.mkdirSync(exportDir, { recursive: true })
    const dateStr = new Date().toISOString().slice(0, 10)
    const stamp = `${dateStr}-${Date.now().toString().slice(-4)}-${safeSlug(input.title)}`
    const files: SynthesisResult['files'] = []

    if (input.formats.includes('markdown')) {
      const mdName = `${stamp}.md`
      const mdPath = path.join(exportDir, mdName)
      fs.writeFileSync(mdPath, input.markdown, 'utf8')
      files.push({ format: 'markdown', filename: mdName, fullPath: mdPath })
    }
    if (input.formats.includes('pdf')) {
      const html = this.renderPrintableHtml(doc, dateStr)
      const pdfTarget = path.join(exportDir, `${stamp}.pdf`)
      const pdfOut = await this.exportPdf(html, pdfTarget)
      files.push({ format: 'pdf', filename: path.basename(pdfOut.pdfPath), fullPath: pdfOut.pdfPath })
    }
    if (input.formats.includes('pptx')) {
      const pptxName = `${stamp}.pptx`
      const pptxPath = path.join(exportDir, pptxName)
      await this.exportPptx(doc, dateStr, pptxPath)
      files.push({ format: 'pptx', filename: pptxName, fullPath: pptxPath })
    }
    return files
  }
}
