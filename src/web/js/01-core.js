const API = '/api/video-kb'
const PALETTE_KEY = 'dsh_vkb_palette_v1'
const SETUP_DONE_KEY = 'dsh_vkb_setup_done_v1'

const state = {
  view: 'notes',
  platform: '',
  accountId: '',
  categoryId: '',
  tag: '',
  entityId: '',
  topicId: '',
  graphCenterType: '',
  graphCenterId: '',
  saveMode: 'url',
  wizStep: 1,
  overview: null,
  doctor: null,
  entities: [],
}

/* ---------- Security & Utils ---------- */
function escHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
function escJs(v) { return escHtml(JSON.stringify(String(v ?? ''))) }
function safeHref(url) {
  const s = String(url ?? '').trim()
  return /^https?:\/\//i.test(s) ? escHtml(s) : '#'
}
function toast(msg, kind = 'info') {
  const host = document.getElementById('toastHost')
  const el = document.createElement('div')
  el.className = 'toast ' + kind
  el.textContent = msg
  host.appendChild(el)
  setTimeout(() => el.remove(), 3400)
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('已复制到剪贴板', 'ok') }
  catch { toast('复制失败，请手动选中复制', 'err') }
}
async function api(path, opts) {
  const r = await fetch(API + path, opts)
  return r.json()
}

/* ---------- dsh-opencode-palette Host Theme Bridge ---------- */
const HOST_TOKEN_KEYS = [
  '--dsw-alias-bg-base', '--dsw-specific-sidebar-fill',
  '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-bg-layer-3',
  '--dsw-alias-border-l1', '--dsw-alias-border-l2',
  '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-label-tertiary',
  '--dsw-alias-brand-primary', '--dsw-alias-brand-text',
  '--dsw-alias-state-success-primary', '--dsw-alias-state-warn-primary', '--dsw-alias-state-error-primary',
  '--dsw-alias-link',
]
function computeOnAccent(colorValue) {
  if (!colorValue) return ''
  const probe = document.createElement('span')
  probe.style.color = colorValue
  document.documentElement.appendChild(probe)
  const rgb = getComputedStyle(probe).color.match(/[\d.]+/g)?.map(Number)
  probe.remove()
  if (!rgb || rgb.length < 3) return ''
  const lum = rgb.slice(0, 3).reduce((sum, c, i) => {
    const s = c / 255
    return sum + [0.2126, 0.7152, 0.0722][i] * (s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4))
  }, 0)
  return lum > 0.179 ? '#111116' : '#ffffff'
}
function initHostThemeBridge() {
  if (window.parent === window) return
  let hostDoc
  try { hostDoc = window.parent.document; if (!hostDoc?.documentElement) return } catch { return }
  const root = document.documentElement
  let pending = 0
  function sync() {
    pending = 0
    if (root.dataset.palette !== 'auto') return
    try {
      const win = window.parent
      const base = win.getComputedStyle(hostDoc.documentElement)
      const body = win.getComputedStyle(hostDoc.body || hostDoc.documentElement)
      if (!base.getPropertyValue('--dsw-alias-bg-base').trim() && !body.getPropertyValue('--dsw-alias-bg-base').trim()) return
      for (const key of HOST_TOKEN_KEYS) {
        const val = body.getPropertyValue(key).trim() || base.getPropertyValue(key).trim()
        if (val) root.style.setProperty(key, val)
        else root.style.removeProperty(key)
      }
      const accent = body.getPropertyValue('--dsw-alias-brand-primary').trim() || base.getPropertyValue('--dsw-alias-brand-primary').trim()
      const onAccent = computeOnAccent(accent)
      if (onAccent) root.style.setProperty('--host-on-accent', onAccent)
      const scheme = base.colorScheme === 'normal' ? body.colorScheme : base.colorScheme
      if (scheme) root.style.colorScheme = scheme
      if (body.fontFamily) root.style.setProperty('--host-font', body.fontFamily)
      if (body.fontSize) root.style.setProperty('--host-font-size', body.fontSize)
    } catch { /* ignore */ }
  }
  function schedule() { if (!pending) pending = requestAnimationFrame(sync) }
  const observer = new MutationObserver(schedule)
  const media = window.parent.matchMedia('(prefers-color-scheme: dark)')
  function connect() {
    observer.observe(hostDoc.documentElement, { attributes: true })
    if (hostDoc.body) observer.observe(hostDoc.body, { attributes: true })
    if (hostDoc.head) observer.observe(hostDoc.head, { subtree: true, childList: true, characterData: true, attributes: true })
    media.addEventListener('change', schedule)
    schedule()
  }
  window.addEventListener('pageshow', connect)
  window.addEventListener('pagehide', () => {
    observer.disconnect()
    media.removeEventListener('change', schedule)
    if (pending) cancelAnimationFrame(pending)
    pending = 0
  })
  connect()
}
function setPalette(name) {
  const root = document.documentElement
  root.dataset.palette = name || 'auto'
  try { localStorage.setItem(PALETTE_KEY, root.dataset.palette) } catch { /* ignore */ }
  document.getElementById('paletteSelect').value = root.dataset.palette
  if (state.view === 'projects') reloadGraph()
}
function toggleSidebar() {
  const ns = document.getElementById('notesShell')
  if (ns) ns.classList.toggle('rail-collapsed')
}

/* ---------- Main Views ---------- */
function switchView(view) {
  state.view = view
  document.querySelectorAll('.view-tab').forEach(el => el.classList.toggle('active', el.dataset.view === view))
  document.getElementById('view-notes').classList.toggle('hidden', view !== 'notes')
  document.getElementById('view-projects').classList.toggle('hidden', view !== 'projects')
  document.getElementById('view-topics').classList.toggle('hidden', view !== 'topics')
  document.getElementById('view-learning').classList.toggle('hidden', view !== 'learning')
  document.getElementById('view-skills').classList.toggle('hidden', view !== 'skills')
  if (view !== 'projects') {
    pause3dStarMap()
  }
  if (view === 'notes') { renderActiveFilters(); runSearch() }
  if (view === 'projects') {
    loadEntities().then(() => reloadGraph())
  }
  if (view === 'topics') {
    loadTopicsWorkspace()
  }
  if (view === 'learning') {
    loadLearningWorkspace()
  }
  if (view === 'skills') {
    loadSkills()
  }
}

async function loadOverview() {
  const data = await api('/overview')
  if (!data.ok) return
  state.overview = data
  const s = data.stats
  document.getElementById('allCount').textContent = s.videos
  document.getElementById('repoCount').textContent = s.entities
  const allTopics = data.topics || []
  const topicCnt = allTopics.filter(t => t.kind !== 'learning').length
  const learnCnt = allTopics.filter(t => t.kind === 'learning').length
  if (document.getElementById('topicsNavBadge')) document.getElementById('topicsNavBadge').textContent = topicCnt
  if (document.getElementById('learningNavBadge')) document.getElementById('learningNavBadge').textContent = learnCnt
  const skBadge = document.getElementById('skillsCountBadge')
  if (skBadge) skBadge.textContent = Number(data.skillsCount || 0)
  if (document.getElementById('verifiedCntBadge')) document.getElementById('verifiedCntBadge').textContent = Number(data.verifiedCount ?? s.videos ?? 0)
  if (document.getElementById('archivedCntBadge')) document.getElementById('archivedCntBadge').textContent = Number(data.archivedCount ?? 0)
  if (data.automation) {
    if (document.getElementById('autoCurateCb')) document.getElementById('autoCurateCb').checked = data.automation.autoCurateEnabled !== false
    if (document.getElementById('autoDistillL3Cb')) document.getElementById('autoDistillL3Cb').checked = data.automation.autoDistillL3Skill !== false
    if (document.getElementById('autoDigestSchedule')) document.getElementById('autoDigestSchedule').value = data.automation.digestSchedule || 'daily'
    if (document.getElementById('autoDigestTime')) document.getElementById('autoDigestTime').value = data.automation.digestTime || '21:00'
  }
  syncCompanionToggleUi()
  document.getElementById('navAll').classList.toggle(
    'active',
    state.view === 'notes' && !state.accountId && !state.categoryId && !state.tag && !state.entityId && !state.topicId,
  )
  document.getElementById('topicList').innerHTML = (data.topics || []).map(t => `
    <div class="nav-item ${state.topicId === t.id ? 'active' : ''}" onclick="filterBy('topicId',${escJs(t.id)})">
      <span class="nav-label">📑 ${escHtml(t.name)}</span>
      <span class="count-pill">${Number(t.videoCount || 0)}</span>
    </div>
  `).join('') || '<div class="meta" style="padding:4px 10px;">点右上角「+ 新建」归类专题</div>'
  document.getElementById('categoryList').innerHTML = (data.categories || []).map(c => `
    <div class="nav-item ${state.categoryId === c.id ? 'active' : ''}" onclick="filterBy('categoryId',${escJs(c.id)})">
      <span class="nav-label">${escHtml(c.name)}</span>
      <span class="count-pill">${Number(c.videoCount || 0)}</span>
    </div>
  `).join('')
  document.getElementById('accountList').innerHTML = (data.accounts || []).map(a => `
    <div class="nav-item ${state.accountId === a.id ? 'active' : ''}" onclick="filterBy('accountId',${escJs(a.id)})">
      <span class="nav-label">
        <i class="plat-dot ${a.platform === 'douyin' ? 'douyin' : a.platform === 'local' ? 'local' : 'bilibili'}"></i>
        ${escHtml(a.name)}
      </span>
      <span class="count-pill">${Number(a.videoCount || 0)}</span>
    </div>
  `).join('') || '<div class="meta" style="padding:4px 10px;">收藏视频后自动显示</div>'
  document.getElementById('tagCloud').innerHTML = (data.tags || []).slice(0, 20).map(t => `
    <span class="tag ${state.tag === t.name ? 'active' : ''}" onclick="filterBy('tag',${escJs(t.name)})">#${escHtml(t.name)}</span>
  `).join('')
}

function setPlatform(platform) {
  state.platform = platform
  document.querySelectorAll('#platformSeg .seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.platform === platform)
  })
  switchView('notes')
}
function resetFilters() {
  state.platform = ''; state.accountId = ''; state.categoryId = ''; state.tag = ''; state.entityId = ''; state.topicId = ''
  document.getElementById('searchInput').value = ''
  document.querySelectorAll('#platformSeg .seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.platform === '')
  })
  loadOverview()
  switchView('notes')
}
function filterBy(key, val) {
  state.accountId = ''; state.categoryId = ''; state.tag = ''; state.entityId = ''; state.topicId = ''
  state[key] = val
  loadOverview()
  switchView('notes')
}
function clearFilterKey(key) {
  state[key] = ''
  if (key === 'platform') {
    document.querySelectorAll('#platformSeg .seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.platform === '')
    })
  }
  loadOverview()
  renderActiveFilters()
  runSearch()
}
function renderActiveFilters() {
  const chips = []
  if (state.platform) chips.push(['platform', state.platform === 'douyin' ? '抖音' : state.platform === 'local' ? '本地视频' : state.platform === 'image' ? '图文笔记' : 'B站'])
  if (state.accountId) {
    const acc = state.overview?.accounts?.find(a => a.id === state.accountId)
    chips.push(['accountId', `博主：${acc ? acc.name : state.accountId}`])
  }
  if (state.categoryId) {
    const cat = state.overview?.categories?.find(c => c.id === state.categoryId)
    chips.push(['categoryId', `领域：${cat ? cat.name : state.categoryId}`])
  }
  if (state.topicId) {
    const tp = state.overview?.topics?.find(t => t.id === state.topicId)
    chips.push(['topicId', `专题：${tp ? tp.name : state.topicId}`])
  }
  if (state.tag) chips.push(['tag', `#${state.tag}`])
  document.getElementById('activeFilters').innerHTML = chips.map(([k, label]) => `
    <span class="filter-chip">${escHtml(label)}<button onclick="clearFilterKey(${escJs(k)})">×</button></span>
  `).join('')
}

const NOTES_VIEW_MODE_KEY = 'dsh_vkb_notes_view_mode'
const notesUi = {
  viewMode: (() => { try { return localStorage.getItem(NOTES_VIEW_MODE_KEY) || 'list' } catch { return 'list' } })(),
  sortBy: 'newest',
  groupBy: 'none',
  tierFilter: 'all',
  page: 1,
  pageSize: 24,
  batchMode: false,
  selectedIds: new Set(),
  lastHits: [],
  pageIds: [],
}

function toggleTopMoreMenu(ev) {
  if (ev) ev.stopPropagation()
  const menu = document.getElementById('topMoreMenu')
  if (!menu) return
  menu.classList.toggle('hidden')
}
document.addEventListener('click', e => {
  const menu = document.getElementById('topMoreMenu')
  if (menu && !menu.classList.contains('hidden') && !e.target.closest('.top-more-wrap')) {
    menu.classList.add('hidden')
  }
})

function platformBadgeMeta(platform) {
  if (platform === 'douyin') return { cls: '', label: '抖音' }
  if (platform === 'bilibili') return { cls: 'accent', label: 'B站' }
  if (platform === 'xiaohongshu') return { cls: 'amber', label: '📕 小红书' }
  if (platform === 'zhihu') return { cls: 'accent', label: '📘 知乎' }
  if (platform === 'web') return { cls: 'green', label: '🌐 网页' }
  if (platform === 'local') return { cls: 'green', label: '本地视频' }
  if (platform === 'note') return { cls: 'accent', label: '📝 研究/导入' }
  return { cls: 'amber', label: '🖼️ 图文' }
}

function setNotesViewMode(mode) {
  notesUi.viewMode = mode === 'card' ? 'card' : 'list'
  try { localStorage.setItem(NOTES_VIEW_MODE_KEY, notesUi.viewMode) } catch { /* ignore */ }
  document.querySelectorAll('#notesViewModeSeg .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.vm === notesUi.viewMode))
  renderNotesView()
}
function setNotesSort(val) { notesUi.sortBy = val; notesUi.page = 1; renderNotesView() }
function setNotesGroup(val) { notesUi.groupBy = val; notesUi.page = 1; renderNotesView() }
function setNotesTierFilter(val) {
  notesUi.tierFilter = val
  notesUi.page = 1
  document.querySelectorAll('#notesTierSeg .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.tier === val))
  renderNotesView()
}
function setNotesPage(p) { notesUi.page = Math.max(1, p); renderNotesView(); document.querySelector('.content')?.scrollTo({ top: 0, behavior: 'smooth' }) }
function setNotesPageSize(sz) { notesUi.pageSize = Number(sz) || 24; notesUi.page = 1; renderNotesView() }

function toggleNotesBatchMode() {
  notesUi.batchMode = !notesUi.batchMode
  if (!notesUi.batchMode) notesUi.selectedIds.clear()
  const btn = document.getElementById('btnNotesBatchToggle')
  if (btn) btn.classList.toggle('primary', notesUi.batchMode)
  refreshBatchBar()
  renderNotesView()
}

function refreshBatchBar() {
  const bar = document.getElementById('notesBatchBar')
  if (!bar) return
  bar.classList.toggle('hidden', !notesUi.batchMode)
  const cnt = document.getElementById('notesBatchCount')
  if (cnt) cnt.textContent = `已选 ${notesUi.selectedIds.size} 篇`
  const sel = document.getElementById('batchTargetTopicSel')
  if (sel) {
    const topics = state.overview?.topics || []
    const prev = sel.value
    sel.innerHTML = `<option value="">选择目标专题/课程...</option>` + topics.map(t =>
      `<option value="${escHtml(t.id)}">${t.kind === 'learning' ? '🎓' : '🧭'} ${escHtml(t.name)}</option>`,
    ).join('')
    if (prev) sel.value = prev
  }
}

function toggleNoteSelection(videoId, checked) {
  if (checked) notesUi.selectedIds.add(videoId)
  else notesUi.selectedIds.delete(videoId)
  refreshBatchBar()
}

function selectAllNotesOnPage(selectAll) {
  for (const id of notesUi.pageIds) {
    if (selectAll) notesUi.selectedIds.add(id)
    else notesUi.selectedIds.delete(id)
  }
  refreshBatchBar()
  renderNotesView()
}

async function batchAddNotesToTopic() {
  const ids = Array.from(notesUi.selectedIds)
  const topicId = document.getElementById('batchTargetTopicSel')?.value || ''
  if (!ids.length) { toast('请先勾选至少 1 篇笔记', 'err'); return }
  if (!topicId) { toast('请先选择目标专题或学习课程', 'err'); return }
  const data = await api(`/topics/${encodeURIComponent(topicId)}/videos/batch`, {
    method: 'POST',
    body: JSON.stringify({ addVideoIds: ids, removeVideoIds: [] }),
  })
  if (!data.ok) { toast(data.error || '加入失败', 'err'); return }
  await loadOverview()
  toast(`已将 ${ids.length} 篇笔记加入目标专题/课程`, 'ok')
}

async function batchDistillNotesToSkill() {
  const ids = Array.from(notesUi.selectedIds)
  if (!ids.length) { toast('请先勾选至少 1 篇笔记', 'err'); return }
  toast(`正在将 ${ids.length} 篇笔记合并蒸馏为 Skill...`, 'ok')
  const data = await api('/skills/distill', {
    method: 'POST',
    body: JSON.stringify({ scopeType: 'videos', videoIds: ids }),
  })
  if (!data.ok) { toast(data.error || '蒸馏失败', 'err'); return }
  await loadOverview()
  toast(`已蒸馏草稿 Skill《${data.skill?.name || 'Skill'}》`, 'ok')
}

async function batchSetNotesLibraryStatus(status) {
  const ids = Array.from(notesUi.selectedIds)
  if (!ids.length) { toast('请先勾选至少 1 篇笔记', 'err'); return }
  for (const id of ids) {
    await api(`/videos/${encodeURIComponent(id)}/curation`, {
      method: 'PATCH',
      body: JSON.stringify({ libraryStatus: status }),
    })
  }
  notesUi.selectedIds.clear()
  refreshBatchBar()
  await loadOverview()
  await runSearch()
  toast(`已更新 ${ids.length} 篇笔记归属`, 'ok')
}

async function batchDeleteNotes() {
  const ids = Array.from(notesUi.selectedIds)
  if (!ids.length) { toast('请先勾选至少 1 篇笔记', 'err'); return }
  if (!confirm(`确认永久删除选中的 ${ids.length} 篇知识笔记？`)) return
  for (const id of ids) {
    await api(`/videos/${encodeURIComponent(id)}`, { method: 'DELETE' })
  }
  notesUi.selectedIds.clear()
  refreshBatchBar()
  await loadOverview()
  await runSearch()
  toast(`已删除 ${ids.length} 篇笔记`, 'ok')
}

async function runSearch() {
  const q = document.getElementById('searchInput').value.trim()
  const params = new URLSearchParams({ mode: 'hybrid', libraryStatus: state.libraryStatus || 'verified', limit: '500' })
  if (q) params.set('q', q)
  if (state.platform) params.set('platform', state.platform)
  if (state.accountId) params.set('accountId', state.accountId)
  if (state.categoryId) params.set('categoryId', state.categoryId)
  if (state.tag) params.set('tag', state.tag)
  if (state.entityId) params.set('entityId', state.entityId)
  if (state.topicId) params.set('topicId', state.topicId)

  const data = await api('/search?' + params.toString())
  notesUi.lastHits = (data.ok && Array.isArray(data.hits)) ? data.hits : []
  notesUi.page = 1
  document.querySelectorAll('#notesViewModeSeg .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.vm === notesUi.viewMode))
  renderNotesView()
}

function renderNotesView() {
  const q = document.getElementById('searchInput').value.trim()
  const container = document.getElementById('tab-videos')
  const pager = document.getElementById('notesPager')
  let hits = [...notesUi.lastHits]

  if (notesUi.tierFilter === 'L3') {
    hits = hits.filter(h => (h.video.valueTier || 'L2') === 'L3')
  } else if (notesUi.tierFilter === 'high') {
    hits = hits.filter(h => Number(h.video.qualityScore ?? 3.5) >= 4.0)
  }

  const tierRank = t => (t === 'L3' ? 3 : t === 'L2' ? 2 : t === 'L1' ? 1 : 0)
  if (notesUi.sortBy === 'score') {
    hits.sort((a, b) => Number(b.video.qualityScore ?? 3.5) - Number(a.video.qualityScore ?? 3.5))
  } else if (notesUi.sortBy === 'tier') {
    hits.sort((a, b) => (tierRank(b.video.valueTier) - tierRank(a.video.valueTier)) || (Number(b.video.qualityScore ?? 3.5) - Number(a.video.qualityScore ?? 3.5)))
  } else if (!q) {
    hits.sort((a, b) => String(b.video.createdAt || '').localeCompare(String(a.video.createdAt || '')))
  }

  if (!hits.length) {
    notesUi.pageIds = []
    if (pager) pager.classList.add('hidden')
    container.innerHTML = (q || notesUi.tierFilter !== 'all') ? `
      <div class="empty-hero">
        <h2>没有找到符合条件的知识笔记</h2>
        <p>可以切换价值筛选、换个关键词，或者清除筛选查看全部笔记。</p>
        <button class="btn" onclick="notesUi.tierFilter='all';setNotesTierFilter('all');resetFilters()">查看全部笔记</button>
      </div>
    ` : `
      <div class="empty-hero">
        <h2>你的多媒体知识库还是空的</h2>
        <p>支持收藏抖音/B站视频、小红书笔记、知乎文章、微信公众号、任意网页链接与本地图片/视频，自动构建知识笔记、3D 星图与可执行 Skill。</p>
        <div class="row" style="margin-top:6px;flex-wrap:wrap;justify-content:center;">
          <button class="btn primary" onclick="openSaveModal()">+ 收藏第一条内容</button>
          <button class="btn soft" onclick="seedDemoData()">先看 2 个示例笔记</button>
          <button class="btn" onclick="openSetupWizard(1)">⚙ 1 分钟新手配置</button>
        </div>
      </div>
    `
    return
  }

  const total = hits.length
  const pageSize = notesUi.pageSize >= 9999 ? total : notesUi.pageSize
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  if (notesUi.page > totalPages) notesUi.page = totalPages
  const startIdx = (notesUi.page - 1) * pageSize
  const pageHits = hits.slice(startIdx, startIdx + pageSize)
  notesUi.pageIds = pageHits.map(h => h.video.id)

  const renderOneItem = h => {
    const v = h.video
    const pm = platformBadgeMeta(v.platform)
    const isSel = notesUi.selectedIds.has(v.id)
    const dateStr = (v.publishedAt || v.createdAt || '').slice(0, 10)
    const entities = h.entities || []
    const topEntities = entities.slice(0, 3)
    const extraEnt = entities.length - topEntities.length

    if (notesUi.viewMode === 'list') {
      return `
        <div class="note-row ${isSel ? 'selected' : ''}" onclick="${notesUi.batchMode ? `toggleNoteSelection(${escJs(v.id)},!notesUi.selectedIds.has(${escJs(v.id)}));renderNotesView()` : `openVideoDetail(${escJs(v.id)})`}">
          ${notesUi.batchMode ? `<input type="checkbox" ${isSel ? 'checked' : ''} onclick="event.stopPropagation()" onchange="toggleNoteSelection(${escJs(v.id)},this.checked);renderNotesView()" style="accent-color:var(--accent);width:15px;height:15px;" />` : ''}
          <span class="badge ${pm.cls}" style="flex:0 0 auto;">${pm.label}</span>
          <div class="note-row-main">
            <div class="note-row-title">${escHtml(v.title)}</div>
            <div class="note-row-sub">${escHtml(v.categoryName || v.categoryId)} · ${escHtml((v.summary || h.matchedSnippet || '').slice(0, 110))}</div>
          </div>
          <div class="note-row-right">
            ${topEntities.slice(0, 2).map(it => `<span class="badge" style="font-size:10.5px;max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" onclick="event.stopPropagation();openEntityGraph(${escJs(it.entity.id)})">${it.entity.kind === 'github_repo' ? '⭐' : ''}${escHtml(it.entity.name)}</span>`).join('')}
            <span class="badge ${v.valueTier === 'L3' ? 'green' : v.valueTier === 'L0' ? '' : 'accent'}" style="font-size:11px;">⭐${Number(v.qualityScore ?? 3.5).toFixed(1)} ${escHtml(v.valueTier || 'L2')}</span>
            ${v.libraryStatus === 'archived' ? `<button class="btn sm soft" style="height:22px;padding:0 6px;font-size:11px;" onclick="event.stopPropagation();setVideoLibraryStatus(${escJs(v.id)},'verified')">💎 捞回</button>` : ''}
            <span class="meta" style="min-width:68px;justify-content:flex-end;font-size:11px;">${escHtml(dateStr)}</span>
          </div>
        </div>
      `
    }

    const entitiesHtml = topEntities.map(item => {
      const url = item.entity.canonicalUrl || (item.entity.kind === 'github_repo' && item.entity.repoFullName ? 'https://github.com/' + item.entity.repoFullName : '')
      return `
        <span class="entity-pill" onclick="event.stopPropagation();openEntityGraph(${escJs(item.entity.id)})">
          ${item.entity.kind === 'github_repo' ? '⭐ ' : ''}${escHtml(item.entity.name)}
          ${url ? `<a href="${safeHref(url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()" style="margin-left:3px;color:inherit;text-decoration:underline;">↗</a>` : ''}
        </span>
      `
    }).join('') + (extraEnt > 0 ? `<span class="badge" style="font-size:10.5px;">+${extraEnt}</span>` : '')

    return `
      <article class="card clickable ${isSel ? 'selected' : ''}" onclick="${notesUi.batchMode ? `toggleNoteSelection(${escJs(v.id)},!notesUi.selectedIds.has(${escJs(v.id)}));renderNotesView()` : `openVideoDetail(${escJs(v.id)})`}">
        <div class="row" style="justify-content:space-between;gap:6px;">
          <div class="row" style="gap:5px;flex-wrap:wrap;">
            ${notesUi.batchMode ? `<input type="checkbox" ${isSel ? 'checked' : ''} onclick="event.stopPropagation()" onchange="toggleNoteSelection(${escJs(v.id)},this.checked);renderNotesView()" style="accent-color:var(--accent);" />` : ''}
            <span class="badge ${pm.cls}">${pm.label} · ${escHtml(v.categoryName || v.categoryId)}</span>
            <span class="badge ${v.valueTier === 'L3' ? 'green' : v.valueTier === 'L0' ? '' : 'accent'}">⭐${Number(v.qualityScore ?? 3.5).toFixed(1)} · ${escHtml(v.valueTier || 'L2')}</span>
            ${v.libraryStatus === 'archived' ? `<button class="btn sm soft" style="height:20px;padding:0 6px;font-size:11px;" onclick="event.stopPropagation();setVideoLibraryStatus(${escJs(v.id)},'verified')">💎 捞回</button>` : ''}
          </div>
          <span class="meta" style="font-size:11px;">${escHtml(dateStr)}</span>
        </div>
        <div class="card-title">${escHtml(v.title)}</div>
        <div class="card-summary">${escHtml(v.summary || h.matchedSnippet || '')}</div>
        ${entitiesHtml ? `<div style="display:flex;flex-wrap:wrap;gap:4px;">${entitiesHtml}</div>` : ''}
        <div class="row" style="margin-top:auto;padding-top:6px;border-top:1px solid color-mix(in srgb,var(--line) 65%,transparent);justify-content:space-between;">
          <span class="meta" style="font-size:11.5px;">@${escHtml(v.accountName || '未知来源')}</span>
          <span class="meta" style="color:var(--accent-ink);font-size:11.5px;">阅读 →</span>
        </div>
      </article>
    `
  }

  const wrapClass = notesUi.viewMode === 'list' ? 'notes-list' : 'cards'
  if (notesUi.groupBy === 'none') {
    container.innerHTML = `<div class="${wrapClass}">${pageHits.map(renderOneItem).join('')}</div>`
  } else {
    const groups = new Map()
    for (const h of pageHits) {
      const key = notesUi.groupBy === 'category'
        ? (h.video.categoryName || h.video.categoryId || '未分类')
        : ((h.video.createdAt || h.video.publishedAt || '未知时间').slice(0, 7) || '未知时间')
      const arr = groups.get(key) || []
      arr.push(h)
      groups.set(key, arr)
    }
    container.innerHTML = Array.from(groups.entries()).map(([gName, list]) => `
      <div class="notes-group-head">
        <span>${notesUi.groupBy === 'category' ? '📂 ' : '📅 '}${escHtml(gName)}</span>
        <span class="badge">${list.length} 篇</span>
      </div>
      <div class="${wrapClass}">${list.map(renderOneItem).join('')}</div>
    `).join('')
  }

  if (pager) {
    pager.classList.remove('hidden')
    pager.innerHTML = `
      <div>显示第 <strong>${startIdx + 1}–${Math.min(startIdx + pageSize, total)}</strong> 篇，共 <strong>${total}</strong> 篇</div>
      <div class="row" style="gap:6px;">
        <select class="ctl-select" style="height:26px;font-size:11.5px;padding:0 6px;" onchange="setNotesPageSize(this.value)">
          <option value="24" ${notesUi.pageSize === 24 ? 'selected' : ''}>24 篇/页</option>
          <option value="48" ${notesUi.pageSize === 48 ? 'selected' : ''}>48 篇/页</option>
          <option value="9999" ${notesUi.pageSize >= 9999 ? 'selected' : ''}>显示全部</option>
        </select>
        <button class="btn sm" ${notesUi.page <= 1 ? 'disabled' : ''} onclick="setNotesPage(${notesUi.page - 1})">上一页</button>
        <span>${notesUi.page} / ${totalPages}</span>
        <button class="btn sm" ${notesUi.page >= totalPages ? 'disabled' : ''} onclick="setNotesPage(${notesUi.page + 1})">下一页</button>
      </div>
    `
  }
}

