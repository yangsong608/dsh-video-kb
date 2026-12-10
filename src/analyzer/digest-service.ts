import type { AutomationSettings, VideoRecord } from '../shared/types.ts'
import type { VideoKbRepository } from '../storage/repository.ts'

export interface DigestReport {
  period: 'daily' | 'weekly'
  generatedAt: string
  dateLabel: string
  verifiedNewCount: number
  mergedCount: number
  quarantinedCount: number
  topPicks: Array<{
    id: string
    title: string
    platform: string
    qualityScore: number
    valueTier: string
    summary: string
    curationNote: string
  }>
  draftSkills: Array<{ id: string; slug: string; name: string }>
  learningTasks: Array<{
    topicId: string
    topicName: string
    stepId: string
    phase: string
    title: string
    estimatedMinutes: number
    progressPct: number
  }>
  recallPick: {
    id: string
    title: string
    daysAgo: number
    qualityScore: number
    valueTier: string
    summary: string
    actionableSteps: string[]
  } | null
  markdownText: string
  wechatText: string
}

const LAST_DAILY_KEY = 'digest_last_daily_date'
const LAST_WEEKLY_KEY = 'digest_last_weekly_key'

function formatLocalDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export class DigestService {
  private readonly repo: VideoKbRepository
  private readonly getSettings: () => AutomationSettings
  private readonly pushWechat?: (text: string) => Promise<boolean>
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(deps: {
    repo: VideoKbRepository
    getSettings: () => AutomationSettings
    pushWechat?: (text: string) => Promise<boolean>
  }) {
    this.repo = deps.repo
    this.getSettings = deps.getSettings
    this.pushWechat = deps.pushWechat
  }

  generateDigest(period: 'daily' | 'weekly' = 'daily'): DigestReport {
    const now = new Date()
    const windowMs = period === 'weekly' ? 7 * 86_400_000 : 24 * 3_600_000
    const cutoffIso = new Date(now.getTime() - windowMs).toISOString()

    const allVideos = this.repo.listVideos({ libraryStatus: 'all', limit: 3000 })
    const recent = allVideos.filter(v => (v.createdAt || '') >= cutoffIso)

    const verifiedRecent = recent.filter(v => (v.libraryStatus ?? 'verified') === 'verified')
    const mergedRecent = recent.filter(v => v.libraryStatus === 'archived' && v.noveltyStatus === 'incremental')
    const quarantinedRecent = recent.filter(v => v.libraryStatus === 'archived' && v.noveltyStatus !== 'incremental')

    const topPicks = [...verifiedRecent]
      .sort((a, b) => (b.qualityScore ?? 3.5) - (a.qualityScore ?? 3.5))
      .slice(0, period === 'weekly' ? 5 : 3)
      .map(v => ({
        id: v.id,
        title: v.title,
        platform: v.platform,
        qualityScore: v.qualityScore ?? 3.5,
        valueTier: v.valueTier ?? 'L2',
        summary: (v.summary || '').slice(0, 120),
        curationNote: v.curationNote || '',
      }))

    const draftSkills = this.repo.listSkills({ status: 'draft' })
      .slice(0, 5)
      .map(s => ({ id: s.id, slug: s.slug, name: s.name }))

    const learningTasks = this.repo.listActiveLearningTodayTasks(3)

    // 遗忘曲线唤醒：从 7–60 天前的正式库高分（>=3.8 或 L3）笔记中挑选 1 条复习
    const minAgeMs = 7 * 86_400_000
    const maxAgeMs = 60 * 86_400_000
    const recallCandidates = allVideos.filter(v => {
      if ((v.libraryStatus ?? 'verified') !== 'verified') return false
      const age = now.getTime() - new Date(v.createdAt).getTime()
      if (!Number.isFinite(age) || age < minAgeMs || age > maxAgeMs) return false
      return (v.qualityScore ?? 3.5) >= 3.8 || v.valueTier === 'L3'
    })
    // 若库龄不足 7 天，兜底从历史高分正式库中挑一条非今日的 L3/高分笔记
    const fallbackRecall = recallCandidates.length > 0
      ? recallCandidates
      : allVideos.filter(v =>
          (v.libraryStatus ?? 'verified') === 'verified'
          && !topPicks.some(t => t.id === v.id)
          && ((v.qualityScore ?? 3.5) >= 3.8 || v.valueTier === 'L3'),
        )

    let recallPick: DigestReport['recallPick'] = null
    if (fallbackRecall.length > 0) {
      const idx = Math.floor(now.getDate() + now.getMonth() * 31) % fallbackRecall.length
      const picked: VideoRecord = fallbackRecall[idx]!
      const daysAgo = Math.max(1, Math.round((now.getTime() - new Date(picked.createdAt).getTime()) / 86_400_000))
      recallPick = {
        id: picked.id,
        title: picked.title,
        daysAgo,
        qualityScore: picked.qualityScore ?? 3.5,
        valueTier: picked.valueTier ?? 'L2',
        summary: (picked.summary || '').slice(0, 140),
        actionableSteps: (picked.actionableSteps ?? []).slice(0, 3),
      }
    }

    const periodTitle = period === 'weekly' ? '每周知识复盘周报' : '每日知识消化日报'
    const dateLabel = formatLocalDate(now)

    const wxLines: string[] = [
      `📰 多媒体知识库 · ${periodTitle}（${dateLabel}）`,
      `📊 统计：💎 自动收录 ${verifiedRecent.length} 篇｜🔄 自动融合增量 ${mergedRecent.length} 篇｜🛡️ 自动隔离防污染 ${quarantinedRecent.length} 篇`,
    ]
    if (topPicks.length > 0) {
      wxLines.push('', '⭐ 高分精选：')
      topPicks.forEach((p, i) => {
        wxLines.push(`${i + 1}. [${p.valueTier} · ${p.qualityScore}★] ${p.title}`)
        if (p.summary) wxLines.push(`   ${p.summary}`)
      })
    } else {
      wxLines.push('', '今日暂无新收录高分笔记。')
    }
    if (draftSkills.length > 0) {
      wxLines.push('', `🧪 待审草稿 Skill（${draftSkills.length} 个）：${draftSkills.map(s => s.name).join('、')}`)
    }
    if (learningTasks.length > 0) {
      wxLines.push('', '🎓 今日待学计划任务：')
      learningTasks.forEach((lt, idx) => {
        wxLines.push(`${idx + 1}. [${lt.topicName} · ${lt.progressPct}%] ${lt.phase} - ${lt.title}（约 ${lt.estimatedMinutes} 分钟）`)
      })
    }
    if (recallPick) {
      wxLines.push(
        '',
        `🕰️ 遗忘曲线唤醒（${recallPick.daysAgo} 天前收藏 · ${recallPick.valueTier} · ${recallPick.qualityScore}★）：`,
        `《${recallPick.title}》`,
        recallPick.summary,
      )
    }

    const mdLines: string[] = [
      `# 📰 多媒体知识库 · ${periodTitle}（${dateLabel}）`,
      '',
      `- 💎 自动收录正式库：**${verifiedRecent.length} 篇**`,
      `- 🔄 自动融合增量进老笔记：**${mergedRecent.length} 篇**`,
      `- 🛡️ 自动隔离水货/重复：**${quarantinedRecent.length} 篇**`,
      '',
      '## ⭐ 高分精选',
      ...(topPicks.length > 0
        ? topPicks.map((p, i) => `${i + 1}. **[${p.valueTier} · ${p.qualityScore}★] ${p.title}**\n   - ${p.summary}`)
        : ['- 暂无新收录高分笔记']),
      '',
      ...(draftSkills.length > 0
        ? ['## 🧪 待审安装 Skill', ...draftSkills.map(s => `- **${s.name}** (\`${s.slug}\`)`), '']
        : []),
      ...(learningTasks.length > 0
        ? [
            '## 🎓 今日待学计划任务',
            ...learningTasks.map((lt, i) => `${i + 1}. **[${lt.topicName} · 进度 ${lt.progressPct}%]** ${lt.phase} — ${lt.title}（预计 ${lt.estimatedMinutes} 分钟）`),
            '',
          ]
        : []),
      ...(recallPick
        ? [
            `## 🕰️ 遗忘曲线唤醒（${recallPick.daysAgo} 天前收藏）`,
            `- **《${recallPick.title}》**（${recallPick.valueTier} · ${recallPick.qualityScore}★）`,
            `- ${recallPick.summary}`,
            ...(recallPick.actionableSteps.length > 0
              ? recallPick.actionableSteps.map((st, i) => `  ${i + 1}. ${st}`)
              : []),
          ]
        : []),
    ]

    return {
      period,
      generatedAt: now.toISOString(),
      dateLabel,
      verifiedNewCount: verifiedRecent.length,
      mergedCount: mergedRecent.length,
      quarantinedCount: quarantinedRecent.length,
      topPicks,
      draftSkills,
      learningTasks,
      recallPick,
      markdownText: mdLines.join('\n'),
      wechatText: wxLines.join('\n'),
    }
  }

  async pushNow(period: 'daily' | 'weekly' = 'daily'): Promise<{ report: DigestReport; pushed: boolean }> {
    const report = this.generateDigest(period)
    let pushed = false
    if (this.pushWechat) {
      pushed = await this.pushWechat(report.wechatText).catch(() => false)
    }
    return { report, pushed }
  }

  startScheduler(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.tick()
    }, 10 * 60 * 1000)
    this.timer.unref?.()
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  async tick(now = new Date()): Promise<void> {
    const cfg = this.getSettings()
    if (cfg.digestSchedule === 'off' || !this.pushWechat) return

    const [hhRaw, mmRaw] = (cfg.digestTime || '21:00').split(':')
    const targetH = Math.min(23, Math.max(0, Number(hhRaw) || 21))
    const targetM = Math.min(59, Math.max(0, Number(mmRaw) || 0))
    const nowMins = now.getHours() * 60 + now.getMinutes()
    const targetMins = targetH * 60 + targetM
    if (nowMins < targetMins || nowMins > targetMins + 30) return

    const today = formatLocalDate(now)
    const shouldDaily = cfg.digestSchedule === 'daily' || cfg.digestSchedule === 'both'
    const shouldWeekly = (cfg.digestSchedule === 'weekly' || cfg.digestSchedule === 'both') && now.getDay() === 0

    if (shouldWeekly) {
      const lastW = this.repo.getSetting<string>(LAST_WEEKLY_KEY)
      if (lastW !== today) {
        const res = await this.pushNow('weekly')
        if (res.pushed) this.repo.setSetting(LAST_WEEKLY_KEY, today)
        return
      }
    }
    if (shouldDaily) {
      const lastD = this.repo.getSetting<string>(LAST_DAILY_KEY)
      if (lastD !== today) {
        const res = await this.pushNow('daily')
        if (res.pushed) this.repo.setSetting(LAST_DAILY_KEY, today)
      }
    }
  }
}
