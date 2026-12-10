/* ---------- Module 1: Knowledge Consolidation Preview & Apply ---------- */
let currentConsolidationPlan = null

function openConsolidateModal() {
  document.getElementById('consolidateBackdrop').classList.remove('hidden')
  scanConsolidation(true)
}

function closeConsolidateModal() {
  document.getElementById('consolidateBackdrop').classList.add('hidden')
}

async function scanConsolidation(useAi = true) {
  const body = document.getElementById('consolidateBody')
  const sumEl = document.getElementById('consolidateSummaryText')
  const applyBtn = document.getElementById('btnApplyConsolidate')
  if (applyBtn) applyBtn.disabled = true
  if (sumEl) sumEl.textContent = '正在扫描全库实体、同义词与上下位森林关系...'
  body.innerHTML = '<div class="check-card" style="padding:28px;text-align:center;">🔍 正在运行规则引擎 + AI 图书情报学叙词表扫描，请稍候...</div>'
  const res = await api('/consolidate/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ useAi }),
  })
  if (!res.ok || !res.plan) {
    body.innerHTML = `<div class="meta" style="color:var(--red);padding:20px;">扫描失败：${escHtml(res.error?.message || '未知错误')}</div>`
    return
  }
  currentConsolidationPlan = res.plan
  const p = res.plan
  const total = p.merges.length + p.hierarchies.length + p.prunes.length
  if (sumEl) {
    sumEl.textContent = `已扫描 ${p.totalEntities} 个知识点${p.usedAi ? '（规则 + AI 语义）' : '（规则引擎）'}：建议合并 ${p.merges.length} 组 · 补上下位 ${p.hierarchies.length} 条 · 疑似噪点 ${p.prunes.length} 个`
  }
  if (total === 0) {
    body.innerHTML = '<div class="check-card" style="padding:28px;text-align:center;">✅ 你的知识库非常整洁！暂未发现需要合并的同义词、缺失上下位关系或孤立噪点词。</div>'
    return
  }
  if (applyBtn) applyBtn.disabled = false
  body.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:14px;">
      ${p.merges.length ? `
        <div class="drawer-sec">
          <h4>🔗 同义实体合并建议 (${p.merges.length})</h4>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${p.merges.map((m, i) => `
              <label class="check-card" style="flex-direction:row;align-items:flex-start;gap:10px;cursor:pointer;">
                <input type="checkbox" class="cons-merge-cb" data-idx="${i}" checked style="margin-top:3px;accent-color:var(--accent);" />
                <div style="flex:1;">
                  <div class="row" style="justify-content:flex-start;gap:6px;flex-wrap:wrap;">
                    <span class="badge">${escHtml(m.sourceName)} (${m.sourceVideoCount}篇)</span>
                    <span>→ 合并到 →</span>
                    <span class="badge green">${escHtml(m.targetName)} (${m.targetVideoCount}篇)</span>
                    <span class="meta">${m.confidence === 'high' ? '高置信' : 'AI 推荐'}</span>
                  </div>
                  <div class="meta" style="margin-top:4px;">${escHtml(m.reason)}</div>
                </div>
              </label>
            `).join('')}
          </div>
        </div>
      ` : ''}

      ${p.hierarchies.length ? `
        <div class="drawer-sec">
          <h4>🌳 知识森林上下位补全（BT / NT · ${p.hierarchies.length}）</h4>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${p.hierarchies.map((h, i) => `
              <label class="check-card" style="flex-direction:row;align-items:flex-start;gap:10px;cursor:pointer;">
                <input type="checkbox" class="cons-hier-cb" data-idx="${i}" checked style="margin-top:3px;accent-color:var(--purple);" />
                <div style="flex:1;">
                  <div class="row" style="justify-content:flex-start;gap:6px;flex-wrap:wrap;">
                    <span class="badge accent">${escHtml(h.childName)}</span>
                    <span>属于 (SUBTOPIC_OF) →</span>
                    <span class="badge green">${escHtml(h.parentName)}</span>
                  </div>
                  <div class="meta" style="margin-top:4px;">${escHtml(h.reason)}</div>
                </div>
              </label>
            `).join('')}
          </div>
        </div>
      ` : ''}

      ${p.prunes.length ? `
        <div class="drawer-sec">
          <h4>🧹 疑似孤立噪点词（默认不勾选，可按需勾选清理 · ${p.prunes.length}）</h4>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${p.prunes.map((pr, i) => `
              <label class="check-card" style="flex-direction:row;align-items:flex-start;gap:10px;cursor:pointer;">
                <input type="checkbox" class="cons-prune-cb" data-idx="${i}" style="margin-top:3px;accent-color:var(--red);" />
                <div style="flex:1;">
                  <div class="row" style="justify-content:flex-start;gap:6px;">
                    <strong>${escHtml(pr.name)}</strong>
                    <span class="meta">关联 ${pr.videoCount} 篇</span>
                  </div>
                  <div class="meta" style="margin-top:3px;">${escHtml(pr.reason)}</div>
                </div>
              </label>
            `).join('')}
          </div>
        </div>
      ` : ''}
    </div>
  `
}

async function applyConsolidation() {
  if (!currentConsolidationPlan) return
  const merges = [...document.querySelectorAll('.cons-merge-cb:checked')].map(cb => {
    const m = currentConsolidationPlan.merges[Number(cb.dataset.idx)]
    return { sourceEntityId: m.sourceEntityId, targetEntityId: m.targetEntityId }
  })
  const hierarchies = [...document.querySelectorAll('.cons-hier-cb:checked')].map(cb => {
    const h = currentConsolidationPlan.hierarchies[Number(cb.dataset.idx)]
    return { childEntityId: h.childEntityId, parentEntityId: h.parentEntityId, parentName: h.parentName, reason: h.reason }
  })
  const pruneEntityIds = [...document.querySelectorAll('.cons-prune-cb:checked')].map(cb => {
    return currentConsolidationPlan.prunes[Number(cb.dataset.idx)].entityId
  })
  if (!merges.length && !hierarchies.length && !pruneEntityIds.length) {
    toast('请至少勾选 1 项整理操作', 'err')
    return
  }
  const btn = document.getElementById('btnApplyConsolidate')
  if (btn) { btn.disabled = true; btn.textContent = '执行中...' }
  try {
    const res = await api('/consolidate/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ merges, hierarchies, pruneEntityIds }),
    })
    if (res.ok && res.result) {
      const r = res.result
      toast(`整理完成：合并 ${r.mergedCount} 组 · 补上下位 ${r.hierarchyAddedCount} 条 · 清理 ${r.prunedCount} 个噪点`, 'ok')
      closeConsolidateModal()
      await loadOverview()
      await loadEntities()
      await loadGraph()
    } else {
      toast(res.error?.message || '执行整理失败', 'err')
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '✨ 执行所选整理' }
  }
}

/* ---------- Module 3: Evergreen Topic Wiki / MOC ---------- */
let currentWikiEntityId = ''
let currentWikiRecord = null
let currentWikiMarkdownPath = ''

function closeWikiModal() {
  document.getElementById('wikiBackdrop').classList.add('hidden')
}

function copyCurrentWikiMd() {
  if (!currentWikiRecord?.markdownBody) { toast('请先生成常青主题 Wiki', 'err'); return }
  copyText(currentWikiRecord.markdownBody)
}

async function openEvergreenWiki(entityId) {
  currentWikiEntityId = entityId
  currentWikiRecord = null
  currentWikiMarkdownPath = ''
  document.getElementById('wikiBackdrop').classList.remove('hidden')
  const body = document.getElementById('wikiModalBody')
  body.innerHTML = '<div class="meta" style="padding:28px;text-align:center;">正在加载常青主题 Wiki...</div>'
  const res = await api('/wikis/' + encodeURIComponent(entityId))
  if (!res.ok) {
    body.innerHTML = `<div class="meta" style="color:var(--red);padding:20px;">加载失败：${escHtml(res.error || '未知错误')}</div>`
    return
  }
  currentWikiMarkdownPath = res.markdownPath || ''
  document.getElementById('wikiModalTitle').textContent = `📖 常青主题 Wiki · ${res.entity.name}`
  if (!res.wiki) {
    body.innerHTML = `
      <div class="check-card" style="padding:28px;text-align:center;gap:12px;">
        <div style="font-size:15px;font-weight:650;">「${escHtml(res.entity.name)}」尚未生成常青主题汇总页</div>
        <div class="meta">当前该主题树下共聚合 <strong>${res.treeVideoCount} 篇</strong>笔记（覆盖 ${res.subtopicCount} 个下位子知识点 NT）。</div>
        <div>
          <button class="btn primary" onclick="generateCurrentWiki(false)">✨ 立即生成常青主题 Wiki 并同步 Obsidian</button>
        </div>
      </div>
    `
    return
  }
  renderWikiRecord(res.wiki, res.videos || [])
}

function renderWikiRecord(wiki, videos) {
  currentWikiRecord = wiki
  const body = document.getElementById('wikiModalBody')
  body.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:14px;">
      ${wiki.isDirty ? `
        <div class="welcome-strip" style="margin:0;">
          <div><strong>🆕 检测到 ${wiki.pendingNewVideos || 1} 篇新笔记待融合</strong><br /><span>点击右上角「🔄 增量融合更新」即可将最新笔记融入这份常青知识页。</span></div>
          <button class="btn sm primary" onclick="generateCurrentWiki(false)">立即增量融合</button>
        </div>
      ` : ''}
      <div class="row" style="flex-wrap:wrap;gap:8px;">
        <div style="font-size:18px;font-weight:700;">${escHtml(wiki.title)}</div>
        <span class="badge green">已聚合 ${wiki.sourceCount} 篇笔记 · 已同步 Obsidian 02_Evergreen_Wiki/</span>
      </div>
      <div class="drawer-sec">
        <h4>一、主题综述</h4>
        <div style="font-size:13.5px;color:var(--text-2);line-height:1.8;">${escHtml(wiki.summary)}</div>
      </div>
      ${(wiki.consensusPoints && wiki.consensusPoints.length) ? `
        <div class="drawer-sec">
          <h4>二、核心共识与方法论</h4>
          <ul class="points-list">${wiki.consensusPoints.map(p => `<li>${escHtml(p)}</li>`).join('')}</ul>
        </div>
      ` : ''}
      ${(wiki.perspectives && wiki.perspectives.length) ? `
        <div class="drawer-sec">
          <h4>三、多视角与方案对比</h4>
          <div class="enrich-grid">
            ${wiki.perspectives.map(p => `
              <div class="enrich-card">
                <strong style="font-size:13px;">${escHtml(p.angle)}</strong>
                <div style="font-size:12.5px;color:var(--text-2);line-height:1.6;">${escHtml(p.detail)}</div>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}
      ${(wiki.commandsAndTools && wiki.commandsAndTools.length) ? `
        <div class="drawer-sec">
          <h4>四、关联工具、命令与开源项目</h4>
          <ul class="points-list">${wiki.commandsAndTools.map(t => `<li>${escHtml(t)}</li>`).join('')}</ul>
        </div>
      ` : ''}
      ${videos.length ? `
        <div class="drawer-sec">
          <h4>五、聚合来源笔记 (${videos.length})</h4>
          <div style="display:flex;flex-direction:column;gap:6px;">
            ${videos.map(v => `
              <div class="kv-row" style="cursor:pointer;" onclick="closeWikiModal();openVideoDetail(${escJs(v.id)})">
                <span>📖 ${escHtml(v.title)} <span class="badge" style="margin-left:4px;">${escHtml(v.matchedEntityName || '')}</span></span>
                <span class="meta">${escHtml(v.accountName || '')} · 查详情 →</span>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}
    </div>
  `
}

async function generateCurrentWiki(force = false) {
  if (!currentWikiEntityId) return
  const body = document.getElementById('wikiModalBody')
  const btn = document.getElementById(force ? 'btnForceWiki' : 'btnRefreshWiki')
  if (btn) btn.disabled = true
  body.innerHTML = '<div class="check-card" style="padding:28px;text-align:center;">✨ 正在聚合该主题及全部下位子知识点的笔记并生成常青知识页，请稍候...</div>'
  try {
    const res = await api('/wikis/' + encodeURIComponent(currentWikiEntityId) + '/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force }),
    })
    if (res.ok && res.wiki) {
      toast('常青主题 Wiki 已更新并同步至 Obsidian 02_Evergreen_Wiki/', 'ok')
      await loadOverview()
      const detail = await api('/wikis/' + encodeURIComponent(currentWikiEntityId))
      renderWikiRecord(res.wiki, detail.videos || [])
      renderEntityRail()
    } else {
      toast(res.error?.message || '生成失败', 'err')
    }
  } finally {
    if (btn) btn.disabled = false
  }
}

/* ---------- Phase 3: NotebookLM RAG Chat Drawer ---------- */
const chatHistory = []
async function openChatDrawer() {
  if (!state.overview) await loadOverview()
  const fill = (id, list, defText, cur) => {
    document.getElementById(id).innerHTML = `<option value="">${escHtml(defText)}</option>` +
      (list || []).map(x => `<option value="${escHtml(x.id)}" ${x.id === cur ? 'selected' : ''}>${escHtml(x.name)}</option>`).join('')
  }
  fill('chatScopeTopic', state.overview?.topics, '全部专题', state.topicId)
  fill('chatScopeCat', state.overview?.categories, '全部知识领域', state.categoryId)
  document.getElementById('chatBackdrop').classList.remove('hidden')
  setTimeout(() => document.getElementById('chatInput')?.focus(), 50)
}
function closeChatDrawer() { document.getElementById('chatBackdrop').classList.add('hidden') }
function clearChatHistory() {
  chatHistory.length = 0
  document.getElementById('chatMessages').innerHTML = '<div class="meta">对话已清空，请输入新问题。</div>'
}
function renderCitationText(text, citations) {
  const escaped = escHtml(text).replace(/\n/g, '<br>')
  return escaped.replace(/\[来源(\d+)\]/g, (_, n) => {
    const c = (citations || []).find(item => item.index === Number(n))
    if (!c) return `[来源${n}]`
    return `<span class="entity-pill" style="padding:1px 6px;font-size:11px;margin:0 2px;" onclick="closeChatDrawer();openVideoDetail(${escJs(c.videoId)})" title="${escHtml(c.title)}">来源${n}</span>`
  })
}
async function sendChatMessage() {
  const inp = document.getElementById('chatInput')
  const q = inp.value.trim()
  if (!q) return
  inp.value = ''
  const box = document.getElementById('chatMessages')
  box.innerHTML += `<div class="check-card" style="background:var(--accent-soft);border-color:var(--accent-line);align-self:flex-end;max-width:88%;"><strong>我：</strong>${escHtml(q)}</div>`
  const loadingId = 'chat-load-' + Date.now()
  box.innerHTML += `<div id="${loadingId}" class="check-card"><span class="meta">正在检索知识库并整理回答...</span></div>`
  box.scrollTop = box.scrollHeight

  const btn = document.getElementById('chatSendBtn')
  btn.disabled = true
  try {
    const res = await api('/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: q,
        history: chatHistory.slice(-6),
        topicId: document.getElementById('chatScopeTopic').value || undefined,
        categoryId: document.getElementById('chatScopeCat').value || undefined,
      }),
    })
    const el = document.getElementById(loadingId)
    if (!res.ok) throw new Error(res.error?.message || '问答失败')
    const r = res.result
    chatHistory.push({ role: 'user', content: q }, { role: 'assistant', content: r.answer })
    if (el) {
      el.innerHTML = `
        <div class="row"><strong style="color:var(--accent-ink);">AI 知识库助教</strong><span class="badge">参考 ${Number(r.usedVideoCount)} 篇笔记</span></div>
        <div style="font-size:13px;color:var(--text);line-height:1.65;">${renderCitationText(r.answer, r.citations)}</div>
        ${(r.citations && r.citations.length) ? `
          <div style="margin-top:6px;padding-top:6px;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:6px;">
            ${r.citations.map(c => `<span class="entity-pill" onclick="closeChatDrawer();openVideoDetail(${escJs(c.videoId)})">[来源${c.index}] ${escHtml(c.title.slice(0, 22))}</span>`).join('')}
          </div>
        ` : ''}
      `
    }
    box.scrollTop = box.scrollHeight
  } catch (err) {
    const el = document.getElementById(loadingId)
    if (el) el.innerHTML = `<span style="color:var(--red);">${escHtml(err.message || String(err))}</span>`
  } finally {
    btn.disabled = false
  }
}

async function importBackupFile(file) {
  if (!file) return
  if (!confirm(`确定导入备份包「${file.name}」吗？将覆盖当前知识库并恢复备份中的所有笔记与图谱。`)) return
  try {
    const r = await fetch(API + '/backup/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    })
    const json = await r.json()
    if (!r.ok || !json.ok) throw new Error(json.error?.message || '导入失败')
    toast(`备份恢复成功！已恢复 ${json.restored?.restoredVideos ?? 0} 篇笔记`, 'ok')
    await loadOverview()
    switchView('notes')
  } catch (err) {
    toast(err.message || String(err), 'err')
  } finally {
    document.getElementById('restoreZipInput').value = ''
  }
}


/* ---------- Auto-Curation Status, Daily/Weekly Digest & Automation Settings ---------- */
let currentDigestPeriod = 'daily'

function setLibraryStatusFilter(status) {
  state.libraryStatus = status || 'verified'
  document.querySelectorAll('#libraryStatusSeg .seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.lib === state.libraryStatus)
  })
  document.getElementById('btnPurgeArchived')?.classList.toggle('hidden', state.libraryStatus !== 'archived')
  runSearch()
}

async function setVideoLibraryStatus(videoId, nextStatus) {
  const res = await api('/videos/' + encodeURIComponent(videoId) + '/curation', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ libraryStatus: nextStatus }),
  })
  if (res.ok) {
    toast(nextStatus === 'verified' ? '💎 已捞回正式知识库并加入 3D 星图' : '🗑️ 已移入隔离区（不污染知识图谱）', 'ok')
    await loadOverview()
    await runSearch()
    if (currentDetailData?.video?.id === videoId) openVideoDetail(videoId)
  } else {
    toast(res.error?.message || '操作失败', 'err')
  }
}

async function purgeArchivedNotes() {
  if (!confirm('确认永久清空隔离区中的所有低分/重复笔记？正式知识库不受任何影响。')) return
  const res = await api('/videos/purge-archived', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  if (res.ok) {
    toast(`🧹 已清空隔离区 ${res.deletedCount || 0} 条笔记`, 'ok')
    await loadOverview()
    await runSearch()
  }
}

function closeDigestModal() {
  document.getElementById('digestBackdrop')?.classList.add('hidden')
}

async function openDigestModal(period = 'daily') {
  currentDigestPeriod = period === 'weekly' ? 'weekly' : 'daily'
  document.getElementById('digestBackdrop').classList.remove('hidden')
  document.getElementById('digestModalTitle').textContent = currentDigestPeriod === 'weekly' ? '📆 每周知识复盘周报' : '📰 每日知识消化日报'
  const body = document.getElementById('digestModalBody')
  body.innerHTML = '<div class="meta" style="padding:24px;text-align:center;">正在生成知识日报...</div>'
  const res = await api('/digest/latest?period=' + currentDigestPeriod)
  if (!res.ok || !res.report) {
    body.innerHTML = '<div class="meta" style="color:var(--red);padding:20px;">生成日报失败</div>'
    return
  }
  const r = res.report
  body.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:12px;">
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;">
        <div class="check-card" style="text-align:center;"><div style="font-size:20px;font-weight:700;color:var(--green);">${r.verifiedNewCount}</div><div class="meta" style="justify-content:center;">💎 自动收录正式库</div></div>
        <div class="check-card" style="text-align:center;"><div style="font-size:20px;font-weight:700;color:var(--accent-ink);">${r.mergedCount}</div><div class="meta" style="justify-content:center;">🔄 自动融合增量</div></div>
        <div class="check-card" style="text-align:center;"><div style="font-size:20px;font-weight:700;color:var(--amber);">${r.quarantinedCount}</div><div class="meta" style="justify-content:center;">🛡️ 自动拦截水货/重复</div></div>
      </div>
      <div class="drawer-sec">
        <h4>⭐ 高分精选 (${r.topPicks.length})</h4>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${r.topPicks.length ? r.topPicks.map(p => `
            <div class="check-card clickable" onclick="closeDigestModal();openVideoDetail(${escJs(p.id)})">
              <div class="row">
                <strong>${escHtml(p.title)}</strong>
                <span class="badge green">⭐ ${p.qualityScore} · ${escHtml(p.valueTier)}</span>
              </div>
              <div style="font-size:12.5px;color:var(--text-2);">${escHtml(p.summary)}</div>
            </div>
          `).join('') : '<div class="meta">当前周期暂无新收录高分笔记</div>'}
        </div>
      </div>
      ${r.recallPick ? `
        <div class="drawer-sec">
          <h4>🕰️ 遗忘曲线唤醒（${r.recallPick.daysAgo} 天前收藏）</h4>
          <div class="check-card clickable" style="border-color:var(--accent-line);" onclick="closeDigestModal();openVideoDetail(${escJs(r.recallPick.id)})">
            <div class="row">
              <strong>《${escHtml(r.recallPick.title)}》</strong>
              <span class="badge accent">⭐ ${r.recallPick.qualityScore} · ${escHtml(r.recallPick.valueTier)}</span>
            </div>
            <div style="font-size:12.5px;color:var(--text-2);">${escHtml(r.recallPick.summary)}</div>
          </div>
        </div>
      ` : ''}
      ${r.draftSkills.length ? `
        <div class="drawer-sec">
          <h4>🧪 待审草稿 Skill (${r.draftSkills.length})</h4>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            ${r.draftSkills.map(s => `<button class="btn sm soft" onclick="closeDigestModal();switchView('skills');openSkillModal(${escJs(s.id)})">🧪 ${escHtml(s.name)}</button>`).join('')}
          </div>
        </div>
      ` : ''}
    </div>
  `
}

async function pushCurrentDigestToWechat() {
  const btn = document.getElementById('btnPushDigestWx')
  if (btn) { btn.disabled = true; btn.textContent = '推送中...' }
  try {
    const res = await api('/digest/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ period: currentDigestPeriod }),
    })
    if (res.ok && res.pushed) toast('📤 已成功推送到你的微信！', 'ok')
    else toast('已生成日报（未检测到活跃微信会话，先给微信机器人发一条消息即可自动激活推送）', 'err')
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '📤 推送到微信' }
  }
}

async function saveAutomationSettings() {
  const res = await api('/settings/automation', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      autoCurateEnabled: document.getElementById('autoCurateCb')?.checked !== false,
      autoDistillL3Skill: document.getElementById('autoDistillL3Cb')?.checked !== false,
      digestSchedule: document.getElementById('autoDigestSchedule')?.value || 'daily',
      digestTime: document.getElementById('autoDigestTime')?.value || '21:00',
    }),
  })
  if (res.ok) toast('✅ 全自动防污染与日报策略已保存生效', 'ok')
  else toast('保存失败', 'err')
}

