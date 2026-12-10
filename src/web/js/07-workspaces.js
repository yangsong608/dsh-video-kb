const WS_SIDE_W_KEY = 'dsh_vkb_ws_side_w'

function initWsSideResizers() {
  const applyW = w => {
    document.querySelectorAll('.ws-shell').forEach(sh => sh.style.setProperty('--ws-side-w', w + 'px'))
  }
  try {
    const saved = Number(localStorage.getItem(WS_SIDE_W_KEY))
    if (Number.isFinite(saved) && saved >= 220 && saved <= 520) applyW(saved)
  } catch { /* ignore */ }

  document.querySelectorAll('[data-ws-resizer]').forEach(handle => {
    handle.addEventListener('pointerdown', e => {
      const shell = handle.closest('.ws-shell')
      const side = shell?.querySelector('.ws-side')
      if (!shell || !side) return
      e.preventDefault()
      handle.classList.add('dragging')
      try { handle.setPointerCapture(e.pointerId) } catch { /* ignore */ }
      const startX = e.clientX
      const startW = side.getBoundingClientRect().width
      let latestW = startW
      const onMove = ev => {
        latestW = Math.round(Math.min(520, Math.max(220, startW + (ev.clientX - startX))))
        applyW(latestW)
      }
      const onUp = () => {
        handle.classList.remove('dragging')
        try { localStorage.setItem(WS_SIDE_W_KEY, String(latestW)) } catch { /* ignore */ }
        handle.removeEventListener('pointermove', onMove)
        handle.removeEventListener('pointerup', onUp)
        handle.removeEventListener('pointercancel', onUp)
      }
      handle.addEventListener('pointermove', onMove)
      handle.addEventListener('pointerup', onUp)
      handle.addEventListener('pointercancel', onUp)
    })
  })
}

async function purgeEmptyTopicsUi(kind) {
  const label = kind === 'learning' ? '空学习课程' : '空专题（0篇笔记且无文档）'
  if (!confirm(`确认一键清理所有${label}？`)) return
  const data = await api('/topics/purge-empty', {
    method: 'POST',
    body: JSON.stringify({ kind }),
  })
  if (!data.ok) { toast(data.error || '清理失败', 'err'); return }
  await loadOverview()
  if (kind === 'learning') await loadLearningWorkspace()
  else await loadTopicsWorkspace()
  toast(`已清理 ${data.deleted || 0} 个${label}`, 'ok')
}

/* ==================== TOPIC LIBRARY & LEARNING LIBRARY WORKBENCHES ==================== */
const wsState = {
  topicKindFilter: 'topic',
  topics: [],
  selectedTopicId: null,
  topicSubTab: 'notes',
  topicWorkspace: null,
  selectedDocId: null,
  courses: [],
  selectedCourseId: null,
  learningSubTab: 'materials',
  learningWorkspace: null,
  activeExamId: null,
  pickerTopicId: null,
  pickerAllVideos: [],
  pickerSelectedIds: new Set(),
  importTopicId: null,
  importFileBase64: '',
  importFilename: '',
  noteViewMode: (() => { try { return localStorage.getItem('dsh_vkb_ws_note_vm') || 'list' } catch { return 'list' } })(),
  graphMode: '3d',
  graphLayout: 'galaxy',
  graphSpin: false,
  graphCollapsed: false,
  docShowTemplates: false,
  docEditMode: false,
}
const wsG6Instances = new Map()
const ws3dInstances = new Map()
const ws3dSpinRafs = new Map()

function setWsNoteViewMode(mode) {
  wsState.noteViewMode = mode === 'card' ? 'card' : 'list'
  try { localStorage.setItem('dsh_vkb_ws_note_vm', wsState.noteViewMode) } catch { /* ignore */ }
  if (state.view === 'learning') renderLearningMain()
  else renderTopicMain()
}

function setWsGraphMode(mode) {
  wsState.graphMode = mode === '2d' ? '2d' : '3d'
  wsState.graphLayout = wsState.graphMode === '3d' ? 'galaxy' : 'force'
  if (state.view === 'learning') renderLearningMain()
  else renderTopicMain()
}

function setWsGraphLayout(layout) {
  wsState.graphLayout = layout
  if (state.view === 'learning') renderLearningMain()
  else renderTopicMain()
}

function toggleWsGraphSpin(containerId) {
  wsState.graphSpin = !wsState.graphSpin
  const btn = document.getElementById(containerId + '_spinBtn')
  if (btn) btn.classList.toggle('primary', wsState.graphSpin)
  const raf = ws3dSpinRafs.get(containerId)
  if (raf) { cancelAnimationFrame(raf); ws3dSpinRafs.delete(containerId) }
  if (wsState.graphSpin) startWs3dSpin(containerId)
}

function startWs3dSpin(containerId) {
  const fg = ws3dInstances.get(containerId)
  if (!fg || !wsState.graphSpin) return
  let angle = 0
  const tick = () => {
    if (!wsState.graphSpin || ws3dInstances.get(containerId) !== fg) return
    angle += 0.0028
    try {
      const pos = fg.cameraPosition()
      const dist = Math.max(120, Math.hypot(pos.x, pos.z))
      fg.cameraPosition({ x: dist * Math.sin(angle), y: pos.y, z: dist * Math.cos(angle) })
    } catch { /* ignore */ }
    ws3dSpinRafs.set(containerId, requestAnimationFrame(tick))
  }
  ws3dSpinRafs.set(containerId, requestAnimationFrame(tick))
}

function resetWsGraphZoom(containerId) {
  const fg = ws3dInstances.get(containerId)
  if (fg) { try { fg.zoomToFit(600, 54) } catch { /* ignore */ } return }
  const g6 = wsG6Instances.get(containerId)
  if (g6) { try { g6.fitView(28) } catch { /* ignore */ } }
}

function exportWsGraphPng(containerId) {
  const el = document.getElementById(containerId)
  const canvas = el?.querySelector('canvas')
  if (!canvas) { toast('画布未就绪', 'err'); return }
  const a = document.createElement('a')
  a.download = `topic-knowledge-graph-${Date.now()}.png`
  a.href = canvas.toDataURL('image/png')
  a.click()
}

function toggleWsGraphCollapsed() {
  wsState.graphCollapsed = !wsState.graphCollapsed
  if (state.view === 'learning') renderLearningMain()
  else renderTopicMain()
}

function destroyWsGraphInstance(containerId) {
  const raf = ws3dSpinRafs.get(containerId)
  if (raf) { cancelAnimationFrame(raf); ws3dSpinRafs.delete(containerId) }
  const prevG6 = wsG6Instances.get(containerId)
  if (prevG6) {
    try { prevG6.destroy() } catch { /* ignore */ }
    wsG6Instances.delete(containerId)
  }
  const prev3d = ws3dInstances.get(containerId)
  if (prev3d) {
    try { prev3d.pauseAnimation?.(); prev3d._destructor?.() } catch { /* ignore */ }
    ws3dInstances.delete(containerId)
  }
}

function showWsGraphQuickBar(containerId, raw) {
  const el = document.getElementById(containerId)
  if (!el) return
  el.querySelector('.ws-graph-quickbar')?.remove()
  if (!raw) return
  const bar = document.createElement('div')
  bar.className = 'ws-graph-quickbar'
  const url = raw.meta?.canonicalUrl || (raw.meta?.kind === 'github_repo' && raw.meta?.repoFullName ? 'https://github.com/' + raw.meta.repoFullName : '')
  bar.innerHTML = `
    <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(raw.label)}</strong>
    ${raw.nodeType === 'video' ? `<button class="btn sm primary" onclick="openVideoDetail(${escJs(raw.meta?.videoId || raw.id.replace(/^video:/, ''))})">📖 阅读</button>` : ''}
    ${raw.nodeType === 'entity' ? `<button class="btn sm primary" onclick="switchView('projects');loadGraph('entity',${escJs(raw.meta?.entityId || raw.id.replace(/^entity:/, ''))},${escJs(raw.label)})">🌌 全局星图聚焦</button>` : ''}
    ${url ? `<a class="btn sm soft" href="${safeHref(url)}" target="_blank" rel="noopener noreferrer">↗ 打开</a>` : ''}
  `
  el.appendChild(bar)
}

function renderWsMini3dGraph(containerId, graph) {
  const el = document.getElementById(containerId)
  if (!el) return
  destroyWsGraphInstance(containerId)
  el.innerHTML = ''
  const nodes = graph?.nodes || []
  const edges = graph?.edges || []
  if (!nodes.length) {
    el.innerHTML = '<div class="meta" style="height:100%;display:grid;place-items:center;text-align:center;padding:16px;color:#94a3b8;">暂无知识图谱节点，点击下方「从知识库选入」或「导入笔记/导图」即可点亮 3D 星图。</div>'
    return
  }
  if (typeof window.ForceGraph3D === 'undefined' || typeof window.THREE === 'undefined') {
    el.classList.add('mode-2d')
    renderWsMiniG6Graph(containerId, graph)
    return
  }

  const THREE = window.THREE
  const nodeIdSet = new Set(nodes.map(n => n.id))
  const degMap = new Map()
  const g3dLinks = []
  for (const e of edges) {
    const s = `${e.sourceType}:${e.sourceId}`
    const t = `${e.targetType}:${e.targetId}`
    if (!nodeIdSet.has(s) || !nodeIdSet.has(t)) continue
    degMap.set(s, (degMap.get(s) || 0) + 1)
    degMap.set(t, (degMap.get(t) || 0) + 1)
    const linkColor = e.relation === 'SUBTOPIC_OF' ? '#4ade80' : e.relation === 'COVERS' ? '#60a5fa' : '#a78bfa'
    g3dLinks.push({ source: s, target: t, color: linkColor, relation: e.relation })
  }

  const g3dNodes = nodes.map((n, idx) => {
    const deg = degMap.get(n.id) || 1
    const isGh = n.nodeType === 'entity' && n.meta?.kind === 'github_repo'
    const color = n.nodeType === 'category' ? '#c084fc' : isGh ? '#38bdf8' : n.nodeType === 'entity' ? '#34d399' : '#60a5fa'
    const radius = n.nodeType === 'category' ? 11.5 : isGh ? 7.5 : n.nodeType === 'entity' ? 7 : 6.2
    const nodeObj = { id: n.id, label: n.label, nodeType: n.nodeType, isGh, color, radius, deg, rawNode: n }
    if (wsState.graphLayout === 'sphere') {
      const phi = Math.acos(1 - 2 * (idx + 0.5) / Math.max(1, nodes.length))
      const theta = Math.PI * (1 + Math.sqrt(5)) * idx
      const R = 140
      nodeObj.fx = R * Math.sin(phi) * Math.cos(theta)
      nodeObj.fy = R * Math.cos(phi)
      nodeObj.fz = R * Math.sin(phi) * Math.sin(theta)
    }
    return nodeObj
  })

  let hoverKey = ''
  let focusKey = ''
  const activeKey = () => hoverKey || focusKey
  const isHighlighted = link => {
    const fk = activeKey()
    if (!fk) return false
    const s = typeof link.source === 'object' ? link.source.id : link.source
    const t = typeof link.target === 'object' ? link.target.id : link.target
    return s === fk || t === fk
  }

  const glowTex = typeof get3dGlowTexture === 'function' ? get3dGlowTexture() : null
  const w = Math.max(360, el.clientWidth || 760)
  const h = Math.max(420, el.clientHeight || 480)
  const fg = window.ForceGraph3D({ rendererConfig: { antialias: true, alpha: true, preserveDrawingBuffer: true } })(el)
    .width(w)
    .height(h)
    .backgroundColor('rgba(0,0,0,0)')
    .showNavInfo(false)
    .graphData({ nodes: g3dNodes, links: g3dLinks })
    .nodeLabel(n => `<div style="background:rgba(5,10,24,0.92);color:#f1f5f9;padding:6px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.3);font-size:12px;"><strong>${escHtml(n.label)}</strong><div style="opacity:0.75;font-size:11px;margin-top:2px;">连接度 ${n.deg} · 单击飞向聚焦 / 双击打开或下钻</div></div>`)
    .nodeThreeObject(node => build3dStarMapNodeMesh(node, THREE, glowTex, g3dNodes.length > 120))
    .linkColor(link => {
      const fk = activeKey()
      if (!fk) return link.color
      return isHighlighted(link) ? '#f8fafc' : 'rgba(100,116,139,0.14)'
    })
    .linkOpacity(0.48)
    .linkWidth(link => (isHighlighted(link) ? 2.1 : 0.8))
    .linkDirectionalParticles(link => (isHighlighted(link) ? 4 : 1))
    .linkDirectionalParticleSpeed(0.006)
    .linkDirectionalParticleWidth(2.2)
    .linkDirectionalParticleColor(link => link.color || '#38bdf8')

  if (wsState.graphLayout === 'dag') {
    fg.dagMode('radialout').dagLevelDistance(72).onDagError(() => false)
  }

  attach3dDeepSpaceBackdrop(fg.scene(), THREE)

  let lastClickId = ''
  let lastClickAt = 0
  fg.onNodeHover(node => {
    el.style.cursor = node ? 'pointer' : 'grab'
    const next = node ? node.id : ''
    if (next !== hoverKey) {
      hoverKey = next
      fg.linkColor(fg.linkColor()).linkWidth(fg.linkWidth()).linkDirectionalParticles(fg.linkDirectionalParticles())
    }
  })
  fg.onNodeClick(node => {
    if (!node) return
    const now = Date.now()
    const isDouble = lastClickId === node.id && (now - lastClickAt) < 380
    lastClickId = node.id
    lastClickAt = now
    focusKey = node.id
    fg.linkColor(fg.linkColor()).linkWidth(fg.linkWidth()).linkDirectionalParticles(fg.linkDirectionalParticles())
    const dist = 115
    const hyp = Math.hypot(node.x || 0, node.y || 0, node.z || 0) || 1
    const ratio = 1 + dist / hyp
    fg.cameraPosition({ x: (node.x || 0) * ratio, y: (node.y || 0) * ratio, z: (node.z || 0) * ratio }, node, 700)
    showWsGraphQuickBar(containerId, node.rawNode)
    if (isDouble && node.rawNode) {
      const raw = node.rawNode
      if (raw.nodeType === 'video') openVideoDetail(raw.meta?.videoId || raw.id.replace(/^video:/, ''))
      else if (raw.nodeType === 'entity') {
        switchView('projects')
        loadGraph('entity', raw.meta?.entityId || raw.id.replace(/^entity:/, ''), raw.label)
      }
    }
  })

  fg.d3Force('charge')?.strength(-220)
  fg.d3Force('link')?.distance(72)
  const hud = document.createElement('div')
  hud.className = 'kg-3d-hud'
  hud.textContent = '🌌 3D 知识星图 · 左键旋转 / 滚轮缩放 / 单击飞向星辰 / 双击打开或下钻'
  el.appendChild(hud)
  setTimeout(() => { try { fg.zoomToFit(550, 56) } catch { /* ignore */ } }, 380)
  ws3dInstances.set(containerId, fg)
  if (wsState.graphSpin) startWs3dSpin(containerId)
}

function renderWsGraphHeaderControls(containerId, graphNodes, graphEdges, showMindMapBtn) {
  const is3d = wsState.graphMode !== '2d'
  const layoutOpts = is3d
    ? `<option value="galaxy" ${wsState.graphLayout === 'galaxy' ? 'selected' : ''}>🌌 星系力导布局</option><option value="dag" ${wsState.graphLayout === 'dag' ? 'selected' : ''}>🧬 3D 层级星云</option><option value="sphere" ${wsState.graphLayout === 'sphere' ? 'selected' : ''}>🪐 球面星环布局</option>`
    : `<option value="force" ${wsState.graphLayout === 'force' ? 'selected' : ''}>力导向布局</option><option value="dagre" ${wsState.graphLayout === 'dagre' ? 'selected' : ''}>层级树布局</option><option value="radial" ${wsState.graphLayout === 'radial' ? 'selected' : ''}>辐射星图</option><option value="concentric" ${wsState.graphLayout === 'concentric' ? 'selected' : ''}>同心圆</option>`
  return `
    <div class="ws-graph-head">
      <div class="row" style="gap:6px;flex-wrap:wrap;">
        <strong style="font-size:13px;">${is3d ? '🌌 三维知识星图（WebGL 3D）' : '🕸️ 专业知识图谱（AntV G6）'}</strong>
        <div class="seg-row auto-fit">
          <button class="seg-btn ${is3d ? 'active' : ''}" onclick="setWsGraphMode('3d')">🌌 3D 星图</button>
          <button class="seg-btn ${!is3d ? 'active' : ''}" onclick="setWsGraphMode('2d')">🕸️ 2D 平面</button>
        </div>
        <select class="ctl-select" style="height:26px;font-size:11.5px;padding:0 24px 0 8px;" onchange="setWsGraphLayout(this.value)">${layoutOpts}</select>
        <span class="badge">${graphNodes.length} 节点 · ${graphEdges.length} 关系</span>
      </div>
      <div class="row" style="gap:5px;flex-wrap:wrap;">
        ${is3d ? `<button class="btn sm ${wsState.graphSpin ? 'primary' : ''}" id="${containerId}_spinBtn" onclick="toggleWsGraphSpin(${escJs(containerId)})">🔄 自转</button>` : ''}
        <button class="btn sm" onclick="resetWsGraphZoom(${escJs(containerId)})">适应画布</button>
        <button class="btn sm" onclick="exportWsGraphPng(${escJs(containerId)})">导出 PNG</button>
        ${showMindMapBtn ? `<button class="btn sm soft" onclick="setTopicSubTab('graph')">🧠 思维导图</button>` : ''}
        <button class="btn sm" onclick="toggleWsGraphCollapsed()">${wsState.graphCollapsed ? '展开' : '收起'}</button>
      </div>
    </div>
  `
}

function renderWsOverviewGraph(containerId, graph) {
  if (wsState.graphMode === '2d') renderWsMiniG6Graph(containerId, graph)
  else renderWsMini3dGraph(containerId, graph)
}

function renderWsMiniG6Graph(containerId, graph) {
  const el = document.getElementById(containerId)
  if (!el) return
  destroyWsGraphInstance(containerId)
  el.innerHTML = ''
  const nodes = graph?.nodes || []
  const edges = graph?.edges || []
  if (!nodes.length) {
    el.innerHTML = '<div class="meta" style="height:100%;display:grid;place-items:center;text-align:center;padding:16px;">暂无知识图谱节点，点击下方「选入笔记」或「导入导图」即可自动构建本专题/课程语义网络。</div>'
    return
  }
  if (typeof window.G6 === 'undefined') {
    el.innerHTML = `<div style="padding:12px;display:flex;flex-wrap:wrap;gap:6px;">${nodes.map(n => `<span class="badge ${n.nodeType === 'entity' ? 'green' : 'accent'}">${escHtml(n.label)}</span>`).join('')}</div>`
    return
  }
  const cs = getComputedStyle(document.documentElement)
  const panelBg = cs.getPropertyValue('--panel').trim() || '#1a1b26'
  const textColor = cs.getPropertyValue('--text').trim() || '#c0caf5'
  const strokeColor = cs.getPropertyValue('--line-strong').trim() || '#3b4261'
  const cAccent = cs.getPropertyValue('--accent').trim() || '#7aa2f7'
  const cGreen = cs.getPropertyValue('--green').trim() || '#9ece6a'
  const cPurple = cs.getPropertyValue('--purple').trim() || '#bb9af7'
  const cCyan = cs.getPropertyValue('--cyan').trim() || '#7dcfff'
  const short = (s, n = 12) => { const str = String(s || ''); return str.length > n ? str.slice(0, n - 1) + '…' : str }

  const g6Nodes = nodes.map(n => {
    const isGh = n.nodeType === 'entity' && n.meta?.kind === 'github_repo'
    const color = n.nodeType === 'category' ? cPurple : isGh ? cCyan : n.nodeType === 'entity' ? cGreen : cAccent
    const icon = n.nodeType === 'category' ? '🧭 ' : isGh ? '⭐ ' : n.nodeType === 'entity' ? '🧩 ' : '📄 '
    return {
      id: n.id,
      rawNode: n,
      label: icon + short(n.label, n.nodeType === 'category' ? 14 : 11),
      type: 'rect',
      size: n.nodeType === 'category' ? [144, 34] : [126, 28],
      style: {
        fill: n.nodeType === 'category' ? color : panelBg,
        stroke: color,
        lineWidth: n.nodeType === 'category' ? 2.2 : 1.5,
        radius: n.nodeType === 'category' ? 10 : 14,
        cursor: 'pointer',
      },
      labelCfg: {
        style: {
          fill: n.nodeType === 'category' ? '#fff' : textColor,
          fontSize: n.nodeType === 'category' ? 12 : 11,
          fontWeight: n.nodeType === 'category' ? 700 : 500,
        },
      },
    }
  })

  const nodeIdSet = new Set(nodes.map(n => n.id))
  const g6Edges = edges
    .map(e => ({
      source: `${e.sourceType}:${e.sourceId}`,
      target: `${e.targetType}:${e.targetId}`,
      style: { stroke: strokeColor, lineWidth: 1.2, opacity: 0.72, endArrow: { path: window.G6.Arrow.triangle(5, 6, 4), fill: strokeColor } },
    }))
    .filter(e => nodeIdSet.has(e.source) && nodeIdSet.has(e.target))

  const layoutCfg = wsState.graphLayout === 'dagre'
    ? { type: 'dagre', rankdir: 'LR', nodesep: 28, ranksep: 56 }
    : wsState.graphLayout === 'radial'
      ? { type: 'radial', unitRadius: 110, preventOverlap: true }
      : wsState.graphLayout === 'concentric'
        ? { type: 'concentric', minNodeSpacing: 32 }
        : { type: 'force', preventOverlap: true, nodeSpacing: 22, linkDistance: 95 }

  const width = Math.max(320, el.clientWidth || 640)
  const height = Math.max(420, el.clientHeight || 480)
  const g = new window.G6.Graph({
    container: el,
    width,
    height,
    fitView: true,
    fitViewPadding: 28,
    modes: { default: ['drag-canvas', 'zoom-canvas', 'drag-node'] },
    layout: layoutCfg,
  })
  g.data({ nodes: g6Nodes, edges: g6Edges })
  g.render()
  g.on('node:click', evt => {
    const raw = evt.item?.getModel?.()?.rawNode
    if (!raw) return
    if (raw.nodeType === 'video') {
      openVideoDetail(raw.meta?.videoId || raw.id.replace(/^video:/, ''))
    } else if (raw.nodeType === 'entity') {
      switchView('projects')
      loadGraph('entity', raw.meta?.entityId || raw.id.replace(/^entity:/, ''), raw.label)
    }
  })
  wsG6Instances.set(containerId, g)
}

function renderWsNotesListOrCards(topicId, videos, isLearning) {
  const vm = wsState.noteViewMode || 'list'
  const headerBar = `
    <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
      <div class="row" style="gap:6px;flex-wrap:wrap;">
        <strong style="font-size:13.5px;">📚 ${isLearning ? '课程知识资料' : '专题知识笔记'} (${videos.length})</strong>
        <button class="btn sm primary" onclick="openTopicNotePicker(${escJs(topicId)})">☑️ 从知识库选入</button>
        <button class="btn sm soft" onclick="openTopicImportModal(${escJs(topicId)})">📥 导入笔记 / 导图</button>
        <button class="btn sm" onclick="distillTopicToSkill(${escJs(topicId)})">🧪 蒸馏为 Skill</button>
      </div>
      <div class="seg-row auto-fit">
        <button class="seg-btn ${vm === 'list' ? 'active' : ''}" onclick="setWsNoteViewMode('list')">📋 列表</button>
        <button class="seg-btn ${vm === 'card' ? 'active' : ''}" onclick="setWsNoteViewMode('card')">🗂️ 卡片</button>
      </div>
    </div>
  `
  if (!videos.length) {
    return `${headerBar}<div class="meta" style="padding:24px;text-align:center;">暂无关联知识，点击上方「从知识库选入」或「导入笔记 / 导图」。</div>`
  }
  if (vm === 'card') {
    return `
      ${headerBar}
      <div class="cards">
        ${videos.map(v => {
          const pm = typeof platformBadgeMeta === 'function' ? platformBadgeMeta(v.platform) : { cls: '', label: v.platform }
          return `
            <article class="card clickable" onclick="openVideoDetail(${escJs(v.id)})">
              <div class="row" style="justify-content:space-between;gap:6px;">
                <span class="badge ${pm.cls}">${pm.label} · ${escHtml(v.categoryName || v.categoryId || '综合')}</span>
                <span class="badge ${v.valueTier === 'L3' ? 'green' : 'accent'}">⭐${Number(v.qualityScore ?? 3.5).toFixed(1)} ${escHtml(v.valueTier || 'L2')}</span>
              </div>
              <div class="card-title">${escHtml(v.title)}</div>
              <div class="card-summary">${escHtml((v.summary || '').slice(0, 140))}</div>
              <div class="row" style="margin-top:auto;padding-top:6px;border-top:1px solid var(--line);justify-content:space-between;">
                <span class="meta" style="font-size:11px;">${escHtml((v.publishedAt || v.createdAt || '').slice(0, 10))}</span>
                <div class="row" style="gap:4px;">
                  <button class="btn sm" onclick="event.stopPropagation();openVideoDetail(${escJs(v.id)})">阅读</button>
                  <button class="btn sm" onclick="event.stopPropagation();removeVideoFromTopicWs(${escJs(topicId)}, ${escJs(v.id)})">移出</button>
                </div>
              </div>
            </article>
          `
        }).join('')}
      </div>
    `
  }
  return `
    ${headerBar}
    <div class="notes-list">
      ${videos.map(v => {
        const pm = typeof platformBadgeMeta === 'function' ? platformBadgeMeta(v.platform) : { cls: '', label: v.platform }
        return `
          <div class="note-row" onclick="openVideoDetail(${escJs(v.id)})">
            <span class="badge ${pm.cls}">${pm.label}</span>
            <div class="note-row-main">
              <div class="note-row-title">${escHtml(v.title)}</div>
              <div class="note-row-sub">${escHtml(v.categoryName || v.categoryId || '综合')} · ${escHtml((v.summary || '').slice(0, 110))}</div>
            </div>
            <div class="note-row-right">
              <span class="badge ${v.valueTier === 'L3' ? 'green' : 'accent'}" style="font-size:11px;">⭐${Number(v.qualityScore ?? 3.5).toFixed(1)} ${escHtml(v.valueTier || 'L2')}</span>
              <button class="btn sm" onclick="event.stopPropagation();removeVideoFromTopicWs(${escJs(topicId)}, ${escJs(v.id)})">移出</button>
            </div>
          </div>
        `
      }).join('')}
    </div>
  `
}

const TOPIC_KIND_LABELS = {
  product: '📦 产品',
  industry: '🏢 行业',
  tech: '🧩 技术',
  learning: '🎓 学习',
}
const DOC_KIND_LABELS = {
  analysis: '📊 数据/行业分析',
  prd: '📦 产品 PRD',
  design: '🏗️ 系统设计',
  brief: '📑 专题汇报',
}

function openCreateTopicModal(defaultKind = 'product') {
  document.getElementById('tcName').value = ''
  document.getElementById('tcGoal').value = ''
  document.getElementById('tcKind').value = defaultKind
  document.getElementById('topicCreateModalTitle').textContent = defaultKind === 'learning' ? '🎓 新建学习课程' : '🧭 新建专题'
  document.getElementById('topicCreateBackdrop').classList.remove('hidden')
}
function closeTopicCreateModal() {
  document.getElementById('topicCreateBackdrop').classList.add('hidden')
}
async function submitCreateTopicModal() {
  const name = document.getElementById('tcName').value.trim()
  const kind = document.getElementById('tcKind').value
  const goal = document.getElementById('tcGoal').value.trim()
  if (!name) { toast('请输入名称', 'err'); return }
  const data = await api('/topics', {
    method: 'POST',
    body: JSON.stringify({ name, kind, goal, description: goal }),
  })
  if (!data.ok) { toast(data.error || '创建失败', 'err'); return }
  closeTopicCreateModal()
  await loadOverview()
  if (kind === 'learning') {
    wsState.selectedCourseId = data.topic.id
    if (state.view !== 'learning') switchView('learning')
    else await loadLearningWorkspace()
  } else {
    wsState.selectedTopicId = data.topic.id
    if (state.view !== 'topics') switchView('topics')
    else await loadTopicsWorkspace()
  }
  toast(`已创建「${data.topic.name}」`, 'ok')
}

function setTopicKindFilter(kind) {
  wsState.topicKindFilter = kind
  document.querySelectorAll('#topicKindFilterSeg .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.kind === kind))
  loadTopicsWorkspace()
}

async function loadTopicsWorkspace() {
  const data = await api(`/topics?kind=${encodeURIComponent(wsState.topicKindFilter)}`)
  if (!data.ok) return
  wsState.topics = data.topics || []
  renderTopicsSidebar()
  if (!wsState.selectedTopicId || !wsState.topics.some(t => t.id === wsState.selectedTopicId)) {
    wsState.selectedTopicId = wsState.topics[0]?.id || null
  }
  if (wsState.selectedTopicId) {
    await selectTopicWorkspace(wsState.selectedTopicId)
  } else {
    document.getElementById('topicWsMain').innerHTML = `<div class="meta" style="padding:40px 16px;text-align:center;">暂无专题，点击左侧「+ 新建专题」开始围绕产品/业务/技术方向沉淀知识。</div>`
  }
}

function renderTopicsSidebar() {
  const el = document.getElementById('topicWsList')
  if (!el) return
  if (!wsState.topics.length) {
    el.innerHTML = '<div class="meta" style="padding:12px 4px;text-align:center;">暂无匹配专题</div>'
    return
  }
  el.innerHTML = wsState.topics.map(t => `
    <div class="ws-list-item ${t.id === wsState.selectedTopicId ? 'active' : ''}" onclick="selectTopicWorkspace(${escJs(t.id)})">
      <div class="row" style="justify-content:space-between;gap:6px;">
        <strong style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(t.name)}</strong>
        <span class="badge" style="font-size:10px;">${TOPIC_KIND_LABELS[t.kind] || '🧭 专题'}</span>
      </div>
      <div class="meta" style="font-size:11px;">📚 ${t.videoCount || 0} 篇笔记 · 📄 ${t.docCount || 0} 篇文档${t.autoExpand ? ' · 🤖自动延伸' : ''}</div>
    </div>
  `).join('')
}

async function selectTopicWorkspace(topicId) {
  wsState.selectedTopicId = topicId
  renderTopicsSidebar()
  const data = await api(`/topics/${encodeURIComponent(topicId)}/workspace`)
  if (!data.ok) { toast(data.error || '加载专题失败', 'err'); return }
  wsState.topicWorkspace = data
  if (!wsState.selectedDocId || !(data.documents || []).some(d => d.id === wsState.selectedDocId)) {
    wsState.selectedDocId = data.documents?.[0]?.id || null
  }
  renderTopicMain()
}

function setTopicSubTab(tab) {
  wsState.topicSubTab = tab
  renderTopicMain()
}

function renderTopicMain() {
  const box = document.getElementById('topicWsMain')
  const ws = wsState.topicWorkspace
  if (!box || !ws?.topic) return
  const t = ws.topic
  const videos = ws.videos || []
  const docs = ws.documents || []
  const radar = t.breadthRadar

  const graphNodes = ws.graph?.nodes || []
  const graphEdges = ws.graph?.edges || []
  const entityNodes = graphNodes.filter(n => n.nodeType === 'entity')
  const ghCount = entityNodes.filter(n => n.meta?.kind === 'github_repo').length
  const kpCount = entityNodes.length - ghCount
  const gapCount = radar?.gaps?.length || 0

  let bodyHtml = ''
  if (wsState.topicSubTab === 'notes') {
    bodyHtml = `
      <div class="ws-mid-split">
        <div class="ws-kpi-col">
          <div class="ws-kpi-card"><span class="ws-kpi-lbl">📚 收录知识笔记</span><span class="ws-kpi-val">${videos.length}</span></div>
          <div class="ws-kpi-card"><span class="ws-kpi-lbl">🧩 核心知识点</span><span class="ws-kpi-val">${kpCount}</span></div>
          <div class="ws-kpi-card"><span class="ws-kpi-lbl">⭐ 开源项目</span><span class="ws-kpi-val">${ghCount}</span></div>
          <div class="ws-kpi-card"><span class="ws-kpi-lbl">📄 专题专业文档</span><span class="ws-kpi-val">${docs.length}</span></div>
          <div class="ws-kpi-card"><span class="ws-kpi-lbl">🔭 待补知识盲区</span><span class="ws-kpi-val">${gapCount}</span></div>
        </div>
        <div class="ws-graph-card">
          ${renderWsGraphHeaderControls('topicOverviewGraphCanvas', graphNodes, graphEdges, true)}
          <div id="topicOverviewGraphCanvas" class="ws-graph-canvas ${wsState.graphMode === '2d' ? 'mode-2d' : ''} ${wsState.graphCollapsed ? 'collapsed' : ''}"></div>
        </div>
      </div>
      ${renderWsNotesListOrCards(t.id, videos, false)}
    `
  } else if (wsState.topicSubTab === 'research') {
    bodyHtml = `
      <div class="check-card" style="display:flex;flex-direction:column;gap:10px;">
        <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <strong>🔭 广度扫描与深度研究延伸</strong>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">
            <input type="checkbox" ${t.autoExpand ? 'checked' : ''} onchange="toggleTopicAutoExpand(${escJs(t.id)}, this.checked)" style="accent-color:var(--accent);" />
            <span>🤖 开启自动延伸（每 24h 最多自动深研 1 篇未覆盖盲区）</span>
          </label>
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap;">
          <button class="btn sm primary" id="btnRunBreadth" onclick="runTopicBreadthRadar(${escJs(t.id)})">🌐 一键广度扫描（竞品/生态/盲区雷达）</button>
          <input id="depthFocusInput" class="ctl-input" style="flex:1;min-width:200px;height:30px;" placeholder="输入任意细分课题进行深度研究成文入库..." />
          <button class="btn sm soft" id="btnRunDepth" onclick="runTopicDepthResearch(${escJs(t.id)})">🔬 深度研究成文</button>
        </div>
      </div>
      ${radar ? `
        <div class="check-card" style="display:flex;flex-direction:column;gap:10px;">
          <div><strong>🌐 专题生态全景综述</strong> <span class="meta">(${escHtml(radar.updatedAt?.slice(0, 16).replace('T', ' ') || '')})</span></div>
          <div style="font-size:13px;line-height:1.6;">${escHtml(radar.summary)}</div>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px;">
            ${(radar.landscape || []).map(l => `
              <div style="padding:9px;border-radius:8px;background:var(--panel);border:1px solid var(--line);">
                <div class="row" style="justify-content:space-between;">
                  <strong style="font-size:12.5px;">${escHtml(l.area)}</strong>
                  <span class="badge ${l.status === 'covered' ? 'green' : l.status === 'partial' ? 'amber' : ''}">${l.status === 'covered' ? '已覆盖' : l.status === 'partial' ? '部分覆盖' : '盲区'}</span>
                </div>
                <div class="meta" style="margin-top:4px;font-size:11.5px;">${escHtml(l.note)}</div>
              </div>
            `).join('')}
          </div>
          <strong style="font-size:13px;margin-top:4px;">🎯 推荐深度研究课题（点击一键成文入库）</strong>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${(radar.gaps || []).map(g => `
              <div style="padding:10px;border-radius:8px;background:var(--panel);border:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;gap:10px;">
                <div>
                  <div style="font-weight:700;font-size:13px;">[${escHtml(g.priority.toUpperCase())}] ${escHtml(g.title)}</div>
                  <div class="meta" style="font-size:11.5px;margin-top:2px;">${escHtml(g.rationale)}</div>
                </div>
                <button class="btn sm primary" onclick="runTopicDepthResearch(${escJs(t.id)}, ${escJs(g.title)})">🔬 深研成文</button>
              </div>
            `).join('')}
          </div>
        </div>
      ` : '<div class="meta" style="padding:20px;text-align:center;">点击「一键广度扫描」，Agent 将分析当前专题覆盖度并找出待补齐的竞品/技术盲区。</div>'}
    `
  } else if (wsState.topicSubTab === 'graph') {
    bodyHtml = `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
        <div class="check-card" style="display:flex;flex-direction:column;gap:8px;">
          <strong>🕸️ 专题知识子图谱（${ws.graph?.nodes?.length || 0} 节点 · ${ws.graph?.edges?.length || 0} 关系）</strong>
          <div id="topicSubGraphBox" style="height:380px;border:1px solid var(--line);border-radius:8px;overflow:auto;padding:10px;background:var(--panel);"></div>
        </div>
        <div class="check-card" style="display:flex;flex-direction:column;gap:8px;">
          <div class="row" style="justify-content:space-between;">
            <strong>🧠 专题全景思维导图</strong>
            <button class="btn sm" onclick="openTopicImportModal(${escJs(t.id)})">📥 导入 .xmind / .mm</button>
          </div>
          <div id="topicMindMapBox" style="height:380px;border:1px solid var(--line);border-radius:8px;overflow:auto;padding:10px;background:var(--panel);"></div>
        </div>
      </div>
    `
  } else if (wsState.topicSubTab === 'docs') {
    const activeDoc = docs.find(d => d.id === wsState.selectedDocId) || docs[0] || null
    const showGallery = !docs.length || wsState.docShowTemplates
    const docTemplates = [
      { kind: 'analysis', icon: '📊', title: '数据与行业分析报告', desc: '综合专题笔记梳理行业现状、关键数据指标、竞品格局对比与机会风险评估。' },
      { kind: 'prd', icon: '📦', title: '产品需求文档 (PRD)', desc: '沉淀商业目标、目标用户与场景、核心功能架构、交互规格及验收指标。' },
      { kind: 'design', icon: '🏗️', title: '系统架构与详细设计', desc: '输出总体架构、模块拆分、核心数据模型、接口契约与稳定性演进方案。' },
      { kind: 'brief', icon: '📑', title: '专题汇报讲义', desc: '一页纸核心结论、典型案例与下一步推进计划，适合直接导出 PPTX / PDF 汇报。' },
    ]
    const galleryHtml = `
      <div class="check-card" style="display:flex;flex-direction:column;gap:12px;">
        <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <div>
            <strong style="font-size:14px;">✨ 选择一份专业文档模板，基于本专题 ${videos.length} 篇笔记一键生成</strong>
            <div class="meta" style="margin-top:2px;">生成后自动持久化保存、支持在线编辑、一键导出 Markdown / PDF / PPTX 并同步 Obsidian</div>
          </div>
          ${docs.length ? `<button class="btn sm" onclick="wsState.docShowTemplates=false;renderTopicMain()">返回文档列表</button>` : ''}
        </div>
        <div class="row" style="justify-content:flex-start;gap:8px;">
          <input id="tdocCustomPrompt" class="ctl-input" style="flex:1;" placeholder="可选：补充生成侧重点（如：重点对比成本与性能指标，面向管理层汇报）" />
        </div>
        <div class="doc-tpl-grid">
          ${docTemplates.map(tpl => `
            <div class="doc-tpl-card">
              <div class="doc-tpl-icon">${tpl.icon}</div>
              <div class="doc-tpl-title">${tpl.title}</div>
              <div class="doc-tpl-desc">${tpl.desc}</div>
              <button class="btn sm primary" style="align-self:flex-start;margin-top:4px;" onclick="generateTopicDoc(${escJs(t.id)}, ${escJs(tpl.kind)})">✨ 一键生成</button>
            </div>
          `).join('')}
        </div>
      </div>
    `
    bodyHtml = showGallery ? galleryHtml : `
      <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
        <strong style="font-size:13.5px;">📄 已生成专题文档 (${docs.length})</strong>
        <button class="btn sm primary" onclick="wsState.docShowTemplates=true;renderTopicMain()">+ 基于模板生成新文档</button>
      </div>
      <div style="display:grid;grid-template-columns:230px minmax(0,1fr);gap:12px;align-items:start;">
        <div style="display:flex;flex-direction:column;gap:6px;">
          ${docs.map(d => `
            <div class="ws-list-item ${activeDoc && d.id === activeDoc.id ? 'active' : ''}" onclick="wsState.selectedDocId=${escJs(d.id)};wsState.docEditMode=false;renderTopicMain()">
              <div style="font-weight:700;font-size:12.5px;">${escHtml(d.title)}</div>
              <div class="meta" style="font-size:11px;">${DOC_KIND_LABELS[d.docKind] || d.docKind} · ${escHtml(d.updatedAt.slice(0, 10))}</div>
            </div>
          `).join('')}
        </div>
        <div>
          ${activeDoc ? `
            <div style="display:flex;flex-direction:column;gap:10px;">
              <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
                <input id="tdocTitleInp" class="ctl-input" value="${escHtml(activeDoc.title)}" style="flex:1;min-width:200px;font-weight:700;" />
                <div class="row" style="justify-content:flex-start;gap:6px;flex-wrap:wrap;">
                  <button class="btn sm ${wsState.docEditMode ? '' : 'soft'}" onclick="wsState.docEditMode=!wsState.docEditMode;renderTopicMain()">${wsState.docEditMode ? '👁️ 预览' : '✏️ 编辑'}</button>
                  ${wsState.docEditMode ? `<button class="btn sm primary" onclick="saveTopicDoc(${escJs(t.id)}, ${escJs(activeDoc.id)})">💾 保存</button>` : ''}
                  <button class="btn sm" onclick="exportTopicDoc(${escJs(t.id)}, ${escJs(activeDoc.id)}, 'markdown')">导出 MD</button>
                  <button class="btn sm" onclick="exportTopicDoc(${escJs(t.id)}, ${escJs(activeDoc.id)}, 'pdf')">导出 PDF</button>
                  <button class="btn sm" onclick="exportTopicDoc(${escJs(t.id)}, ${escJs(activeDoc.id)}, 'pptx')">导出 PPTX</button>
                  <button class="btn sm danger" onclick="deleteTopicDoc(${escJs(t.id)}, ${escJs(activeDoc.id)})">🗑️</button>
                </div>
              </div>
              ${wsState.docEditMode
                ? `<textarea id="tdocMdArea" class="ctl-textarea" rows="18" style="font-family:var(--font-mono);font-size:12.5px;line-height:1.6;">${escHtml(activeDoc.markdownContent)}</textarea>`
                : `<div class="doc-preview-box">${escHtml(activeDoc.markdownContent)}</div>`}
            </div>
          ` : ''}
        </div>
      </div>
    `
  }

  box.innerHTML = `
    <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:10px;">
      <div>
        <div class="row" style="gap:8px;">
          <h2 style="margin:0;font-size:18px;">${escHtml(t.name)}</h2>
          <span class="badge accent">${TOPIC_KIND_LABELS[t.kind] || '🧭 专题'}</span>
        </div>
        ${t.goal ? `<div class="meta" style="margin-top:4px;">🎯 目标：${escHtml(t.goal)}</div>` : ''}
      </div>
      <div class="row" style="gap:6px;flex-wrap:wrap;">
        <button class="btn sm soft" onclick="cloneTopicBetweenModes(${escJs(t.id)}, 'learning')">🎓 转入学习库建计划</button>
        <button class="btn sm" onclick="deleteTopicFromWs(${escJs(t.id)}, 'topics')">🗑️ 删除专题</button>
      </div>
    </div>
    <div class="ws-subtabs">
      <div class="ws-subtab ${wsState.topicSubTab === 'notes' ? 'active' : ''}" onclick="setTopicSubTab('notes')">📚 专题笔记与导入 (${videos.length})</div>
      <div class="ws-subtab ${wsState.topicSubTab === 'research' ? 'active' : ''}" onclick="setTopicSubTab('research')">🔭 广度 / 深度延伸</div>
      <div class="ws-subtab ${wsState.topicSubTab === 'graph' ? 'active' : ''}" onclick="setTopicSubTab('graph')">🕸️ 专题图谱 &amp; 思维导图</div>
      <div class="ws-subtab ${wsState.topicSubTab === 'docs' ? 'active' : ''}" onclick="setTopicSubTab('docs')">📄 专题文档库 (${docs.length})</div>
    </div>
    ${bodyHtml}
  `
  if (wsState.topicSubTab === 'notes' && !wsState.graphCollapsed) {
    renderWsOverviewGraph('topicOverviewGraphCanvas', ws.graph)
  }
  if (wsState.topicSubTab === 'graph') {
    renderSimpleGraphAndMindMap('topicSubGraphBox', 'topicMindMapBox', ws.graph, ws.mindmap)
  }
}

function renderSimpleGraphAndMindMap(graphBoxId, mmBoxId, graph, mindmap) {
  const gBox = document.getElementById(graphBoxId)
  if (gBox) {
    const nodes = graph?.nodes || []
    const edges = graph?.edges || []
    if (!nodes.length) {
      gBox.innerHTML = '<div class="meta">暂无图谱节点，请先选入笔记。</div>'
    } else {
      const entities = nodes.filter(n => n.nodeType === 'entity')
      const videos = nodes.filter(n => n.nodeType === 'video')
      gBox.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:8px;">
          <div><strong style="font-size:12px;">🧩 核心知识点与项目 (${entities.length})</strong></div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            ${entities.map(e => `<span class="badge green" style="cursor:pointer;" onclick="switchView('projects');loadGraph('entity',${escJs(e.id.replace(/^entity:/,''))},${escJs(e.label)})">${escHtml(e.label)}</span>`).join('') || '<span class="meta">暂无抽取实体</span>'}
          </div>
          <div style="margin-top:6px;"><strong style="font-size:12px;">🎬 关联笔记 (${videos.length})</strong></div>
          ${videos.map(v => `<div style="font-size:12px;cursor:pointer;color:var(--accent-ink);" onclick="openVideoDetail(${escJs(v.id.replace(/^video:/,''))})">• ${escHtml(v.label)}</div>`).join('')}
          <div class="meta" style="margin-top:6px;">共 ${edges.length} 条语义边（点击知识点可跳转 3D 全局星图聚焦）</div>
        </div>
      `
    }
  }
  const mBox = document.getElementById(mmBoxId)
  if (mBox) {
    if (!mindmap) {
      mBox.innerHTML = '<div class="meta">暂无思维导图</div>'
    } else {
      const renderTree = (node, depth = 0) => `
        <div style="margin-left:${depth * 14}px;padding:3px 0;font-size:${depth === 0 ? 13.5 : 12}px;font-weight:${depth <= 1 ? 700 : 400};">
          ${depth === 0 ? '🌳 ' : depth === 1 ? '🌿 ' : '• '}${escHtml(node.label)}
          ${(node.children || []).map(ch => renderTree(ch, depth + 1)).join('')}
        </div>
      `
      mBox.innerHTML = renderTree(mindmap, 0)
    }
  }
}

async function removeVideoFromTopicWs(topicId, videoId) {
  await api(`/topics/${encodeURIComponent(topicId)}/videos/${encodeURIComponent(videoId)}`, { method: 'DELETE' })
  if (state.view === 'learning') await selectLearningCourse(topicId)
  else await selectTopicWorkspace(topicId)
  toast('已从当前专题/课程移出（原知识笔记保留在原子库）', 'ok')
}

async function toggleTopicAutoExpand(topicId, enabled) {
  const data = await api(`/topics/${encodeURIComponent(topicId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ autoExpand: enabled }),
  })
  if (data.ok) {
    toast(enabled ? '已开启自动延伸（每 24h 最多自动深研 1 篇）' : '已关闭自动延伸', 'ok')
    await loadTopicsWorkspace()
  }
}

async function runTopicBreadthRadar(topicId) {
  const btn = document.getElementById('btnRunBreadth')
  if (btn) { btn.disabled = true; btn.textContent = '🌐 正在扫描全景生态...' }
  try {
    const data = await api(`/topics/${encodeURIComponent(topicId)}/expand-breadth`, {
      method: 'POST',
      body: JSON.stringify({ includeWeb: true }),
    })
    if (!data.ok) throw new Error(data.error || '广度扫描失败')
    toast('广度雷达扫描完成！', 'ok')
    await selectTopicWorkspace(topicId)
  } catch (err) {
    toast('广度扫描失败：' + (err.message || err), 'err')
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🌐 一键广度扫描（竞品/生态/盲区雷达）' }
  }
}

async function runTopicDepthResearch(topicId, presetTopic) {
  const focusTopic = presetTopic || (document.getElementById('depthFocusInput')?.value || '').trim()
  if (!focusTopic) { toast('请输入或选择一个深度研究课题', 'err'); return }
  const btn = document.getElementById('btnRunDepth')
  if (btn) { btn.disabled = true; btn.textContent = '🔬 深研成文中...' }
  try {
    const data = await api(`/topics/${encodeURIComponent(topicId)}/expand-depth`, {
      method: 'POST',
      body: JSON.stringify({ focusTopic, includeWeb: true }),
    })
    if (!data.ok) throw new Error(data.error || '深度研究失败')
    toast(`深度研究成文《${data.video.title}》已入库并加入专题！`, 'ok')
    await loadOverview()
    await selectTopicWorkspace(topicId)
  } catch (err) {
    toast('深度研究失败：' + (err.message || err), 'err')
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔬 深度研究成文' }
  }
}

async function generateTopicDoc(topicId, docKind) {
  const customPrompt = (document.getElementById('tdocCustomPrompt')?.value || '').trim()
  toast('正在生成专业专题文档，请稍候...', 'ok')
  const data = await api(`/topics/${encodeURIComponent(topicId)}/documents/generate`, {
    method: 'POST',
    body: JSON.stringify({ docKind, customPrompt: customPrompt || undefined }),
  })
  if (!data.ok) { toast(data.error || '生成文档失败', 'err'); return }
  wsState.selectedDocId = data.document.id
  wsState.docShowTemplates = false
  wsState.docEditMode = false
  wsState.topicSubTab = 'docs'
  await selectTopicWorkspace(topicId)
  toast(`已生成并同步 Obsidian：《${data.document.title}》`, 'ok')
}

async function saveTopicDoc(topicId, docId) {
  const title = document.getElementById('tdocTitleInp')?.value.trim()
  const markdownContent = document.getElementById('tdocMdArea')?.value ?? ''
  const data = await api(`/topics/${encodeURIComponent(topicId)}/documents/${encodeURIComponent(docId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ title, markdownContent }),
  })
  if (!data.ok) { toast(data.error || '保存失败', 'err'); return }
  toast('专题文档已保存并同步到 Obsidian', 'ok')
  await selectTopicWorkspace(topicId)
}

async function deleteTopicDoc(topicId, docId) {
  if (!confirm('确认删除这篇专题文档？')) return
  const data = await api(`/topics/${encodeURIComponent(topicId)}/documents/${encodeURIComponent(docId)}`, { method: 'DELETE' })
  if (!data.ok) { toast('删除失败', 'err'); return }
  wsState.selectedDocId = null
  await selectTopicWorkspace(topicId)
  toast('文档已删除', 'ok')
}

async function exportTopicDoc(topicId, docId, format) {
  toast(`正在导出 ${format.toUpperCase()}...`, 'ok')
  const data = await api(`/topics/${encodeURIComponent(topicId)}/documents/${encodeURIComponent(docId)}/export`, {
    method: 'POST',
    body: JSON.stringify({ format }),
  })
  if (!data.ok) { toast(data.error || '导出失败', 'err'); return }
  window.open(data.downloadUrl, '_blank')
  toast(`已导出：${data.filename}`, 'ok')
}

async function cloneTopicBetweenModes(topicId, targetKind) {
  const data = await api(`/topics/${encodeURIComponent(topicId)}/clone-to-kind`, {
    method: 'POST',
    body: JSON.stringify({ targetKind }),
  })
  if (!data.ok) { toast(data.error || '互转失败', 'err'); return }
  await loadOverview()
  if (targetKind === 'learning') {
    wsState.selectedCourseId = data.topic.id
    switchView('learning')
  } else {
    wsState.selectedTopicId = data.topic.id
    switchView('topics')
  }
  toast(`已创建并共享全部笔记：「${data.topic.name}」`, 'ok')
}

async function distillTopicToSkill(topicId) {
  toast('正在将专题/课程资料蒸馏为标准 Agent Skill...', 'ok')
  const data = await api('/skills/distill', {
    method: 'POST',
    body: JSON.stringify({ scopeType: 'topic', topicId }),
  })
  if (!data.ok) { toast(data.error || '蒸馏失败', 'err'); return }
  await loadOverview()
  toast(`已蒸馏草稿 Skill《${data.skill?.name || 'Skill'}》，可前往 Skill 库审阅安装`, 'ok')
}

async function deleteTopicFromWs(topicId, mode) {
  if (!confirm('确认删除此专题/课程？（原知识笔记会保留在知识笔记库中）')) return
  await api(`/topics/${encodeURIComponent(topicId)}`, { method: 'DELETE' })
  await loadOverview()
  if (mode === 'learning') { wsState.selectedCourseId = null; await loadLearningWorkspace() }
  else { wsState.selectedTopicId = null; await loadTopicsWorkspace() }
  toast('已删除', 'ok')
}

/* ---------- Batch Note Picker & MindMap/Note Importer ---------- */
async function openTopicNotePicker(topicId) {
  wsState.pickerTopicId = topicId
  const [allRes, wsRes] = await Promise.all([
    api('/search?libraryStatus=verified&limit=200'),
    api(`/topics/${encodeURIComponent(topicId)}/workspace`),
  ])
  wsState.pickerAllVideos = (allRes.hits || []).map(h => h.video || h)
  wsState.pickerSelectedIds = new Set((wsRes.videos || []).map(v => v.id))
  document.getElementById('topicPickerSearch').value = ''
  renderTopicPickerList()
  document.getElementById('topicPickerBackdrop').classList.remove('hidden')
}
function closeTopicNotePicker() {
  document.getElementById('topicPickerBackdrop').classList.add('hidden')
}
function renderTopicPickerList() {
  const q = (document.getElementById('topicPickerSearch')?.value || '').trim().toLowerCase()
  const list = wsState.pickerAllVideos.filter(v => !q || `${v.title} ${v.summary}`.toLowerCase().includes(q))
  const el = document.getElementById('topicPickerList')
  el.innerHTML = list.map(v => {
    const checked = wsState.pickerSelectedIds.has(v.id)
    return `
      <label class="check-card" style="display:flex;gap:10px;align-items:flex-start;cursor:pointer;">
        <input type="checkbox" ${checked ? 'checked' : ''} onchange="if(this.checked) wsState.pickerSelectedIds.add(${escJs(v.id)}); else wsState.pickerSelectedIds.delete(${escJs(v.id)})" style="margin-top:3px;accent-color:var(--accent);" />
        <div style="min-width:0;flex:1;">
          <div style="font-weight:600;font-size:13px;">${escHtml(v.title)}</div>
          <div class="meta" style="font-size:11.5px;">${escHtml(v.platform)} · ⭐${v.qualityScore ?? 3.5} · ${escHtml((v.summary || '').slice(0, 90))}</div>
        </div>
      </label>
    `
  }).join('') || '<div class="meta" style="padding:20px;text-align:center;">未找到匹配笔记</div>'
}
async function saveTopicPickerSelection() {
  const topicId = wsState.pickerTopicId
  if (!topicId) return
  const currentIds = new Set(((state.view === 'learning' ? wsState.learningWorkspace?.videos : wsState.topicWorkspace?.videos) || []).map(v => v.id))
  const addVideoIds = Array.from(wsState.pickerSelectedIds).filter(id => !currentIds.has(id))
  const removeVideoIds = Array.from(currentIds).filter(id => !wsState.pickerSelectedIds.has(id))
  const data = await api(`/topics/${encodeURIComponent(topicId)}/videos/batch`, {
    method: 'POST',
    body: JSON.stringify({ addVideoIds, removeVideoIds }),
  })
  if (!data.ok) { toast(data.error || '保存失败', 'err'); return }
  closeTopicNotePicker()
  await loadOverview()
  if (state.view === 'learning') await selectLearningCourse(topicId)
  else await selectTopicWorkspace(topicId)
  toast(`已更新选入（新增 ${addVideoIds.length}，移出 ${removeVideoIds.length}）`, 'ok')
}

function openTopicImportModal(topicId) {
  wsState.importTopicId = topicId
  wsState.importFileBase64 = ''
  wsState.importFilename = ''
  document.getElementById('tiFileInput').value = ''
  document.getElementById('tiTitle').value = ''
  document.getElementById('tiContentText').value = ''
  document.getElementById('topicImportBackdrop').classList.remove('hidden')
}
function closeTopicImportModal() {
  document.getElementById('topicImportBackdrop').classList.add('hidden')
}
function onTopicImportFilePicked(input) {
  const file = input.files?.[0]
  if (!file) return
  wsState.importFilename = file.name
  const reader = new FileReader()
  reader.onload = () => {
    const res = String(reader.result || '')
    const idx = res.indexOf(',')
    wsState.importFileBase64 = idx >= 0 ? res.slice(idx + 1) : ''
    if (!document.getElementById('tiTitle').value.trim()) {
      document.getElementById('tiTitle').value = file.name.replace(/\.[^.]+$/, '')
    }
    toast(`已读取文件：${file.name}`, 'ok')
  }
  reader.readAsDataURL(file)
}
async function submitTopicImport() {
  const topicId = wsState.importTopicId
  if (!topicId) return
  const contentText = document.getElementById('tiContentText').value
  if (!wsState.importFileBase64 && !contentText.trim()) {
    toast('请选择 .md/.txt/.xmind/.mm 文件或粘贴文本内容', 'err')
    return
  }
  const btn = document.getElementById('btnSubmitTopicImport')
  if (btn) { btn.disabled = true; btn.textContent = '导入解析中...' }
  try {
    const data = await api(`/topics/${encodeURIComponent(topicId)}/import-note`, {
      method: 'POST',
      body: JSON.stringify({
        filename: wsState.importFilename || 'pasted.md',
        title: document.getElementById('tiTitle').value.trim() || undefined,
        contentBase64: wsState.importFileBase64 || undefined,
        contentText: wsState.importFileBase64 ? undefined : contentText,
        saveAsTopicMindMap: Boolean(document.getElementById('tiSaveMindmap')?.checked),
      }),
    })
    if (!data.ok) throw new Error(data.error || '导入失败')
    closeTopicImportModal()
    await loadOverview()
    if (state.view === 'learning') await selectLearningCourse(topicId)
    else await selectTopicWorkspace(topicId)
    toast(`已导入《${data.video.title}》（${String(data.format || '').toUpperCase()}）`, 'ok')
  } catch (err) {
    toast('导入失败：' + (err.message || err), 'err')
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🚀 开始导入' }
  }
}

/* ==================== LEARNING LIBRARY WORKBENCH ==================== */
async function loadLearningWorkspace() {
  const data = await api('/topics?kind=learning')
  if (!data.ok) return
  wsState.courses = data.topics || []
  renderLearningSidebar()
  if (!wsState.selectedCourseId || !wsState.courses.some(c => c.id === wsState.selectedCourseId)) {
    wsState.selectedCourseId = wsState.courses[0]?.id || null
  }
  if (wsState.selectedCourseId) {
    await selectLearningCourse(wsState.selectedCourseId)
  } else {
    document.getElementById('learningWsMain').innerHTML = `<div class="meta" style="padding:40px 16px;text-align:center;">暂无学习课程，点击左侧「+ 新建课程」或从专题库一键转入，开启系统学习与考试检测。</div>`
  }
}

function renderLearningSidebar() {
  const el = document.getElementById('learningWsList')
  if (!el) return
  if (!wsState.courses.length) {
    el.innerHTML = '<div class="meta" style="padding:12px 4px;text-align:center;">暂无学习课程</div>'
    return
  }
  el.innerHTML = wsState.courses.map(c => {
    const st = c.learningStats || { progressPct: 0, latestScorePct: null, unmasteredWrongCount: 0 }
    return `
      <div class="ws-list-item ${c.id === wsState.selectedCourseId ? 'active' : ''}" onclick="selectLearningCourse(${escJs(c.id)})">
        <div class="row" style="justify-content:space-between;gap:6px;">
          <strong style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">🎓 ${escHtml(c.name)}</strong>
          ${st.latestScorePct !== null ? `<span class="badge ${st.latestScorePct >= 80 ? 'green' : 'amber'}">${st.latestScorePct}%</span>` : ''}
        </div>
        <div class="ws-progress"><i style="width:${st.progressPct || 0}%;"></i></div>
        <div class="meta" style="font-size:11px;">进度 ${st.progressPct || 0}% · 📚 ${c.videoCount || 0} 篇 · 📕 错题 ${st.unmasteredWrongCount || 0}</div>
      </div>
    `
  }).join('')
}

async function selectLearningCourse(courseId) {
  wsState.selectedCourseId = courseId
  renderLearningSidebar()
  const data = await api(`/topics/${encodeURIComponent(courseId)}/workspace`)
  if (!data.ok) { toast(data.error || '加载课程失败', 'err'); return }
  wsState.learningWorkspace = data
  if (!wsState.activeExamId || !(data.exams || []).some(e => e.id === wsState.activeExamId)) {
    wsState.activeExamId = data.exams?.[0]?.id || null
  }
  renderLearningMain()
}

function setLearningSubTab(tab) {
  wsState.learningSubTab = tab
  renderLearningMain()
}

function renderLearningMain() {
  const box = document.getElementById('learningWsMain')
  const ws = wsState.learningWorkspace
  if (!box || !ws?.topic) return
  const c = ws.topic
  const videos = ws.videos || []
  const plan = ws.plan
  const exams = ws.exams || []
  const wrongs = ws.wrongQuestions || []
  const unmasteredCount = wrongs.filter(w => !w.mastered).length
  const st = c.learningStats || { progressPct: 0, completedSteps: 0, totalSteps: 0, latestScorePct: null }

  const lGraphNodes = ws.graph?.nodes || []
  const lGraphEdges = ws.graph?.edges || []
  const lEntities = lGraphNodes.filter(n => n.nodeType === 'entity').length

  let bodyHtml = ''
  if (wsState.learningSubTab === 'materials') {
    bodyHtml = `
      <div class="ws-mid-split">
        <div class="ws-kpi-col">
          <div class="ws-kpi-card"><span class="ws-kpi-lbl">📚 课程资料</span><span class="ws-kpi-val">${videos.length}</span></div>
          <div class="ws-kpi-card"><span class="ws-kpi-lbl">📅 计划完成度</span><span class="ws-kpi-val">${st.progressPct}%</span></div>
          <div class="ws-kpi-card"><span class="ws-kpi-lbl">📝 最近考试得分</span><span class="ws-kpi-val">${st.latestScorePct !== null ? st.latestScorePct + '%' : '—'}</span></div>
          <div class="ws-kpi-card"><span class="ws-kpi-lbl">📕 待复盘错题</span><span class="ws-kpi-val">${unmasteredCount}</span></div>
          <div class="ws-kpi-card"><span class="ws-kpi-lbl">🧩 关联知识点</span><span class="ws-kpi-val">${lEntities}</span></div>
        </div>
        <div class="ws-graph-card">
          ${renderWsGraphHeaderControls('learningOverviewGraphCanvas', lGraphNodes, lGraphEdges, false)}
          <div id="learningOverviewGraphCanvas" class="ws-graph-canvas ${wsState.graphMode === '2d' ? 'mode-2d' : ''} ${wsState.graphCollapsed ? 'collapsed' : ''}"></div>
        </div>
      </div>
      ${renderWsNotesListOrCards(c.id, videos, true)}
    `
  } else if (wsState.learningSubTab === 'plan') {
    bodyHtml = `
      <div class="check-card" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <label style="font-size:12px;">周期(天): <input id="lpDays" type="number" min="1" max="90" value="${plan?.targetDays || 7}" class="ctl-input" style="width:64px;height:28px;" /></label>
        <label style="font-size:12px;">每日(分钟): <input id="lpMins" type="number" min="10" max="240" value="${plan?.dailyMinutes || 30}" class="ctl-input" style="width:72px;height:28px;" /></label>
        <input id="lpGoal" class="ctl-input" style="flex:1;min-width:180px;height:28px;" value="${escHtml(plan?.goal || c.goal || '')}" placeholder="学习目标（如：能独立上线并排查常见故障）" />
        <button class="btn sm primary" id="btnGenPlan" onclick="generateLearningPlanUi(${escJs(c.id)})">✨ AI 生成分阶段学习计划</button>
      </div>
      ${plan?.steps?.length ? `
        <div class="row" style="justify-content:space-between;">
          <strong>📅 打卡进度：${st.completedSteps}/${st.totalSteps} 阶段（${st.progressPct}%）</strong>
          <span class="meta">未完成的首个任务将自动附在每日微信日报中提醒</span>
        </div>
        <div class="ws-progress"><i style="width:${st.progressPct}%;"></i></div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${plan.steps.map(step => `
            <div class="step-card ${step.completed ? 'done' : ''}">
              <input type="checkbox" ${step.completed ? 'checked' : ''} onchange="toggleLearningStepUi(${escJs(c.id)}, ${escJs(step.id)}, this.checked)" style="margin-top:3px;width:16px;height:16px;accent-color:var(--green);cursor:pointer;" />
              <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;">
                <div class="row" style="justify-content:space-between;gap:8px;flex-wrap:wrap;">
                  <div><span class="badge accent">${escHtml(step.phase)}</span> <strong style="font-size:13.5px;">${escHtml(step.title)}</strong></div>
                  <span class="meta">⏱️ 约 ${step.estimatedMinutes} 分钟</span>
                </div>
                <div style="font-size:12.5px;color:var(--text-2);">🎯 目标：${escHtml(step.objective)}</div>
                <div style="font-size:12px;color:var(--green);">🛠️ 实战练习：${escHtml(step.actionTask)}</div>
                ${step.videoIds?.length ? `
                  <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:2px;">
                    ${step.videoIds.map(vid => {
                      const v = videos.find(x => x.id === vid)
                      return v ? `<button class="btn sm" onclick="openVideoDetail(${escJs(v.id)})">📖 ${escHtml(v.title.slice(0, 22))}</button>` : ''
                    }).join('')}
                    <button class="btn sm soft" onclick="generateLearningExamUi(${escJs(c.id)}, ${escJs(step.id)})">📝 测验本阶段</button>
                  </div>
                ` : ''}
              </div>
            </div>
          `).join('')}
        </div>
      ` : '<div class="meta" style="padding:24px;text-align:center;">点击上方「✨ AI 生成分阶段学习计划」，系统将按知识前置依赖自动拆解每日学习路线。</div>'}
    `
  } else if (wsState.learningSubTab === 'exam') {
    const activeExam = exams.find(e => e.id === wsState.activeExamId) || exams[0] || null
    const gradeMap = new Map((activeExam?.grading || []).map(g => [g.questionId, g]))
    bodyHtml = `
      <div class="check-card" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <label style="font-size:12px;">题量:
          <select id="leCount" class="ctl-select" style="width:76px;height:28px;">
            <option value="5">5 题</option>
            <option value="6" selected>6 题</option>
            <option value="10">10 题</option>
            <option value="15">15 题</option>
          </select>
        </label>
        <label style="font-size:12px;">难度:
          <select id="leDiff" class="ctl-select" style="width:92px;height:28px;">
            <option value="basic">基础巩固</option>
            <option value="intermediate" selected>进阶理解</option>
            <option value="practical">实战场景</option>
          </select>
        </label>
        <button class="btn sm primary" id="btnGenExam" onclick="generateLearningExamUi(${escJs(c.id)})">📝 一键出卷（单选+判断+简答）</button>
        ${unmasteredCount > 0 ? `<button class="btn sm soft" onclick="generateLearningExamUi(${escJs(c.id)}, '', true)">🔄 错题专项重考 (${unmasteredCount})</button>` : ''}
      </div>
      ${exams.length > 1 ? `
        <div class="row" style="gap:6px;flex-wrap:wrap;">
          ${exams.slice(0, 6).map(ex => `
            <button class="btn sm ${activeExam && ex.id === activeExam.id ? 'primary' : ''}" onclick="wsState.activeExamId=${escJs(ex.id)};renderLearningMain()">
              ${ex.status === 'graded' ? `✅ ${ex.score}/${ex.maxScore}` : '⏳ 待交卷'} · ${escHtml(ex.scopeLabel.slice(0, 12))}
            </button>
          `).join('')}
        </div>
      ` : ''}
      ${activeExam ? `
        <div class="check-card" style="display:flex;flex-direction:column;gap:12px;">
          <div class="row" style="justify-content:space-between;flex-wrap:wrap;">
            <strong>${escHtml(activeExam.title)}</strong>
            ${activeExam.status === 'graded'
              ? `<span class="badge ${activeExam.score / Math.max(1, activeExam.maxScore) >= 0.8 ? 'green' : 'amber'}">得分：${activeExam.score} / ${activeExam.maxScore}（${Math.round((activeExam.score / Math.max(1, activeExam.maxScore)) * 100)}%）</span>`
              : `<span class="badge accent">作答中 · 满分 ${activeExam.maxScore} 分</span>`}
          </div>
          ${activeExam.status === 'graded' && activeExam.weakPoints?.length ? `<div class="meta" style="color:var(--amber);">⚠️ 本次诊断薄弱知识点：${activeExam.weakPoints.map(escHtml).join('、')}</div>` : ''}
          ${activeExam.questions.map((q, idx) => {
            const g = gradeMap.get(q.id)
            const savedAns = activeExam.answers?.[q.id] || ''
            const typeTag = q.type === 'single_choice' ? '单选题' : q.type === 'true_false' ? '判断题' : '场景简答'
            return `
              <div class="exam-q-card">
                <div class="row" style="justify-content:space-between;">
                  <div><span class="badge">${typeTag} · ${q.points}分</span> <strong style="font-size:13px;">${idx + 1}. ${escHtml(q.prompt)}</strong></div>
                  <span class="meta">${escHtml(q.knowledgePoint)}</span>
                </div>
                ${q.type === 'short_answer' ? `
                  <textarea class="ctl-textarea exam-ans-input" data-qid="${escHtml(q.id)}" rows="3" placeholder="请输入你的分析、核心步骤或避坑思路..." ${activeExam.status === 'graded' ? 'disabled' : ''}>${escHtml(savedAns)}</textarea>
                ` : `
                  <div style="display:flex;flex-direction:column;gap:5px;">
                    ${(q.options || []).map(opt => {
                      const val = q.type === 'single_choice' ? opt.trim().charAt(0) : opt.trim()
                      const isChecked = savedAns && (savedAns === val || savedAns === opt)
                      return `
                        <label style="display:flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer;">
                          <input type="radio" name="exam_q_${escHtml(q.id)}" class="exam-ans-radio" data-qid="${escHtml(q.id)}" value="${escHtml(val)}" ${isChecked ? 'checked' : ''} ${activeExam.status === 'graded' ? 'disabled' : ''} />
                          <span>${escHtml(opt)}</span>
                        </label>
                      `
                    }).join('')}
                  </div>
                `}
                ${g ? `
                  <div style="padding:8px 10px;border-radius:8px;background:var(--panel);border:1px solid ${g.correct ? 'var(--green)' : 'var(--amber)'};font-size:12px;line-height:1.55;">
                    <strong>${g.correct ? '✅ 正确' : '❌ 待加强'}（${g.score}/${g.maxScore} 分）</strong>：${escHtml(g.feedback)}
                    ${q.sourceVideoId ? `<div style="margin-top:4px;"><button class="btn sm" onclick="openVideoDetail(${escJs(q.sourceVideoId)})">📖 回看原笔记</button></div>` : ''}
                  </div>
                ` : ''}
              </div>
            `
          }).join('')}
          ${activeExam.status !== 'graded' ? `
            <div class="row" style="justify-content:flex-end;">
              <button class="btn primary" id="btnSubmitExam" onclick="submitLearningExamUi(${escJs(activeExam.id)})">🚀 交卷并 AI 阅卷</button>
            </div>
          ` : ''}
        </div>
      ` : '<div class="meta" style="padding:24px;text-align:center;">点击「📝 一键出卷」生成涵盖单选、判断与场景简答的混合检测卷。</div>'}
    `
  } else if (wsState.learningSubTab === 'wrong') {
    bodyHtml = `
      <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
        <strong>📕 错题本（未掌握 ${unmasteredCount} / 总计 ${wrongs.length}）</strong>
        ${unmasteredCount > 0 ? `<button class="btn sm primary" onclick="generateLearningExamUi(${escJs(c.id)}, '', true)">🔄 一键错题专项重考</button>` : ''}
      </div>
      ${wrongs.length ? `
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${wrongs.map(w => `
            <div class="exam-q-card" style="${w.mastered ? 'opacity:0.65;' : ''}">
              <div class="row" style="justify-content:space-between;gap:8px;flex-wrap:wrap;">
                <div><span class="badge ${w.mastered ? 'green' : 'amber'}">${w.mastered ? '已掌握' : '待复盘'}</span> <strong style="font-size:13px;">[${escHtml(w.knowledgePoint)}] ${escHtml(w.prompt)}</strong></div>
                <div class="row" style="gap:6px;">
                  ${w.sourceVideoId ? `<button class="btn sm" onclick="openVideoDetail(${escJs(w.sourceVideoId)})">📖 原笔记</button>` : ''}
                  <button class="btn sm ${w.mastered ? '' : 'primary'}" onclick="markWrongMasteredUi(${escJs(w.examId)}, ${escJs(w.questionId)}, ${!w.mastered})">${w.mastered ? '取消已掌握' : '✅ 标记已掌握'}</button>
                </div>
              </div>
              <div class="meta" style="font-size:12px;">你的作答：${escHtml(w.userAnswer || '未作答')} · 参考答案：${escHtml(w.correctAnswer)}</div>
              <div style="font-size:12px;color:var(--text-2);">${escHtml(w.feedback || w.explanation)}</div>
            </div>
          `).join('')}
        </div>
      ` : '<div class="meta" style="padding:24px;text-align:center;">🎉 暂无错题，继续保持！</div>'}
    `
  }

  box.innerHTML = `
    <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:10px;">
      <div>
        <div class="row" style="gap:8px;">
          <h2 style="margin:0;font-size:18px;">🎓 ${escHtml(c.name)}</h2>
          <span class="badge green">进度 ${st.progressPct}%</span>
          ${st.latestScorePct !== null ? `<span class="badge accent">最近得分 ${st.latestScorePct}%</span>` : ''}
        </div>
        ${c.goal ? `<div class="meta" style="margin-top:4px;">🎯 目标：${escHtml(c.goal)}</div>` : ''}
      </div>
      <div class="row" style="gap:6px;flex-wrap:wrap;">
        <button class="btn sm soft" onclick="cloneTopicBetweenModes(${escJs(c.id)}, 'product')">🧭 关联转入专题库</button>
        <button class="btn sm" onclick="deleteTopicFromWs(${escJs(c.id)}, 'learning')">🗑️ 删除课程</button>
      </div>
    </div>
    <div class="ws-subtabs">
      <div class="ws-subtab ${wsState.learningSubTab === 'materials' ? 'active' : ''}" onclick="setLearningSubTab('materials')">📚 学习资料与导图 (${videos.length})</div>
      <div class="ws-subtab ${wsState.learningSubTab === 'plan' ? 'active' : ''}" onclick="setLearningSubTab('plan')">📅 学习计划与打卡 (${st.progressPct}%)</div>
      <div class="ws-subtab ${wsState.learningSubTab === 'exam' ? 'active' : ''}" onclick="setLearningSubTab('exam')">📝 学习检测（考试 ${exams.length}）</div>
      <div class="ws-subtab ${wsState.learningSubTab === 'wrong' ? 'active' : ''}" onclick="setLearningSubTab('wrong')">📕 错题本 (${unmasteredCount})</div>
    </div>
    ${bodyHtml}
  `
  if (wsState.learningSubTab === 'materials' && !wsState.graphCollapsed) {
    renderWsOverviewGraph('learningOverviewGraphCanvas', ws.graph)
  }
}

async function generateLearningPlanUi(courseId) {
  const btn = document.getElementById('btnGenPlan')
  if (btn) { btn.disabled = true; btn.textContent = '✨ 正在规划学习路径...' }
  try {
    const data = await api(`/learning/${encodeURIComponent(courseId)}/plan/generate`, {
      method: 'POST',
      body: JSON.stringify({
        targetDays: Number(document.getElementById('lpDays')?.value) || 7,
        dailyMinutes: Number(document.getElementById('lpMins')?.value) || 30,
        goal: document.getElementById('lpGoal')?.value.trim() || '',
      }),
    })
    if (!data.ok) throw new Error(data.error || '生成计划失败')
    toast('已生成分阶段学习计划！', 'ok')
    await selectLearningCourse(courseId)
  } catch (err) {
    toast('生成计划失败：' + (err.message || err), 'err')
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '✨ AI 生成分阶段学习计划' }
  }
}

async function toggleLearningStepUi(courseId, stepId, completed) {
  const data = await api(`/learning/${encodeURIComponent(courseId)}/plan/steps/${encodeURIComponent(stepId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ completed }),
  })
  if (data.ok) {
    await selectLearningCourse(courseId)
    await loadLearningWorkspace()
  }
}

async function generateLearningExamUi(courseId, stepId = '', wrongOnly = false) {
  const btn = document.getElementById('btnGenExam')
  if (btn) { btn.disabled = true; btn.textContent = '📝 正在命题...' }
  try {
    const data = await api(`/learning/${encodeURIComponent(courseId)}/exams/generate`, {
      method: 'POST',
      body: JSON.stringify({
        count: Number(document.getElementById('leCount')?.value) || 6,
        difficulty: document.getElementById('leDiff')?.value || 'intermediate',
        stepId: stepId || undefined,
        wrongOnly,
      }),
    })
    if (!data.ok) throw new Error(data.error || '出卷失败')
    wsState.activeExamId = data.exam.id
    wsState.learningSubTab = 'exam'
    await selectLearningCourse(courseId)
    toast('试卷已生成，开始作答吧！', 'ok')
  } catch (err) {
    toast('出卷失败：' + (err.message || err), 'err')
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '📝 一键出卷（单选+判断+简答）' }
  }
}

async function submitLearningExamUi(examId) {
  const answers = {}
  document.querySelectorAll('.exam-ans-radio:checked').forEach(el => {
    answers[el.dataset.qid] = el.value
  })
  document.querySelectorAll('.exam-ans-input').forEach(el => {
    answers[el.dataset.qid] = el.value.trim()
  })
  const btn = document.getElementById('btnSubmitExam')
  if (btn) { btn.disabled = true; btn.textContent = '🤖 正在 AI 阅卷...' }
  try {
    const data = await api(`/learning/exams/${encodeURIComponent(examId)}/submit`, {
      method: 'POST',
      body: JSON.stringify({ answers }),
    })
    if (!data.ok) throw new Error(data.error || '阅卷失败')
    toast(`阅卷完成！总分 ${data.exam.score} / ${data.exam.maxScore}`, 'ok')
    await selectLearningCourse(wsState.selectedCourseId)
    await loadLearningWorkspace()
  } catch (err) {
    toast('阅卷失败：' + (err.message || err), 'err')
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🚀 交卷并 AI 阅卷' }
  }
}

async function markWrongMasteredUi(examId, questionId, mastered) {
  const data = await api(`/learning/exams/${encodeURIComponent(examId)}/wrong/${encodeURIComponent(questionId)}/master`, {
    method: 'POST',
    body: JSON.stringify({ mastered }),
  })
  if (data.ok) {
    await selectLearningCourse(wsState.selectedCourseId)
    await loadLearningWorkspace()
    toast(mastered ? '已标记为掌握' : '已移回待复盘', 'ok')
  }
}

