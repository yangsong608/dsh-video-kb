import crypto from 'node:crypto'
import type {
  ExamDifficulty,
  LearningExamGradingItem,
  LearningExamQuestion,
  LearningExamRecord,
  LearningPlanRecord,
  LearningPlanStep,
  VideoRecord,
} from '../shared/types.ts'
import type { VideoKbRepository } from '../storage/repository.ts'
import type { TextCompleter } from './direction-researcher.ts'

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const stripped = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }
}

function normalizeChoiceAnswer(ans: string): string {
  const s = ans.trim().toUpperCase()
  const m = s.match(/^([A-D])\b/)
  if (m) return m[1]!
  if (['对', '正确', 'TRUE', 'T', 'YES', '√'].includes(s)) return '正确'
  if (['错', '错误', 'FALSE', 'F', 'NO', '×'].includes(s)) return '错误'
  return ans.trim()
}

export class LearningService {
  private readonly repo: VideoKbRepository
  private readonly completeText: TextCompleter

  constructor(deps: {
    repo: VideoKbRepository
    completeText: TextCompleter
  }) {
    this.repo = deps.repo
    this.completeText = deps.completeText
  }

  /**
   * 生成按前置依赖排序的分阶段学习计划并落库。
   */
  async generatePlan(topicId: string, opts?: {
    targetDays?: number
    dailyMinutes?: number
    goal?: string
  }): Promise<LearningPlanRecord> {
    const topic = this.repo.getTopicById(topicId)
    if (!topic) throw new Error(`学习课程不存在：${topicId}`)
    const targetDays = Math.min(Math.max(Number(opts?.targetDays ?? 7) || 7, 1), 90)
    const dailyMinutes = Math.min(Math.max(Number(opts?.dailyMinutes ?? 30) || 30, 10), 240)
    const goal = (opts?.goal ?? topic.goal ?? '').trim() || `系统掌握「${topic.name}」核心原理与实战能力`
    const videos = this.repo.getTopicVideos(topicId)

    // 利用课程子图谱中的 SUBTOPIC_OF 关系识别上位基础 vs 下位进阶
    const graph = this.repo.getTopicGraphView(topicId)
    const subtopicHints = graph.edges
      .filter(e => e.relation === 'SUBTOPIC_OF')
      .map(e => {
        const src = graph.nodes.find(n => n.id === `${e.sourceType}:${e.sourceId}`)?.label ?? e.sourceId
        const dst = graph.nodes.find(n => n.id === `${e.targetType}:${e.targetId}`)?.label ?? e.targetId
        return `${src} 属于 ${dst}（应先学 ${dst}）`
      })

    const fallbackSteps = this.buildHeuristicPlanSteps(topic.name, videos, targetDays, dailyMinutes)

    const system = [
      '你是资深的个人学习路径规划教练。请基于课程资料和知识点前置依赖关系，为用户拆解一份由浅入深的分阶段学习计划。',
      '严格输出 JSON（不要 markdown 代码块）：',
      '{"steps":[{"phase":"第1阶段 · 基础入门","title":"阶段学习任务标题","objective":"学完后能达成什么","estimatedMinutes":30,"videoIds":["vid1"],"actionTask":"一个具体可执行的动手/复述小练习"}]}',
    ].join('\n')
    const user = [
      `课程名称：${topic.name}`,
      `学习目标：${goal}`,
      `学习周期：${targetDays} 天，每天约 ${dailyMinutes} 分钟`,
      subtopicHints.length > 0 ? `图谱前置依赖关系：\n${subtopicHints.join('\n')}` : '',
      `课程资料（共 ${videos.length} 篇）：\n${videos.slice(0, 20).map((v, i) => `${i + 1}. [id=${v.id}] ${v.title}（${v.valueTier ?? 'L2'}）— ${v.summary.slice(0, 110)}`).join('\n') || '暂无资料'}`,
    ].filter(Boolean).join('\n\n')

    let steps: LearningPlanStep[] = fallbackSteps
    const validVideoIds = new Set(videos.map(v => v.id))
    const raw = await this.completeText(system, user).catch(() => null)
    if (raw) {
      const parsed = extractJsonObject(raw)
      if (parsed && Array.isArray(parsed.steps) && parsed.steps.length > 0) {
        const mapped = (parsed.steps as Array<Record<string, unknown>>).slice(0, 15).map((s, idx) => ({
          id: `step-${idx + 1}-${crypto.randomBytes(3).toString('hex')}`,
          phase: String(s.phase ?? `第 ${idx + 1} 阶段`).trim(),
          title: String(s.title ?? `学习任务 ${idx + 1}`).trim(),
          objective: String(s.objective ?? '').trim(),
          estimatedMinutes: Math.max(10, Number(s.estimatedMinutes) || dailyMinutes),
          videoIds: Array.isArray(s.videoIds)
            ? s.videoIds.map(String).filter(id => validVideoIds.has(id))
            : [],
          actionTask: String(s.actionTask ?? '用自己的话复述核心要点并完成 1 次自测').trim(),
          completed: false,
          completedAt: null,
        }))
        if (mapped.length > 0) steps = mapped
      }
    }

    return this.repo.upsertLearningPlan({
      topicId,
      targetDays,
      dailyMinutes,
      goal,
      steps,
    })
  }

  private buildHeuristicPlanSteps(
    courseName: string,
    videos: VideoRecord[],
    targetDays: number,
    dailyMinutes: number,
  ): LearningPlanStep[] {
    if (videos.length === 0) {
      return [
        {
          id: `step-1-${crypto.randomBytes(3).toString('hex')}`,
          phase: '第 1 阶段 · 基础导入',
          title: `建立「${courseName}」知识框架`,
          objective: '梳理核心概念、术语与整体架构',
          estimatedMinutes: dailyMinutes,
          videoIds: [],
          actionTask: '导入 2–3 篇核心笔记或思维导图并整理核心问题清单',
          completed: false,
          completedAt: null,
        },
        {
          id: `step-2-${crypto.randomBytes(3).toString('hex')}`,
          phase: '第 2 阶段 · 实战复盘',
          title: `完成「${courseName}」首次阶段检测`,
          objective: '通过测验识别薄弱知识点并查漏补缺',
          estimatedMinutes: dailyMinutes,
          videoIds: [],
          actionTask: '完成 1 套学习检测卷并复盘全部错题',
          completed: false,
          completedAt: null,
        },
      ]
    }

    const phaseCount = Math.min(Math.max(2, Math.min(targetDays, 5)), videos.length + 1)
    const chunkSize = Math.max(1, Math.ceil(videos.length / Math.max(1, phaseCount - 1)))
    const steps: LearningPlanStep[] = []
    let cursor = 0
    let idx = 1
    while (cursor < videos.length) {
      const slice = videos.slice(cursor, cursor + chunkSize)
      cursor += chunkSize
      const phaseLabel = idx === 1
        ? `第 ${idx} 阶段 · 基础概念`
        : cursor >= videos.length
          ? `第 ${idx} 阶段 · 进阶实战`
          : `第 ${idx} 阶段 · 核心深化`
      steps.push({
        id: `step-${idx}-${crypto.randomBytes(3).toString('hex')}`,
        phase: phaseLabel,
        title: slice.length === 1 ? `精读《${slice[0]!.title}》` : `攻克 ${slice.length} 篇核心资料（${slice[0]!.title.slice(0, 18)} 等）`,
        objective: slice.map(v => v.keyPoints[0] || v.summary.slice(0, 40)).filter(Boolean).slice(0, 2).join('；') || `掌握本阶段 ${slice.length} 篇资料的核心要点`,
        estimatedMinutes: Math.max(dailyMinutes, slice.length * 15),
        videoIds: slice.map(v => v.id),
        actionTask: slice[0]?.actionableSteps?.[0] || '整理本阶段关键概念对照表并完成阶段检测',
        completed: false,
        completedAt: null,
      })
      idx++
    }
    steps.push({
      id: `step-${idx}-${crypto.randomBytes(3).toString('hex')}`,
      phase: `第 ${idx} 阶段 · 综合验收`,
      title: `「${courseName}」全课程综合考试与错题复盘`,
      objective: '检验全课程知识掌握度达到 80% 以上',
      estimatedMinutes: dailyMinutes,
      videoIds: videos.slice(0, 3).map(v => v.id),
      actionTask: '在「学习检测」Tab 完成一次综合考试，并将错题逐一消灭标记已掌握',
      completed: false,
      completedAt: null,
    })
    return steps
  }

  /**
   * 生成混合题型试卷（单选 + 判断 + 场景简答），支持全课程 / 单阶段 / 错题专项。
   */
  async generateExam(topicId: string, opts?: {
    count?: number
    difficulty?: ExamDifficulty
    stepId?: string
    wrongOnly?: boolean
  }): Promise<LearningExamRecord> {
    const topic = this.repo.getTopicById(topicId)
    if (!topic) throw new Error(`学习课程不存在：${topicId}`)

    const count = Math.min(Math.max(Number(opts?.count ?? 6) || 6, 3), 20)
    const difficulty: ExamDifficulty = (opts?.difficulty === 'basic' || opts?.difficulty === 'intermediate' || opts?.difficulty === 'practical')
      ? opts.difficulty
      : 'intermediate'

    let videos = this.repo.getTopicVideos(topicId)
    let scopeLabel = '全课程'

    if (opts?.stepId) {
      const plan = this.repo.getLearningPlan(topicId)
      const step = plan?.steps.find(s => s.id === opts.stepId)
      if (step) {
        scopeLabel = `${step.phase}：${step.title}`
        if (step.videoIds.length > 0) {
          const idSet = new Set(step.videoIds)
          const filtered = videos.filter(v => idSet.has(v.id))
          if (filtered.length > 0) videos = filtered
        }
      }
    }

    const wrongQuestions = opts?.wrongOnly
      ? this.repo.listWrongQuestions(topicId).filter(w => !w.mastered)
      : []
    if (opts?.wrongOnly) {
      scopeLabel = '错题专项强化'
    }

    const numShort = Math.max(1, Math.round(count * 0.3))
    const numTf = Math.max(1, Math.round(count * 0.2))
    const numMcq = Math.max(1, count - numShort - numTf)

    const fallbackQuestions = this.buildHeuristicQuestions(topic.name, videos, numMcq, numTf, numShort, wrongQuestions)

    const materialContext = videos.slice(0, 12).map((v, i) => [
      `[视频${i + 1} id=${v.id}] 《${v.title}》`,
      `摘要：${v.summary.slice(0, 180)}`,
      v.keyPoints.length > 0 ? `核心要点：${v.keyPoints.slice(0, 4).join('；')}` : '',
      (v.pitfalls ?? []).length > 0 ? `避坑：${(v.pitfalls ?? []).slice(0, 2).join('；')}` : '',
    ].filter(Boolean).join('\n')).join('\n\n')

    const wrongContext = wrongQuestions.length > 0
      ? `优先针对以下未掌握错题重新变式出题：\n${wrongQuestions.slice(0, 8).map((w, i) => `${i + 1}. [${w.knowledgePoint}] ${w.prompt}`).join('\n')}`
      : ''

    const system = [
      '你是严谨的技术与业务考试命题专家。请基于课程资料生成一套混合题型试卷（简体中文）。',
      `题目配比：${numMcq} 道单选题（single_choice，4个选项 A/B/C/D）、${numTf} 道判断题（true_false，correctAnswer 为 "正确" 或 "错误"）、${numShort} 道场景简答题（short_answer）。`,
      '严格输出 JSON（不要 markdown 代码块）：',
      '{"questions":[{"type":"single_choice|true_false|short_answer","prompt":"题干","options":["A. ...","B. ...","C. ...","D. ..."],"correctAnswer":"A 或 正确 或 参考要点","explanation":"详细解析","knowledgePoint":"考察知识点名称","sourceVideoId":"对应视频id或null","points":10}]}',
    ].join('\n')
    const user = [
      `课程：${topic.name}，考察范围：${scopeLabel}，难度：${difficulty}`,
      wrongContext,
      `学习资料：\n${materialContext || '暂无资料，请基于课程名称出基础概念题'}`,
    ].filter(Boolean).join('\n\n')

    let questions: LearningExamQuestion[] = fallbackQuestions
    const validVideoIds = new Set(videos.map(v => v.id))
    const raw = await this.completeText(system, user).catch(() => null)
    if (raw) {
      const parsed = extractJsonObject(raw)
      if (parsed && Array.isArray(parsed.questions) && parsed.questions.length >= 2) {
        const mapped: LearningExamQuestion[] = (parsed.questions as Array<Record<string, unknown>>).slice(0, count).map((q, i) => {
          const typeRaw = String(q.type ?? 'single_choice')
          const type = (typeRaw === 'single_choice' || typeRaw === 'true_false' || typeRaw === 'short_answer')
            ? typeRaw
            : 'single_choice'
          const sourceVideoId = typeof q.sourceVideoId === 'string' && validVideoIds.has(q.sourceVideoId)
            ? q.sourceVideoId
            : (videos[i % Math.max(1, videos.length)]?.id ?? null)
          return {
            id: `q-${i + 1}-${crypto.randomBytes(2).toString('hex')}`,
            type,
            prompt: String(q.prompt ?? `第 ${i + 1} 题`).trim(),
            options: type === 'single_choice'
              ? (Array.isArray(q.options) && q.options.length >= 2 ? q.options.map(String) : ['A. 选项一', 'B. 选项二', 'C. 选项三', 'D. 选项四'])
              : type === 'true_false'
                ? ['正确', '错误']
                : undefined,
            correctAnswer: String(q.correctAnswer ?? (type === 'true_false' ? '正确' : 'A')).trim(),
            explanation: String(q.explanation ?? '').trim(),
            knowledgePoint: String(q.knowledgePoint ?? topic.name).trim(),
            sourceVideoId,
            points: Number(q.points) > 0 ? Number(q.points) : (type === 'short_answer' ? 20 : 10),
          }
        })
        if (mapped.length > 0) questions = mapped
      }
    }

    const title = `${topic.name} · ${scopeLabel}测验（${new Date().toISOString().slice(5, 16).replace('T', ' ')}）`
    return this.repo.createLearningExam({
      topicId,
      title,
      difficulty,
      scopeLabel,
      questions,
    })
  }

  private buildHeuristicQuestions(
    courseName: string,
    videos: VideoRecord[],
    numMcq: number,
    numTf: number,
    numShort: number,
    wrongQuestions: Array<{ knowledgePoint: string; prompt: string; correctAnswer: string; explanation: string; sourceVideoId?: string | null }>,
  ): LearningExamQuestion[] {
    const questions: LearningExamQuestion[] = []
    let idx = 1

    const pickVideo = (i: number): VideoRecord | null => (videos.length > 0 ? videos[i % videos.length]! : null)

    for (let i = 0; i < numMcq; i++) {
      const v = pickVideo(i)
      const kp = wrongQuestions[i]?.knowledgePoint || v?.keyPoints?.[0]?.slice(0, 24) || `${courseName} 核心概念 ${i + 1}`
      const correctText = v?.keyPoints?.[0] || v?.summary?.slice(0, 60) || `围绕「${courseName}」建立结构化认知与落地验证`
      questions.push({
        id: `q-${idx++}-${crypto.randomBytes(2).toString('hex')}`,
        type: 'single_choice',
        prompt: v
          ? `关于《${v.title}》的核心内容，以下哪项表述最准确？`
          : `在「${courseName}」的实践中，以下哪项做法最符合核心原则？`,
        options: [
          `A. ${correctText}`,
          'B. 无需验证直接全量上线，忽略异常回滚机制',
          'C. 仅凭主观经验即可，不需要参考指标与结构化步骤',
          'D. 以上说法均完全错误',
        ],
        correctAnswer: 'A',
        explanation: v ? `原笔记《${v.title}》核心摘要：${v.summary.slice(0, 140)}` : `选项 A 准确概括了「${courseName}」的核心实践要点。`,
        knowledgePoint: kp,
        sourceVideoId: v?.id ?? null,
        points: 10,
      })
    }

    for (let i = 0; i < numTf; i++) {
      const v = pickVideo(i + numMcq)
      const kp = v?.keyPoints?.[1]?.slice(0, 24) || `${courseName} 关键判断`
      questions.push({
        id: `q-${idx++}-${crypto.randomBytes(2).toString('hex')}`,
        type: 'true_false',
        prompt: v
          ? `判断正误：《${v.title}》强调了“${(v.keyPoints[0] || v.summary).slice(0, 60)}”这一核心要点。`
          : `判断正误：学习「${courseName}」时，结合实际案例与阶段检测比单纯收藏资料更有效。`,
        options: ['正确', '错误'],
        correctAnswer: '正确',
        explanation: v ? `正确。详见原笔记《${v.title}》。` : '正确，主动输出与测验是巩固知识的关键。',
        knowledgePoint: kp,
        sourceVideoId: v?.id ?? null,
        points: 10,
      })
    }

    for (let i = 0; i < numShort; i++) {
      const v = pickVideo(i + numMcq + numTf)
      const kp = v?.title?.slice(0, 24) || `${courseName} 实战应用`
      const refAns = v
        ? [v.summary.slice(0, 120), ...(v.actionableSteps ?? []).slice(0, 2), ...(v.keyPoints ?? []).slice(0, 2)].filter(Boolean).join('；')
        : `说明「${courseName}」的核心原理、适用场景与关键落地步骤。`
      questions.push({
        id: `q-${idx++}-${crypto.randomBytes(2).toString('hex')}`,
        type: 'short_answer',
        prompt: v
          ? `【场景应用】请结合《${v.title}》，简述在真实工作场景中你会如何落地该方案，并指出 1 个需要规避的坑。`
          : `【场景应用】请结合你的业务场景，简述如何落地「${courseName}」并衡量效果。`,
        correctAnswer: refAns,
        explanation: `参考要点：${refAns}`,
        knowledgePoint: kp,
        sourceVideoId: v?.id ?? null,
        points: 20,
      })
    }

    return questions
  }

  /**
   * 交卷与混合阅卷：单选/判断毫秒级精确判分，场景简答题走 AI 语义阅卷（含关键词兜底）。
   */
  async submitAndGradeExam(examId: string, answers: Record<string, string>): Promise<LearningExamRecord> {
    const exam = this.repo.getLearningExamById(examId)
    if (!exam) throw new Error(`试卷不存在：${examId}`)

    const grading: LearningExamGradingItem[] = []
    const weakSet = new Set<string>()
    let totalScore = 0
    let maxScore = 0

    for (const q of exam.questions) {
      const userAns = String(answers[q.id] ?? '').trim()
      maxScore += q.points

      if (q.type === 'single_choice' || q.type === 'true_false') {
        const expected = normalizeChoiceAnswer(q.correctAnswer)
        const actual = normalizeChoiceAnswer(userAns)
        const correct = actual !== '' && actual === expected
        const pts = correct ? q.points : 0
        totalScore += pts
        if (!correct) weakSet.add(q.knowledgePoint)
        grading.push({
          questionId: q.id,
          userAnswer: userAns,
          correct,
          score: pts,
          maxScore: q.points,
          feedback: correct
            ? '回答正确！'
            : `回答有误（你的答案：${userAns || '未作答'}，正确答案：${expected}）。${q.explanation}`,
          mastered: false,
        })
        continue
      }

      // 场景简答题：先尝试 AI 语义阅卷，无模型时走关键词覆盖启发式打分
      const shortGrade = await this.gradeShortAnswer(q, userAns)
      totalScore += shortGrade.score
      if (!shortGrade.correct) weakSet.add(q.knowledgePoint)
      grading.push({
        questionId: q.id,
        userAnswer: userAns,
        correct: shortGrade.correct,
        score: shortGrade.score,
        maxScore: q.points,
        feedback: shortGrade.feedback,
        mastered: false,
      })
    }

    const updated = this.repo.updateLearningExamGrading(
      examId,
      answers,
      grading,
      Math.round(totalScore * 10) / 10,
      maxScore,
      Array.from(weakSet),
    )
    if (!updated) throw new Error(`更新阅卷结果失败：${examId}`)
    return updated
  }

  private async gradeShortAnswer(
    q: LearningExamQuestion,
    userAns: string,
  ): Promise<{ score: number; correct: boolean; feedback: string }> {
    if (!userAns) {
      return { score: 0, correct: false, feedback: `未作答。参考答案：${q.correctAnswer}` }
    }

    const system = [
      '你是严格但友善的阅卷导师。请对比题干、参考答案与学员作答，按语义理解程度打分（0 到满分）。',
      '严格输出 JSON（不要 markdown 代码块）：',
      `{"score": 0到${q.points}之间的数字, "feedback": "简洁精准的逐点点评（指出答对的点与遗漏的点）"}`,
    ].join('\n')
    const user = [
      `题干：${q.prompt}`,
      `满分：${q.points} 分`,
      `参考答案：${q.correctAnswer}`,
      `学员作答：${userAns}`,
    ].join('\n')

    const raw = await this.completeText(system, user).catch(() => null)
    if (raw) {
      const parsed = extractJsonObject(raw)
      if (parsed && typeof parsed.score === 'number' && Number.isFinite(parsed.score)) {
        const clamped = Math.min(Math.max(Math.round(parsed.score), 0), q.points)
        const correct = clamped >= Math.ceil(q.points * 0.6)
        return {
          score: clamped,
          correct,
          feedback: String(parsed.feedback ?? '').trim() || (correct ? '回答抓住了核心要点。' : `回答不够完整，参考答案：${q.correctAnswer}`),
        }
      }
    }

    // 启发式关键词覆盖兜底（中英文分词）
    const refTokens = Array.from(new Set(
      (q.correctAnswer.match(/[\u4e00-\u9fa5]{2,}|[a-zA-Z0-9_-]{3,}/g) ?? []).map(s => s.toLowerCase()),
    )).slice(0, 12)
    const ansLower = userAns.toLowerCase()
    const matched = refTokens.filter(t => ansLower.includes(t))
    const ratio = refTokens.length > 0 ? matched.length / Math.min(refTokens.length, 5) : (userAns.length >= 20 ? 0.8 : 0.4)
    const score = Math.min(q.points, Math.max(Math.round(q.points * Math.min(1, ratio)), userAns.length >= 15 ? Math.round(q.points * 0.4) : 0))
    const correct = score >= Math.ceil(q.points * 0.6)
    return {
      score,
      correct,
      feedback: correct
        ? `回答覆盖了核心要点（得分 ${score}/${q.points}）。参考答案：${q.correctAnswer}`
        : `要点覆盖不足（得分 ${score}/${q.points}）。建议补充参考答案中的关键步骤与避坑点：${q.correctAnswer}`,
    }
  }
}
