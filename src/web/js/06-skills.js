/* ---------- Agent Skill Library (Distill / Edit / Install to DSH / Evolve / Export ZIP) ---------- */
let skillsCache = []
let skillStatusFilter = ''
let activeSkillDetail = null
let activeSkillTab = 'skillmd'

function setSkillStatusFilter(st) {
  skillStatusFilter = st
  document.querySelectorAll('#skillStatusSeg .seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.status === st)
  })
  renderSkillsList()
}

async function loadSkills() {
  const res = await api('/skills')
  if (!res.ok) return
  skillsCache = res.skills || []
  const skBadge = document.getElementById('skillsCountBadge')
  if (skBadge) skBadge.textContent = skillsCache.length
  renderSkillsList()
}

function renderSkillsList() {
  const grid = document.getElementById('skillsGrid')
  if (!grid) return
  const q = (document.getElementById('skillSearchInput')?.value || '').trim().toLowerCase()
  const list = skillsCache.filter(s =>
    (!skillStatusFilter || s.status === skillStatusFilter)
    && (!q || s.name.toLowerCase().includes(q) || s.slug.toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q))
  )
  if (!list.length) {
    grid.innerHTML = `
      <div class="empty-hero" style="grid-column:1/-1;">
        <h2>🧪 Skill 技能库暂无技能</h2>
        <p>你可以在微信转发链接时加上 <code>#skill</code>（或发 <code>/skill 链接</code>），在采集弹窗勾选「自动蒸馏 Skill」，或在任意笔记详情页点击「🧪 蒸馏为 Skill」生成标准 Agent Skill。</p>
        <button class="btn primary" onclick="openMultiDistillModal()">✨ 立即从已有笔记蒸馏第 1 个 Skill</button>
      </div>
    `
    return
  }
  grid.innerHTML = list.map(s => `
    <article class="card clickable" onclick="openSkillModal(${escJs(s.id)})">
      <div class="row">
        <div class="row" style="gap:6px;flex-wrap:wrap;">
          <span class="badge ${s.status === 'installed' ? 'green' : 'amber'}">${s.status === 'installed' ? '✅ 已安装到 DSH' : '📝 草稿待审阅'}</span>
          <span class="badge">v${Number(s.version || 1)}</span>
        </div>
        <span class="meta">来源 ${(s.sourceVideoIds || []).length} 篇</span>
      </div>
      <div class="card-title">${escHtml(s.name)}</div>
      <div class="meta" style="font-family:var(--font-mono);color:var(--accent-ink);">slug: ${escHtml(s.slug)}</div>
      <div class="card-summary">${escHtml(s.description || '')}</div>
      <div class="tags">${(s.tags || []).slice(0, 4).map(t => `<span class="tag">#${escHtml(t)}</span>`).join('')}</div>
      <div class="row" style="margin-top:auto;padding-top:8px;border-top:1px solid var(--line);gap:6px;" onclick="event.stopPropagation()">
        <button class="btn sm primary" onclick="openSkillModal(${escJs(s.id)})">📄 查看 / 编辑</button>
        ${s.status === 'installed'
          ? `<button class="btn sm" onclick="uninstallSkill(${escJs(s.id)})">卸载</button>`
          : `<button class="btn sm soft" onclick="installSkill(${escJs(s.id)})">🚀 安装到 DSH</button>`}
        <a class="btn sm" href="${API}/skills/${encodeURIComponent(s.id)}/export-zip" target="_blank">📦 ZIP</a>
      </div>
    </article>
  `).join('')
}

async function distillSkillFromVideo(videoId) {
  const btn = document.getElementById('btnDistillVideoSkill')
  if (btn) { btn.disabled = true; btn.textContent = '🧪 蒸馏中...' }
  try {
    const res = await api('/skills/distill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoIds: [videoId] }),
    })
    if (res.ok && res.skill) {
      toast(`已蒸馏生成 Skill：《${res.skill.name}》`, 'ok')
      await loadOverview()
      await loadSkills()
      openSkillModal(res.skill.id)
    } else {
      toast(res.error?.message || '蒸馏 Skill 失败', 'err')
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🧪 蒸馏为 Skill' }
  }
}

function closeSkillModal() {
  document.getElementById('skillModalBackdrop').classList.add('hidden')
}

async function openSkillModal(skillId, tab = 'skillmd') {
  activeSkillTab = tab
  document.getElementById('skillModalBackdrop').classList.remove('hidden')
  const body = document.getElementById('skillModalBody')
  body.innerHTML = '<div class="meta" style="padding:28px;text-align:center;">正在加载 Skill 详情...</div>'
  const res = await api('/skills/' + encodeURIComponent(skillId))
  if (!res.ok || !res.skill) {
    body.innerHTML = '<div class="meta" style="color:var(--red);padding:20px;">读取 Skill 失败</div>'
    return
  }
  activeSkillDetail = res
  renderSkillModal()
}

function renderSkillModal() {
  if (!activeSkillDetail?.skill) return
  const s = activeSkillDetail.skill
  const srcVideos = activeSkillDetail.sourceVideos || []
  document.getElementById('skillModalTitle').textContent = `🧪 ${s.name} (${s.slug} · v${s.version})`
  document.getElementById('skillModalActions').innerHTML = `
    <button class="btn sm primary" onclick="saveSkillEdits()">💾 保存修改</button>
    ${s.status === 'installed'
      ? `<button class="btn sm" onclick="uninstallSkill(${escJs(s.id)})">已安装 · 卸载</button>`
      : `<button class="btn sm soft" onclick="installSkill(${escJs(s.id)})">🚀 安装到 ~/.dsh/skills/</button>`}
    <a class="btn sm" href="${API}/skills/${encodeURIComponent(s.id)}/export-zip" target="_blank">📦 导出 ZIP</a>
    <button class="btn sm" onclick="openInObsidian(${escJs(activeSkillDetail.markdownPath || '')})">🟣 Obsidian</button>
    <button class="btn sm" onclick="copyText(document.getElementById('skEditMd')?.value || activeSkillDetail.skill.skillMd)">📋 复制</button>
    <button class="btn sm" style="color:var(--red);" onclick="deleteSkillItem(${escJs(s.id)})">🗑️ 删除</button>
    <button class="btn sm" onclick="closeSkillModal()">关闭</button>
  `
  const body = document.getElementById('skillModalBody')
  body.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:12px;">
      <div class="row" style="flex-wrap:wrap;gap:8px;">
        <div class="row" style="gap:6px;flex-wrap:wrap;">
          <span class="badge ${s.status === 'installed' ? 'green' : 'amber'}">${s.status === 'installed' ? '✅ 已安装到 DSH：' + escHtml(s.installedPath || '') : '📝 草稿（审阅后可一键安装到 ~/.dsh/skills/）'}</span>
        </div>
        <div class="seg-row" style="grid-template-columns:1fr 1fr 1fr;width:360px;margin:0;">
          <button class="seg-btn ${activeSkillTab === 'skillmd' ? 'active' : ''}" onclick="activeSkillTab='skillmd';renderSkillModal()">📄 SKILL.md 编辑</button>
          <button class="seg-btn ${activeSkillTab === 'refs' ? 'active' : ''}" onclick="activeSkillTab='refs';renderSkillModal()">📚 来源参考 (${srcVideos.length})</button>
          <button class="seg-btn ${activeSkillTab === 'evolve' ? 'active' : ''}" onclick="activeSkillTab='evolve';renderSkillModal()">🔄 融合新笔记升级</button>
        </div>
      </div>

      ${activeSkillTab === 'skillmd' ? `
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div class="field"><label>技能展示名</label><input id="skEditName" value="${escHtml(s.name)}" /></div>
          <div class="field"><label>目录标识 slug（英文短横线）</label><input id="skEditSlug" value="${escHtml(s.slug)}" /></div>
        </div>
        <div class="field"><label>触发描述（YAML description）</label><input id="skEditDesc" value="${escHtml(s.description)}" /></div>
        <div class="field">
          <label>SKILL.md 完整源码（可直接编辑保存，已安装时自动同步到 ~/.dsh/skills/）</label>
          <textarea id="skEditMd" style="min-height:340px;font-family:var(--font-mono);font-size:12.5px;line-height:1.65;">${escHtml(s.skillMd)}</textarea>
        </div>
      ` : activeSkillTab === 'refs' ? `
        <div class="drawer-sec">
          <h4>来源视频 / 图文笔记（点击直达原笔记）</h4>
          <div style="display:flex;flex-direction:column;gap:6px;">
            ${srcVideos.map(v => `
              <div class="kv-row" style="cursor:pointer;" onclick="closeSkillModal();openVideoDetail(${escJs(v.id)})">
                <span>📖 ${escHtml(v.title)}</span>
                <span class="meta">${escHtml(v.accountName || '')} · 查详情 →</span>
              </div>
            `).join('') || '<div class="meta">暂无关联来源笔记</div>'}
          </div>
        </div>
        <div class="drawer-sec">
          <h4>references/sources.md 预览</h4>
          <pre style="white-space:pre-wrap;font-size:12px;background:var(--panel-2);padding:12px;border-radius:8px;border:1px solid var(--line);max-height:320px;overflow:auto;">${escHtml(s.referencesMd)}</pre>
        </div>
      ` : `
        <div class="drawer-sec">
          <h4>🔄 增量融合新笔记升级此 Skill（当前 v${s.version}）</h4>
          <div class="meta" style="margin-bottom:8px;">可选关联一篇新笔记或一个专题，并输入演化方向，把最新步骤、命令与避坑经验融合进当前 SKILL.md：</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:8px;">
            <div class="field">
              <label>融入新笔记（可选）</label>
              <select id="skEvolveVideo">
                <option value="">（不追加新笔记，仅基于现有来源重构）</option>
                ${(state.videos || []).map(v => `<option value="${escHtml(v.id)}">${escHtml((v.title || '').slice(0, 48))}</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label>或融入专题（可选）</label>
              <select id="skEvolveTopic">
                <option value="">（不指定专题）</option>
                ${(state.overview?.topics || []).map(t => `<option value="${escHtml(t.id)}">${escHtml(t.name)} (${t.videoCount} 篇)</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="field">
            <label>补充指令 / 演化方向（可选）</label>
            <textarea id="skEvolvePrompt" style="min-height:80px;" placeholder="例如：补充最新避坑经验、增加 GPU 显存不足时的降级参数检查步骤..."></textarea>
          </div>
          <div class="row" style="justify-content:flex-end;">
            <button class="btn sm primary" id="btnEvolveSkill" onclick="evolveActiveSkill()">🚀 开始增量演化升级</button>
          </div>
        </div>
      `}
    </div>
  `
}

async function saveSkillEdits() {
  if (!activeSkillDetail?.skill) return
  const s = activeSkillDetail.skill
  const res = await api('/skills/' + encodeURIComponent(s.id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: document.getElementById('skEditName')?.value.trim() || s.name,
      slug: document.getElementById('skEditSlug')?.value.trim() || s.slug,
      description: document.getElementById('skEditDesc')?.value.trim() || s.description,
      skillMd: document.getElementById('skEditMd')?.value ?? s.skillMd,
    }),
  })
  if (res.ok && res.skill) {
    toast('Skill 修改已保存并同步', 'ok')
    activeSkillDetail.skill = res.skill
    renderSkillModal()
    loadSkills()
  } else {
    toast(res.error?.message || '保存失败', 'err')
  }
}

async function installSkill(skillId, overrideSlug) {
  const modalOpen = document.getElementById('skillModalBackdrop')?.classList.contains('open')
  const slugInput = overrideSlug
    || (modalOpen && activeSkillDetail?.skill?.id === skillId ? document.getElementById('skEditSlug')?.value.trim() : '')
  const res = await api('/skills/' + encodeURIComponent(skillId) + '/install', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(slugInput ? { slug: slugInput } : {}),
  })
  if (res.ok && res.skill) {
    toast(`🚀 已安装到 ${res.skill.installedPath}！重启或刷新 DSH 即可使用`, 'ok')
    await loadOverview()
    await loadSkills()
    if (activeSkillDetail?.skill?.id === skillId && modalOpen) openSkillModal(skillId, activeSkillTab)
  } else {
    const msg = res.error?.message || '安装失败'
    if (msg.includes('SKILL_SLUG_CONFLICT')) {
      const cur = (state.skills || []).find(x => x.id === skillId)?.slug || slugInput || 'kb-skill'
      const renamed = prompt(msg + '\n\n请输入一个新的英文短横线 slug 重新安装：', cur + '-kb')
      if (renamed && renamed.trim()) {
        return installSkill(skillId, renamed.trim())
      }
    }
    toast(msg, 'err')
  }
}

async function uninstallSkill(skillId) {
  const res = await api('/skills/' + encodeURIComponent(skillId) + '/uninstall', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  if (res.ok) {
    toast('已从 ~/.dsh/skills/ 卸载，Skill 保留在草稿库中', 'ok')
    await loadOverview()
    await loadSkills()
    if (activeSkillDetail?.skill?.id === skillId) openSkillModal(skillId, activeSkillTab)
  } else {
    toast(res.error?.message || '卸载失败', 'err')
  }
}

async function evolveActiveSkill() {
  if (!activeSkillDetail?.skill) return
  const btn = document.getElementById('btnEvolveSkill')
  if (btn) { btn.disabled = true; btn.textContent = '演化升级中...' }
  try {
    const evolveVid = document.getElementById('skEvolveVideo')?.value || ''
    const evolveTopic = document.getElementById('skEvolveTopic')?.value || ''
    const res = await api('/skills/' + encodeURIComponent(activeSkillDetail.skill.id) + '/evolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoIds: evolveVid ? [evolveVid] : undefined,
        topicId: evolveTopic || undefined,
        prompt: document.getElementById('skEvolvePrompt')?.value.trim() || undefined,
      }),
    })
    if (res.ok && res.skill) {
      toast(`已升级至 v${res.skill.version}`, 'ok')
      await loadSkills()
      openSkillModal(res.skill.id, 'skillmd')
    } else {
      toast(res.error?.message || '升级失败', 'err')
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🚀 开始增量演化升级' }
  }
}

async function deleteSkillItem(skillId) {
  if (!confirm('确认删除这个 Skill？（若已安装到 DSH 也会同步安全卸载）')) return
  const res = await api('/skills/' + encodeURIComponent(skillId), { method: 'DELETE' })
  if (res.ok) {
    toast('Skill 已删除', 'ok')
    closeSkillModal()
    await loadOverview()
    await loadSkills()
  }
}

async function openMultiDistillModal() {
  if (!state.overview) await loadOverview()
  if (!state.entities.length) await loadEntities()
  document.getElementById('sdTopicSelect').innerHTML = '<option value="">不按专题</option>' +
    (state.overview?.topics || []).map(t => `<option value="${escHtml(t.id)}">${escHtml(t.name)} (${t.videoCount || 0} 篇)</option>`).join('')
  document.getElementById('sdEntitySelect').innerHTML = '<option value="">不按知识点</option>' +
    (state.entities || []).slice(0, 60).map(e => `<option value="${escHtml(e.id)}">${escHtml(e.name)} (${e.videoCount || 0} 篇)</option>`).join('')
  const searchRes = await api('/search?limit=40')
  const vids = (searchRes.hits || []).map(h => h.video)
  document.getElementById('sdVideoChecklist').innerHTML = vids.map(v => `
    <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">
      <input type="checkbox" class="sd-vid-cb" value="${escHtml(v.id)}" style="accent-color:var(--accent);" />
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(v.title)}</span>
    </label>
  `).join('') || '<div class="meta">暂无可选笔记</div>'
  document.getElementById('skillDistillBackdrop').classList.remove('hidden')
}

function closeMultiDistillModal() {
  document.getElementById('skillDistillBackdrop').classList.add('hidden')
}

async function runMultiDistill() {
  const topicId = document.getElementById('sdTopicSelect').value || undefined
  const entityId = document.getElementById('sdEntitySelect').value || undefined
  const videoIds = [...document.querySelectorAll('.sd-vid-cb:checked')].map(cb => cb.value)
  if (!topicId && !entityId && !videoIds.length) {
    toast('请至少选择 1 个专题、知识点或笔记', 'err')
    return
  }
  const btn = document.getElementById('btnRunMultiDistill')
  btn.disabled = true; btn.textContent = '🧪 蒸馏中...'
  try {
    const res = await api('/skills/distill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topicId,
        entityId,
        videoIds: videoIds.length ? videoIds : undefined,
        preferredSlug: document.getElementById('sdPreferredSlug').value.trim() || undefined,
        prompt: document.getElementById('sdPrompt').value.trim() || undefined,
      }),
    })
    if (res.ok && res.skill) {
      toast(`已蒸馏生成 Skill：《${res.skill.name}》`, 'ok')
      closeMultiDistillModal()
      await loadOverview()
      await loadSkills()
      openSkillModal(res.skill.id)
    } else {
      toast(res.error?.message || '蒸馏失败', 'err')
    }
  } finally {
    btn.disabled = false; btn.textContent = '🧪 开始蒸馏 Skill'
  }
}

/* ---------- DSH Conversation Companion On/Off Toggle ---------- */
const COMPANION_ENABLED_KEY = 'dsh_vkb_companion_enabled'
function isCompanionEnabledUi() {
  try { return localStorage.getItem(COMPANION_ENABLED_KEY) !== '0' } catch { return true }
}
function syncCompanionToggleUi() {
  const on = isCompanionEnabledUi()
  const btn = document.getElementById('btnToggleCompanion')
  if (btn) {
    btn.textContent = on ? '📚 会话伴侣：开' : '📚 会话伴侣：关'
    btn.classList.toggle('soft', on)
  }
  const cb = document.getElementById('autoCompanionCb')
  if (cb) cb.checked = on
}
function setCompanionEnabled(enabled) {
  try { localStorage.setItem(COMPANION_ENABLED_KEY, enabled ? '1' : '0') } catch { /* ignore */ }
  syncCompanionToggleUi()
  toast(enabled ? '✅ 已开启 DSH 会话右侧「📚 知识伴侣」面板' : '🔕 已关闭 DSH 会话右侧「📚 知识伴侣」面板（随时可点此重新开启）', 'ok')
}
function toggleCompanionPanel() {
  setCompanionEnabled(!isCompanionEnabledUi())
}

