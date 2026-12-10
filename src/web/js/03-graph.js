/* ---------- Projects & Graph View ---------- */
async function loadEntities() {
  const data = await api('/entities')
  state.entities = data.ok ? (data.entities || []) : []
  document.getElementById('entityCountBadge').textContent = String(state.entities.length)
  renderEntityRail()
}
let entityKindFilter = ''
const forestCollapsed = new Set()

function setEntityKind(kind) {
  entityKindFilter = kind
  document.querySelectorAll('#entityKindSeg .seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.kind === kind)
  })
  renderEntityRail()
}

function toggleForestKey(key, ev) {
  if (ev) ev.stopPropagation()
  if (forestCollapsed.has(key)) forestCollapsed.delete(key)
  else forestCollapsed.add(key)
  renderEntityRail()
}

function toggleAllForest(expand) {
  forestCollapsed.clear()
  if (!expand) {
    document.querySelectorAll('[data-forest-key]').forEach(el => {
      forestCollapsed.add(el.dataset.forestKey)
    })
  }
  renderEntityRail()
}

function normConceptLabel(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim()
}

// 图书情报学知识森林构建：学科大类(分类法) -> 上位规范词(BT) -> 下位细分知识点(NT)
function buildKnowledgeForest(entities) {
  const cleaned = entities.map(e => ({ ...e, cleanName: normConceptLabel(e.name) }))
  const byId = new Map(cleaned.map(e => [e.id, e]))

  // 1) 为每个实体推断上位父实体（优先显式 SUBTOPIC_OF，其次前缀/词根包含归并，如 "昇腾 NPU 生态" -> "昇腾"）
  const parentOf = new Map()
  const topicsOnly = cleaned.filter(e => e.kind === 'topic')
  for (const e of cleaned) {
    if (e.parentEntityId && byId.has(e.parentEntityId) && e.parentEntityId !== e.id) {
      parentOf.set(e.id, e.parentEntityId)
      continue
    }
    if (e.kind !== 'topic') continue
    const low = e.cleanName.toLowerCase()
    let bestParent = null
    let bestLen = 0
    for (const cand of topicsOnly) {
      if (cand.id === e.id) continue
      const cLow = cand.cleanName.toLowerCase()
      if (cLow.length < 2 || cLow.length >= low.length) continue
      // 前缀包含或明确词界包含（如 "昇腾" 归并 "昇腾 NPU 生态" / "华为昇腾生态"）
      const isPrefix = low.startsWith(cLow)
      const isCjkContain = /[\u4e00-\u9fa5]/.test(cLow) && cLow.length >= 2 && low.includes(cLow)
      const isWordContain = !isCjkContain && new RegExp('(^|[\\s\\-_/])' + cLow.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([\\s\\-_/]|$)').test(low)
      if ((isPrefix || isCjkContain || isWordContain) && cLow.length > bestLen) {
        bestParent = cand
        bestLen = cLow.length
      }
    }
    if (bestParent) parentOf.set(e.id, bestParent.id)
  }

  // 防止成环
  const resolveRootParent = (id) => {
    const seen = new Set([id])
    let cur = parentOf.get(id)
    while (cur) {
      if (seen.has(cur)) { parentOf.delete(id); return null }
      seen.add(cur)
      cur = parentOf.get(cur)
    }
    return parentOf.get(id) || null
  }
  for (const e of cleaned) resolveRootParent(e.id)

  // 2) 组装按领域分组的知识森林
  const catGroups = new Map()
  const getGroup = (catId, catName) => {
    const key = catId || '__uncategorized__'
    if (!catGroups.has(key)) {
      catGroups.set(key, {
        key,
        catId: catId || '',
        catName: catName || '未分类主题',
        roots: [],
        totalCount: 0,
      })
    }
    return catGroups.get(key)
  }

  const childrenMap = new Map()
  for (const e of cleaned) {
    const pId = parentOf.get(e.id)
    if (pId) {
      if (!childrenMap.has(pId)) childrenMap.set(pId, [])
      childrenMap.get(pId).push(e)
    }
  }

  const buildNode = (e) => ({
    kind: 'entity',
    id: e.id,
    entity: e,
    label: e.cleanName,
    children: (childrenMap.get(e.id) || []).map(buildNode),
  })

  for (const e of cleaned) {
    if (parentOf.has(e.id)) continue
    const catId = e.kind === 'github_repo' ? '__github__' : (e.categoryId || '__uncategorized__')
    const catName = e.kind === 'github_repo' ? '⭐ GitHub 开源仓库' : (e.categoryName || '综合知识')
    const grp = getGroup(catId, catName)
    grp.roots.push(buildNode(e))
  }

  // 3) 对同一领域下共享英文产品词族的孤立根节点（如 Qwen3.5 / Qwen4-35B -> Qwen）自动聚合成虚拟词族上位节点
  for (const grp of catGroups.values()) {
    if (grp.key === '__github__') continue
    const familyBuckets = new Map()
    for (const node of grp.roots) {
      const m = node.label.match(/^([A-Za-z][A-Za-z0-9]{2,})(?:[\d.\-\s_]+.+)$/)
      if (m) {
        const fam = m[1].replace(/\d+$/, '')
        if (fam.length >= 3 && fam.toLowerCase() !== node.label.toLowerCase()) {
          const fk = fam.toLowerCase()
          if (!familyBuckets.has(fk)) familyBuckets.set(fk, { label: fam, nodes: [] })
          familyBuckets.get(fk).nodes.push(node)
        }
      }
    }
    const groupedIds = new Set()
    const virtualNodes = []
    for (const [fk, bucket] of familyBuckets.entries()) {
      if (bucket.nodes.length >= 2) {
        bucket.nodes.forEach(n => groupedIds.add(n.id))
        virtualNodes.push({
          kind: 'family',
          id: `fam:${grp.key}:${fk}`,
          label: bucket.label,
          children: bucket.nodes,
        })
      }
    }
    if (virtualNodes.length) {
      grp.roots = [
        ...virtualNodes,
        ...grp.roots.filter(n => !groupedIds.has(n.id)),
      ]
    }
    const countNodes = (arr) => arr.reduce((sum, n) => sum + (n.kind === 'entity' ? 1 : 0) + countNodes(n.children || []), 0)
    grp.totalCount = countNodes(grp.roots)
  }

  return [...catGroups.values()].sort((a, b) => {
    if (a.key === '__github__') return 1
    if (b.key === '__github__') return -1
    return b.totalCount - a.totalCount
  })
}

function renderEntityRail() {
  const q = (document.getElementById('entityFilterInput')?.value || '').trim().toLowerCase()
  const filtered = state.entities.filter(e =>
    (!entityKindFilter || e.kind === entityKindFilter)
    && (!q || e.name.toLowerCase().includes(q) || (e.description || '').toLowerCase().includes(q) || (e.categoryName || '').toLowerCase().includes(q))
  )
  const el = document.getElementById('entityRailList')
  if (!filtered.length) {
    el.innerHTML = '<div class="meta" style="padding:8px 4px;">收藏视频后，系统会自动按「学科领域 → 上位词 → 子知识点」构建知识森林</div>'
    return
  }

  const forest = buildKnowledgeForest(filtered)
  const renderTreeNode = (node, depth = 0) => {
    const hasChildren = node.children && node.children.length > 0
    const nodeKey = 'node:' + node.id
    const isCollapsed = !q && forestCollapsed.has(nodeKey)
    const isActive = node.kind === 'entity' && state.graphCenterType === 'entity' && state.graphCenterId === node.id
    const e = node.entity
    const clickAttr = node.kind === 'entity'
      ? `onclick="loadGraph('entity',${escJs(node.id)})"`
      : `onclick="toggleForestKey(${escJs(nodeKey)}, event)"`

    return `
      <div>
        <div class="forest-node ${isActive ? 'active' : ''}" data-forest-key="${escHtml(nodeKey)}" ${clickAttr}>
          ${hasChildren
            ? `<span class="forest-toggle" onclick="toggleForestKey(${escJs(nodeKey)}, event)">${isCollapsed ? '▸' : '▾'}</span>`
            : `<span class="forest-toggle" style="opacity:0.45;">•</span>`}
          <span class="forest-name" style="${node.kind === 'family' ? 'font-weight:650;color:var(--accent-ink);' : ''}" title="${escHtml(node.label)}">${escHtml(node.label)}</span>
          ${node.kind === 'family'
            ? `<span class="forest-tag">词族 ${node.children.length}</span>`
            : `
              ${hasChildren ? `<span class="forest-tag">+${node.children.length} 子项</span>` : ''}
              ${(() => {
                const wm = (state.overview?.evergreenWikis || []).find(w => w.entityId === node.id)
                if (!wm) return ''
                return `<span class="forest-tag" onclick="event.stopPropagation();openEvergreenWiki(${escJs(node.id)})" title="${wm.isDirty ? '有新笔记待融合，点击查看常青 Wiki' : '点击查看常青主题 Wiki'}">${wm.isDirty ? '🆕📖' : '📖'}</span>`
              })()}
              <span class="count-pill" style="font-size:10.5px;">${Number(e.videoCount || 0)} 篇</span>
              ${e.canonicalUrl ? `<a href="${safeHref(e.canonicalUrl)}" target="_blank" rel="noreferrer" onclick="event.stopPropagation()" title="访问链接" style="font-size:11px;">↗</a>` : ''}
            `}
        </div>
        ${(hasChildren && !isCollapsed) ? `<div class="forest-children">${node.children.map(ch => renderTreeNode(ch, depth + 1)).join('')}</div>` : ''}
      </div>
    `
  }

  el.innerHTML = forest.map(grp => {
    const catKey = 'cat:' + grp.key
    const isCollapsed = !q && forestCollapsed.has(catKey)
    const isCatActive = grp.catId && state.graphCenterType === 'category' && state.graphCenterId === grp.catId
    return `
      <div class="forest-cat">
        <div class="forest-cat-head ${isCatActive ? 'active' : ''}" data-forest-key="${escHtml(catKey)}" onclick="${grp.catId && grp.catId !== '__github__' ? `loadGraph('category',${escJs(grp.catId)})` : `toggleForestKey(${escJs(catKey)}, event)`}">
          <span style="display:flex;align-items:center;gap:5px;min-width:0;">
            <span class="forest-toggle" onclick="toggleForestKey(${escJs(catKey)}, event)">${isCollapsed ? '▸' : '▾'}</span>
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(grp.catName)}</span>
          </span>
          <span class="count-pill">${grp.totalCount}</span>
        </div>
        ${!isCollapsed ? `<div class="forest-cat-body">${grp.roots.map(r => renderTreeNode(r, 0)).join('')}</div>` : ''}
      </div>
    `
  }).join('')
}
/* ---------- Obsidian Deep-Link & Finder Integration ---------- */
async function openInObsidian(absFilePath) {
  const target = (typeof absFilePath === 'string' && absFilePath.trim())
    ? absFilePath.trim()
    : (state.overview?.vaultRoot || '')
  const res = await api('/obsidian/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: target || undefined }),
  })
  if (res.ok) {
    toast('已唤起本地 Obsidian 打开对应文件', 'ok')
    return
  }
  const code = res.error?.code || ''
  if (code === 'OBSIDIAN_NOT_INSTALLED') {
    const goFinder = confirm('检测到本机尚未安装 Obsidian 桌面端。\n\n点击「确定」直接在访达中打开知识库 Markdown 文件夹；\n点击「取消」前往官网下载 Obsidian（https://obsidian.md/download）。')
    if (goFinder) {
      await revealInFinder(target)
    } else {
      window.open('https://obsidian.md/download', '_blank', 'noopener,noreferrer')
    }
    return
  }
  toast(res.error?.message || '打开 Obsidian 失败', 'err')
}

async function revealInFinder(absFilePath) {
  const target = (typeof absFilePath === 'string' && absFilePath.trim())
    ? absFilePath.trim()
    : (state.overview?.vaultRoot || '')
  const res = await api('/obsidian/reveal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: target || undefined }),
  })
  if (res.ok) toast('已在访达/文件管理器中打开知识库目录', 'ok')
  else toast(res.error?.message || '打开目录失败', 'err')
}

/* ---------- Dual-Engine Knowledge Graph: WebGL 3D Star Map (default) + AntV G6 2D ---------- */
let kgRenderMode = '3d' // '3d' | '2d'
let g6Graph = null
let graph3d = null
let kgLayoutType = 'galaxy' // 3D: galaxy|dag|sphere ; 2D: force|radial|concentric|dagre
let kg3dSpin = false
let kg3dSpinRaf = 0
let kg3dSpinAngle = 0
let kg3dSelectedKey = ''
let kg3dHoverKey = ''
let kg3dGlowTexture = null
let kgRawData = { nodes: [], edges: [], centerType: '', centerId: '' }
const kgVisibleTypes = new Set(['category', 'video', 'entity'])
const kgNodeBriefCache = new Map()
let kgActiveInspectorNode = null

function openEntityGraph(entityId) {
  state.graphCenterType = 'entity'
  state.graphCenterId = entityId
  switchView('projects')
}
function reloadGraph() { loadGraph(state.graphCenterType || undefined, state.graphCenterId || undefined) }

function pause3dStarMap() {
  if (kg3dSpinRaf) { cancelAnimationFrame(kg3dSpinRaf); kg3dSpinRaf = 0 }
  if (graph3d && typeof graph3d.pauseAnimation === 'function') {
    try { graph3d.pauseAnimation() } catch { /* ignore */ }
  }
}

function resume3dStarMap() {
  if (graph3d && typeof graph3d.resumeAnimation === 'function') {
    try { graph3d.resumeAnimation() } catch { /* ignore */ }
  }
  if (kg3dSpin && kgRenderMode === '3d') startKg3dSpinLoop()
}

function syncKgLayoutSelectOptions() {
  const sel = document.getElementById('kgLayoutSelect')
  if (!sel) return
  if (kgRenderMode === '3d') {
    if (!['galaxy', 'dag', 'sphere'].includes(kgLayoutType)) kgLayoutType = 'galaxy'
    sel.innerHTML = `
      <option value="galaxy">🌌 星系力导布局</option>
      <option value="dag">🧬 3D 层级星云</option>
      <option value="sphere">🪐 球面星环布局</option>
    `
  } else {
    if (!['force', 'radial', 'concentric', 'dagre'].includes(kgLayoutType)) kgLayoutType = 'force'
    sel.innerHTML = `
      <option value="force">⚡ 力导向布局</option>
      <option value="radial">🌐 辐射状布局</option>
      <option value="concentric">🎯 同心圆布局</option>
      <option value="dagre">📊 层次架构布局</option>
    `
  }
  sel.value = kgLayoutType
}

function setKgRenderMode(mode) {
  kgRenderMode = mode === '2d' ? '2d' : '3d'
  document.querySelectorAll('#kgRenderModeSeg .seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.mode === kgRenderMode)
  })
  const titleEl = document.getElementById('kgEngineTitle')
  const hintEl = document.getElementById('kgHintText')
  const spinBtn = document.getElementById('btnKg3dSpin')
  const g3dEl = document.getElementById('graph3dContainer')
  const g2dEl = document.getElementById('g6GraphContainer')
  if (kgRenderMode === '3d') {
    if (titleEl) titleEl.textContent = '🌌 三维知识星图（WebGL 3D）'
    if (hintEl) hintEl.textContent = '提示：左键旋转 · 右键平移 · 滚轮缩放 · 单击飞向聚焦 · 双击领域/知识点下钻'
    if (spinBtn) spinBtn.classList.remove('hidden')
    if (g3dEl) g3dEl.classList.remove('hidden')
    if (g2dEl) g2dEl.classList.add('hidden')
  } else {
    pause3dStarMap()
    if (titleEl) titleEl.textContent = '🕸️ 专业知识图谱（AntV G6）'
    if (hintEl) hintEl.textContent = '提示：滚轮缩放 · 拖拽节点 · 悬停高亮邻域 · 点击节点右侧看详情与直达链接'
    if (spinBtn) spinBtn.classList.add('hidden')
    if (g3dEl) g3dEl.classList.add('hidden')
    if (g2dEl) g2dEl.classList.remove('hidden')
  }
  syncKgLayoutSelectOptions()
  renderKnowledgeGraph()
}

function startKg3dSpinLoop() {
  if (kg3dSpinRaf) cancelAnimationFrame(kg3dSpinRaf)
  const step = () => {
    if (!kg3dSpin || kgRenderMode !== '3d' || state.view !== 'projects' || !graph3d) {
      kg3dSpinRaf = 0
      return
    }
    try {
      const cam = graph3d.camera()
      const dist = Math.hypot(cam.position.x, cam.position.z) || 340
      kg3dSpinAngle += 0.0022
      graph3d.cameraPosition({
        x: dist * Math.sin(kg3dSpinAngle),
        y: cam.position.y,
        z: dist * Math.cos(kg3dSpinAngle),
      })
    } catch { /* ignore */ }
    kg3dSpinRaf = requestAnimationFrame(step)
  }
  kg3dSpinRaf = requestAnimationFrame(step)
}

function toggleKg3dSpin() {
  kg3dSpin = !kg3dSpin
  const btn = document.getElementById('btnKg3dSpin')
  if (btn) btn.classList.toggle('soft', kg3dSpin)
  if (kg3dSpin) {
    if (graph3d) {
      const pos = graph3d.camera().position
      kg3dSpinAngle = Math.atan2(pos.x, pos.z)
    }
    startKg3dSpinLoop()
  } else if (kg3dSpinRaf) {
    cancelAnimationFrame(kg3dSpinRaf)
    kg3dSpinRaf = 0
  }
}

function flyTo3dNode(node) {
  if (!graph3d || !node) return
  const x = Number(node.x) || 0
  const y = Number(node.y) || 0
  const z = Number(node.z) || 0
  const distance = 115
  const hypot = Math.hypot(x, y, z) || 1
  const distRatio = 1 + distance / hypot
  const nextPos = hypot > 2
    ? { x: x * distRatio, y: y * distRatio, z: z * distRatio }
    : { x: 0, y: 0, z: distance }
  graph3d.cameraPosition(nextPos, { x, y, z }, 800)
}

function resetGraphZoom() {
  if (kgRenderMode === '3d') {
    if (graph3d && typeof graph3d.zoomToFit === 'function') graph3d.zoomToFit(600, 48)
    return
  }
  if (g6Graph) g6Graph.fitView(28)
}

function exportKgPng() {
  if (kgRenderMode === '3d') {
    if (!graph3d) return
    try {
      const renderer = graph3d.renderer()
      const scene = graph3d.scene()
      const camera = graph3d.camera()
      renderer.render(scene, camera)
      const dataUrl = renderer.domElement.toDataURL('image/png')
      const a = document.createElement('a')
      a.href = dataUrl
      a.download = 'knowledge-starmap-3d.png'
      a.click()
      toast('已导出高清 3D 知识星图 PNG', 'ok')
    } catch {
      toast('3D 截图导出失败，可切换 2D 平面图导出 PNG', 'err')
    }
    return
  }
  if (g6Graph) {
    g6Graph.downloadFullImage('knowledge-graph', 'image/png', { padding: [24, 24, 24, 24] })
    toast('已导出高清知识图谱 PNG', 'ok')
  }
}

function changeKgLayout(layoutType) {
  kgLayoutType = layoutType || (kgRenderMode === '3d' ? 'galaxy' : 'force')
  renderKnowledgeGraph()
}

function toggleKgFilter(nodeType, checked) {
  if (checked) kgVisibleTypes.add(nodeType)
  else kgVisibleTypes.delete(nodeType)
  renderKnowledgeGraph()
}

function renderKnowledgeGraph() {
  if (kgRenderMode === '3d') {
    render3dStarMap()
  } else {
    renderG6KnowledgeGraph()
  }
}

function get3dGlowTexture() {
  if (kg3dGlowTexture || typeof window.THREE === 'undefined') return kg3dGlowTexture
  const canvas = document.createElement('canvas')
  canvas.width = 128
  canvas.height = 128
  const ctx = canvas.getContext('2d')
  const grad = ctx.createRadialGradient(64, 64, 4, 64, 64, 64)
  grad.addColorStop(0, 'rgba(255,255,255,1)')
  grad.addColorStop(0.28, 'rgba(255,255,255,0.65)')
  grad.addColorStop(0.62, 'rgba(255,255,255,0.16)')
  grad.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, 128, 128)
  kg3dGlowTexture = new window.THREE.CanvasTexture(canvas)
  return kg3dGlowTexture
}

function create3dLabelSprite(text, color) {
  const THREE = window.THREE
  const label = String(text || '').slice(0, 22)
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  const fontSize = 26
  ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`
  const textW = Math.ceil(ctx.measureText(label).width)
  canvas.width = Math.max(64, textW + 24)
  canvas.height = fontSize + 18
  ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = 'rgba(4, 9, 22, 0.72)'
  const r = 10
  const w = canvas.width
  const h = canvas.height
  ctx.beginPath()
  ctx.moveTo(r, 0); ctx.lineTo(w - r, 0); ctx.quadraticCurveTo(w, 0, w, r)
  ctx.lineTo(w, h - r); ctx.quadraticCurveTo(w, h, w - r, h)
  ctx.lineTo(r, h); ctx.quadraticCurveTo(0, h, 0, h - r)
  ctx.lineTo(0, r); ctx.quadraticCurveTo(0, 0, r, 0)
  ctx.closePath(); ctx.fill()
  ctx.fillStyle = color || '#e2e8f0'
  ctx.fillText(label, w / 2, h / 2 + 1)
  const tex = new THREE.CanvasTexture(canvas)
  tex.minFilter = THREE.LinearFilter
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false })
  const sprite = new THREE.Sprite(mat)
  const scale = 0.24
  sprite.scale.set(canvas.width * scale, canvas.height * scale, 1)
  return sprite
}

function build3dStarMapNodeMesh(node, THREE, glowTex, denseGraph) {
  const group = new THREE.Group()
  const mat = new THREE.MeshStandardMaterial({
    color: node.color,
    emissive: node.color,
    emissiveIntensity: node.nodeType === 'category' ? 0.65 : 0.48,
    roughness: 0.22,
    metalness: 0.35,
  })

  if (node.nodeType === 'category') {
    group.add(new THREE.Mesh(new THREE.IcosahedronGeometry(node.radius * 0.92, 1), mat))
    const ringMat = new THREE.MeshBasicMaterial({
      color: '#d8b4fe',
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
    })
    const ring1 = new THREE.Mesh(new THREE.TorusGeometry(node.radius * 1.48, node.radius * 0.11, 8, 36), ringMat)
    ring1.rotation.x = Math.PI * 0.38
    ring1.rotation.y = Math.PI * 0.15
    group.add(ring1)
    const ring2 = new THREE.Mesh(new THREE.TorusGeometry(node.radius * 1.82, node.radius * 0.06, 8, 36), ringMat)
    ring2.rotation.x = -Math.PI * 0.32
    ring2.rotation.z = Math.PI * 0.22
    group.add(ring2)
  } else if (node.isGh) {
    const coreGeo = new THREE.IcosahedronGeometry(node.radius * 0.96, 0)
    group.add(new THREE.Mesh(coreGeo, mat))
    const wireGeo = new THREE.EdgesGeometry(new THREE.IcosahedronGeometry(node.radius * 1.32, 0))
    const wire = new THREE.LineSegments(wireGeo, new THREE.LineBasicMaterial({ color: '#7dd3fc', transparent: true, opacity: 0.82 }))
    group.add(wire)
  } else if (node.nodeType === 'entity') {
    group.add(new THREE.Mesh(new THREE.DodecahedronGeometry(node.radius * 0.94, 0), mat))
    const eqRing = new THREE.Mesh(
      new THREE.TorusGeometry(node.radius * 1.36, node.radius * 0.08, 8, 28),
      new THREE.MeshBasicMaterial({ color: '#6ee7b7', transparent: true, opacity: 0.65 }),
    )
    eqRing.rotation.x = Math.PI * 0.46
    group.add(eqRing)
  } else if (node.nodeType === 'video') {
    const prism = new THREE.Mesh(new THREE.CylinderGeometry(node.radius * 0.72, node.radius * 0.72, node.radius * 1.85, 6), mat)
    prism.rotation.z = Math.PI * 0.12
    group.add(prism)
  } else {
    group.add(new THREE.Mesh(new THREE.TorusKnotGeometry(node.radius * 0.62, node.radius * 0.2, 32, 6), mat))
  }

  if (glowTex) {
    const haloMat = new THREE.SpriteMaterial({
      map: glowTex,
      color: node.color,
      transparent: true,
      opacity: node.nodeType === 'category' ? 0.85 : 0.58,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    })
    const halo = new THREE.Sprite(haloMat)
    const haloScale = node.radius * (node.nodeType === 'category' ? 4.8 : 3.6)
    halo.scale.set(haloScale, haloScale, 1)
    group.add(halo)
  }

  if (!denseGraph || node.nodeType === 'category' || node.deg >= 3) {
    const labelSprite = create3dLabelSprite(node.label, '#e2e8f0')
    labelSprite.position.set(0, -(node.radius + 7), 0)
    group.add(labelSprite)
  }
  return group
}

function attach3dDeepSpaceBackdrop(scene, THREE) {
  scene.add(new THREE.AmbientLight(0xdbeafe, 0.9))
  const dirLight = new THREE.DirectionalLight(0xffffff, 0.8)
  dirLight.position.set(160, 220, 180)
  scene.add(dirLight)

  const starCount = 1800
  const starPositions = new Float32Array(starCount * 3)
  const starColors = new Float32Array(starCount * 3)
  const palette = [
    new THREE.Color('#e2e8f0'),
    new THREE.Color('#93c5fd'),
    new THREE.Color('#c4b5fd'),
    new THREE.Color('#6ee7b7'),
  ]
  for (let i = 0; i < starCount; i++) {
    const r = 900 + Math.random() * 850
    const theta = Math.random() * Math.PI * 2
    const phi = Math.acos(2 * Math.random() - 1)
    starPositions[i * 3] = r * Math.sin(phi) * Math.cos(theta)
    starPositions[i * 3 + 1] = r * Math.cos(phi)
    starPositions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta)
    const c = palette[i % palette.length]
    starColors[i * 3] = c.r
    starColors[i * 3 + 1] = c.g
    starColors[i * 3 + 2] = c.b
  }
  const starGeo = new THREE.BufferGeometry()
  starGeo.setAttribute('position', new THREE.BufferAttribute(starPositions, 3))
  starGeo.setAttribute('color', new THREE.BufferAttribute(starColors, 3))
  const starMat = new THREE.PointsMaterial({
    size: 2.6,
    vertexColors: true,
    transparent: true,
    opacity: 0.78,
    depthWrite: false,
  })
  scene.add(new THREE.Points(starGeo, starMat))
}

function render3dStarMap() {
  const container = document.getElementById('graph3dContainer')
  if (!container) return

  const visibleNodes = kgRawData.nodes.filter(n => kgVisibleTypes.has(n.nodeType))
  const visibleKeySet = new Set(visibleNodes.map(n => n.nodeType + ':' + n.id))
  const visibleEdges = kgRawData.edges.filter(e =>
    visibleKeySet.has(e.sourceType + ':' + e.sourceId) && visibleKeySet.has(e.targetType + ':' + e.targetId),
  )

  const statsBadge = document.getElementById('graphStatsBadge')
  if (statsBadge) statsBadge.textContent = `${visibleNodes.length} 星辰 · ${visibleEdges.length} 星链`

  // Preserve HUD overlay
  Array.from(container.children).forEach(ch => { if (!ch.classList.contains('kg-3d-hud')) ch.remove() })
  if (graph3d) {
    try { graph3d._destructor && graph3d._destructor() } catch { /* ignore */ }
    graph3d = null
  }

  if (!visibleNodes.length) {
    const empty = document.createElement('div')
    empty.className = 'meta'
    empty.style.cssText = 'position:absolute;inset:0;display:grid;place-items:center;text-align:center;padding:24px;color:#cbd5e1;'
    empty.textContent = '收藏视频或图片后，这里会自动点亮你的三维知识星图'
    container.appendChild(empty)
    return
  }

  if (typeof window.ForceGraph3D === 'undefined' || typeof window.THREE === 'undefined') {
    toast('WebGL 3D 星图引擎未就绪，已自动降级为 2D 平面图', 'err')
    setKgRenderMode('2d')
    return
  }

  try {
    const THREE = window.THREE
    const degreeMap = new Map()
    const adjMap = new Map()
    visibleEdges.forEach(e => {
      const sk = e.sourceType + ':' + e.sourceId
      const tk = e.targetType + ':' + e.targetId
      degreeMap.set(sk, (degreeMap.get(sk) || 0) + 1)
      degreeMap.set(tk, (degreeMap.get(tk) || 0) + 1)
      if (!adjMap.has(sk)) adjMap.set(sk, new Set())
      if (!adjMap.has(tk)) adjMap.set(tk, new Set())
      adjMap.get(sk).add(tk)
      adjMap.get(tk).add(sk)
    })

    const isSphere = kgLayoutType === 'sphere'
    const typeBuckets = { category: [], entity: [], video: [], account: [] }
    visibleNodes.forEach(n => (typeBuckets[n.nodeType] || typeBuckets.entity).push(n))

    const g3dNodes = visibleNodes.map(n => {
      const key = n.nodeType + ':' + n.id
      const deg = degreeMap.get(key) || 1
      const isGh = n.nodeType === 'entity' && n.meta?.kind === 'github_repo'
      const color = n.nodeType === 'category' ? '#a855f7'
        : isGh ? '#38bdf8'
        : n.nodeType === 'entity' ? '#34d399'
        : n.nodeType === 'video' ? '#60a5fa'
        : '#fbbf24'
      const radius = n.nodeType === 'category' ? Math.min(13, 8.5 + deg * 0.45)
        : isGh ? Math.min(10, 6.2 + deg * 0.45)
        : n.nodeType === 'entity' ? Math.min(11, 5.2 + deg * 0.5)
        : n.nodeType === 'video' ? 4.4
        : 5.5
      const obj = {
        id: key,
        label: n.label,
        nodeType: n.nodeType,
        isGh,
        color,
        radius,
        deg,
        rawNode: n,
      }
      if (isSphere) {
        const bucket = typeBuckets[n.nodeType] || typeBuckets.entity
        const idx = bucket.indexOf(n)
        const total = Math.max(1, bucket.length)
        const shellR = n.nodeType === 'category' ? 58 : n.nodeType === 'entity' ? 140 : 215
        const phi = Math.acos(1 - (2 * (idx + 0.5)) / total)
        const theta = Math.PI * (1 + Math.sqrt(5)) * idx
        obj.fx = shellR * Math.sin(phi) * Math.cos(theta)
        obj.fy = shellR * Math.cos(phi)
        obj.fz = shellR * Math.sin(phi) * Math.sin(theta)
      }
      return obj
    })

    const g3dLinks = visibleEdges.map(e => {
      const sk = e.sourceType + ':' + e.sourceId
      const tk = e.targetType + ':' + e.targetId
      const relColor = e.relation === 'SUBTOPIC_OF' ? '#34d399'
        : e.relation === 'MENTIONS_GITHUB' ? '#38bdf8'
        : e.relation === 'COVERS' ? '#818cf8'
        : '#64748b'
      return {
        source: sk,
        target: tk,
        relation: e.relation,
        label: kgRelationLabel(e.relation, e.aspect, e.partOrder),
        color: relColor,
      }
    })

    const activeFocusKey = () => kg3dHoverKey || kg3dSelectedKey
    const isNodeHighlighted = nodeId => {
      const fk = activeFocusKey()
      if (!fk) return true
      return nodeId === fk || (adjMap.get(fk)?.has(nodeId) ?? false)
    }
    const isLinkHighlighted = link => {
      const fk = activeFocusKey()
      if (!fk) return false
      const sid = typeof link.source === 'object' ? link.source.id : link.source
      const tid = typeof link.target === 'object' ? link.target.id : link.target
      return sid === fk || tid === fk
    }

    const glowTex = get3dGlowTexture()
    const denseGraph = g3dNodes.length > 120
    const w = Math.max(320, container.clientWidth || 720)
    const h = Math.max(360, container.clientHeight || 560)

    const fg = window.ForceGraph3D({ rendererConfig: { antialias: true, alpha: true, preserveDrawingBuffer: true } })(container)
      .width(w)
      .height(h)
      .backgroundColor('rgba(0,0,0,0)')
      .showNavInfo(false)
      .graphData({ nodes: g3dNodes, links: g3dLinks })
      .nodeLabel(n => `<div style="background:rgba(5,10,24,0.92);color:#f1f5f9;padding:6px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.3);font-size:12px;"><strong>${escHtml(n.label)}</strong><div style="opacity:0.75;font-size:11px;margin-top:2px;">连接度 ${n.deg} · 单击飞向聚焦 / 双击下钻</div></div>`)
      .nodeThreeObject(node => build3dStarMapNodeMesh(node, THREE, glowTex, denseGraph))
      .linkColor(link => {
        const fk = activeFocusKey()
        if (!fk) return link.color
        return isLinkHighlighted(link) ? '#f8fafc' : 'rgba(100,116,139,0.12)'
      })
      .linkOpacity(0.45)
      .linkWidth(link => (isLinkHighlighted(link) ? 2.1 : 0.7))
      .linkDirectionalParticles(link => (isLinkHighlighted(link) ? 4 : 0))
      .linkDirectionalParticleSpeed(0.006)
      .linkDirectionalParticleWidth(2.4)
      .linkDirectionalParticleColor(link => link.color || '#38bdf8')

    if (kgLayoutType === 'dag') {
      fg.dagMode('radialout').dagLevelDistance(75).onDagError(() => false)
    }

    // Deep-space lighting + multi-tinted distant Starfield
    attach3dDeepSpaceBackdrop(fg.scene(), THREE)

    // Interactions: Hover highlight, Single-click Fly-to + Inspector, Double-click Drill-down
    let lastClickId = ''
    let lastClickAt = 0
    fg.onNodeHover(node => {
      container.style.cursor = node ? 'pointer' : 'grab'
      const nextKey = node ? node.id : ''
      if (nextKey !== kg3dHoverKey) {
        kg3dHoverKey = nextKey
        fg.linkColor(fg.linkColor())
          .linkWidth(fg.linkWidth())
          .linkDirectionalParticles(fg.linkDirectionalParticles())
      }
    })
    fg.onNodeClick(node => {
      if (!node?.rawNode) return
      const now = Date.now()
      if (lastClickId === node.id && now - lastClickAt < 360) {
        lastClickId = ''
        if (node.rawNode.nodeType === 'video') openVideoDetail(node.rawNode.id)
        else loadGraph(node.rawNode.nodeType, node.rawNode.id, node.rawNode.label)
        return
      }
      lastClickId = node.id
      lastClickAt = now
      kg3dSelectedKey = node.id
      flyTo3dNode(node)
      renderKgInspector(node.rawNode, visibleEdges, visibleNodes)
      fg.linkColor(fg.linkColor())
        .linkWidth(fg.linkWidth())
        .linkDirectionalParticles(fg.linkDirectionalParticles())
    })
    fg.onBackgroundClick(() => {
      if (kg3dSelectedKey) {
        kg3dSelectedKey = ''
        fg.linkColor(fg.linkColor())
          .linkWidth(fg.linkWidth())
          .linkDirectionalParticles(fg.linkDirectionalParticles())
      }
    })

    // Pause auto-spin when user manually drags/zooms
    const stopSpinOnInteract = () => {
      if (kg3dSpin) toggleKg3dSpin()
    }
    container.addEventListener('pointerdown', stopSpinOnInteract, { passive: true })

    graph3d = fg
    setTimeout(() => {
      if (graph3d === fg) {
        try { fg.zoomToFit(650, 52) } catch { /* ignore */ }
      }
    }, 550)

    if (kg3dSpin) startKg3dSpinLoop()

    if (window.__kg3dResizeObserver) {
      try { window.__kg3dResizeObserver.disconnect() } catch { /* ignore */ }
    }
    if (typeof ResizeObserver !== 'undefined') {
      let lastW = container.clientWidth
      let lastH = container.clientHeight
      let timer = null
      const ro = new ResizeObserver(() => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          if (!graph3d || kgRenderMode !== '3d') return
          const nw = container.clientWidth
          const nh = container.clientHeight
          if (nw > 40 && nh > 40 && (Math.abs(nw - lastW) >= 6 || Math.abs(nh - lastH) >= 6)) {
            lastW = nw
            lastH = nh
            graph3d.width(nw).height(nh)
          }
        }, 120)
      })
      ro.observe(container)
      window.__kg3dResizeObserver = ro
    }
  } catch (err) {
    console.warn('3D Star Map init failed, falling back to 2D G6:', err)
    toast('WebGL 3D 渲染受限，已自动降级为 2D 平面图', 'err')
    setKgRenderMode('2d')
  }
}

function kgRelationLabel(rel, aspect, partOrder) {
  if (aspect) return aspect + (partOrder ? ` P${partOrder}` : '')
  const map = {
    PUBLISHED: '发布',
    COVERS: '讲解',
    SUBTOPIC_OF: '属于 (BT)',
    RELATED: '关联',
    COMPARES: '对比',
    DEPENDS_ON: '依赖',
    ALTERNATIVE_TO: '替代',
  }
  return map[rel] || rel || ''
}

function renderKgNodeBriefHtml(brief) {
  if (!brief) return ''
  return `
    <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;font-size:12px;line-height:1.6;">
      <div style="padding:8px 10px;border-radius:8px;background:var(--panel);border:1px solid var(--line);">
        <div style="font-weight:650;color:var(--accent-ink);margin-bottom:3px;">🧭 核心定位 ${brief.usedAi ? '<span class="badge green" style="font-size:10px;margin-left:4px;">AI Agent</span>' : ''}${brief.usedWeb ? '<span class="badge accent" style="font-size:10px;margin-left:4px;">+ 联网</span>' : ''}</div>
        <div style="color:var(--text);">${escHtml(brief.overview || '')}</div>
      </div>
      <div style="padding:8px 10px;border-radius:8px;background:var(--panel);border:1px solid var(--line);">
        <div style="font-weight:650;color:var(--text);margin-bottom:3px;">📚 本地知识脉络</div>
        <div style="color:var(--text-2);white-space:pre-wrap;">${escHtml(brief.localSynthesis || '')}</div>
      </div>
      ${brief.webInsights ? `
        <div style="padding:8px 10px;border-radius:8px;background:var(--panel);border:1px solid var(--accent-line);">
          <div style="font-weight:650;color:var(--accent-ink);margin-bottom:3px;">🌐 互联网延伸洞察</div>
          <div style="color:var(--text-2);white-space:pre-wrap;">${escHtml(brief.webInsights)}</div>
        </div>
      ` : ''}
      ${(brief.actionableTips || []).length ? `
        <div style="padding:8px 10px;border-radius:8px;background:var(--panel);border:1px solid var(--line);">
          <div style="font-weight:650;color:var(--text);margin-bottom:3px;">💡 实践与探索建议</div>
          <ul style="margin:0;padding-left:16px;color:var(--text-2);">
            ${brief.actionableTips.map(t => `<li>${escHtml(t)}</li>`).join('')}
          </ul>
        </div>
      ` : ''}
      ${(brief.webSources || []).length ? `
        <div style="display:flex;flex-direction:column;gap:4px;">
          <strong style="font-size:11.5px;color:var(--text-3);">🔗 联网发现的优质资源</strong>
          ${brief.webSources.map(w => `
            <a class="kv-row" href="${safeHref(w.url)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;color:var(--accent-ink);font-size:11.5px;">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${w.stars ? '⭐ ' : '🌐 '}${escHtml(w.name)}${w.stars ? ' (' + Number(w.stars).toLocaleString() + ')' : ''}</span>
              <span>↗</span>
            </a>
          `).join('')}
        </div>
      ` : ''}
    </div>
  `
}

async function runKgNodeAgentBrief(forceRefresh = false) {
  const rawNode = kgActiveInspectorNode
  if (!rawNode) return
  const includeWeb = document.getElementById('kgBriefIncludeWeb')?.checked === true
  const cacheKey = `${rawNode.nodeType}:${rawNode.id}:${includeWeb ? 'web' : 'local'}`
  const outEl = document.getElementById('kgNodeBriefOut')
  const btn = document.getElementById('btnKgNodeBrief')
  if (!forceRefresh && kgNodeBriefCache.has(cacheKey)) {
    if (outEl) outEl.innerHTML = renderKgNodeBriefHtml(kgNodeBriefCache.get(cacheKey))
    return
  }
  if (btn) { btn.disabled = true; btn.textContent = includeWeb ? '🌐 Agent 本地+联网剖析中...' : '🤖 Agent 分析本地知识中...' }
  if (outEl) outEl.innerHTML = `<div class="meta" style="padding:10px 0;">正在通过 AI Agent 检索本地知识库${includeWeb ? '并叠加搜索 GitHub / 互联网知识' : ''}...</div>`
  try {
    const res = await api('/graph/node-brief', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nodeType: rawNode.nodeType,
        nodeId: rawNode.id,
        label: rawNode.label,
        includeWeb,
      }),
    })
    if (res.ok && res.brief) {
      kgNodeBriefCache.set(cacheKey, res.brief)
      if (outEl) outEl.innerHTML = renderKgNodeBriefHtml(res.brief)
    } else {
      if (outEl) outEl.innerHTML = `<div class="meta" style="color:var(--red);">${escHtml(res.error?.message || 'AI 分析失败')}</div>`
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '✨ AI Agent 深度剖析' }
  }
}

function renderKgInspector(rawNode, allEdges, allNodes) {
  const box = document.getElementById('kgInspector')
  if (!box) return
  kgActiveInspectorNode = rawNode || null
  if (!rawNode) {
    box.innerHTML = `<div class="meta" style="padding:18px 4px;text-align:center;line-height:1.7;">👆 点击星图中的任意节点<br />查看完整知识脉络、关联笔记<br />并可一键召唤 AI Agent 本地+联网剖析</div>`
    return
  }
  const meta = rawNode.meta || {}
  const isGh = rawNode.nodeType === 'entity' && meta.kind === 'github_repo'
  const typeLabel = isGh ? '⭐ GitHub 开源项目'
    : rawNode.nodeType === 'entity' ? '🧩 核心知识点'
    : rawNode.nodeType === 'video' ? '🎬 知识笔记'
    : rawNode.nodeType === 'category' ? '📂 知识领域'
    : '👤 博主账号'
  const url = meta.canonicalUrl || (isGh && meta.repoFullName ? 'https://github.com/' + meta.repoFullName : '') || meta.sourceUrl || ''

  const nodeKey = rawNode.nodeType + ':' + rawNode.id
  const nodeMap = new Map(allNodes.map(n => [n.nodeType + ':' + n.id, n]))
  const relList = allEdges
    .filter(e => (e.sourceType + ':' + e.sourceId === nodeKey) || (e.targetType + ':' + e.targetId === nodeKey))
    .slice(0, 10)
    .map(e => {
      const isSrc = (e.sourceType + ':' + e.sourceId) === nodeKey
      const peerKey = isSrc ? (e.targetType + ':' + e.targetId) : (e.sourceType + ':' + e.sourceId)
      const peer = nodeMap.get(peerKey)
      if (!peer) return ''
      const relName = kgRelationLabel(e.relation, e.aspect, e.partOrder)
      return `<div class="kv-row" style="font-size:12px;gap:6px;"><span class="badge" style="font-size:10.5px;">${escHtml(relName || '关联')}</span><span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;color:var(--accent-ink);" onclick="${peer.nodeType === 'video' ? `openVideoDetail(${escJs(peer.id)})` : `loadGraph(${escJs(peer.nodeType)},${escJs(peer.id)},${escJs(peer.label)})`}">${escHtml(peer.label)}</span></div>`
    }).filter(Boolean).join('')

  const cachedWeb = kgNodeBriefCache.get(`${nodeKey}:web`)
  const cachedLocal = kgNodeBriefCache.get(`${nodeKey}:local`)
  const cachedBrief = cachedWeb || cachedLocal || null

  box.innerHTML = `
    <span class="badge ${isGh ? 'green' : rawNode.nodeType === 'video' ? 'accent' : 'amber'}" style="align-self:flex-start;">${typeLabel}</span>
    <div style="font-size:15px;font-weight:700;line-height:1.4;word-break:break-word;">${escHtml(rawNode.label)}</div>
    ${meta.stars ? `<div class="meta">★ ${Number(meta.stars).toLocaleString()} Stars${meta.language ? ' · ' + escHtml(meta.language) : ''}</div>` : ''}
    ${meta.description ? `<div style="font-size:12px;color:var(--text-2);line-height:1.55;">${escHtml(String(meta.description).slice(0, 260))}</div>` : ''}

    <div style="padding:10px;border-radius:10px;background:color-mix(in srgb, var(--accent) 8%, var(--panel));border:1px solid var(--accent-line);display:flex;flex-direction:column;gap:7px;">
      <div class="row" style="gap:6px;">
        <strong style="font-size:12.5px;">🤖 AI Agent 知识剖析</strong>
        <button class="btn sm primary" id="btnKgNodeBrief" onclick="runKgNodeAgentBrief(true)">✨ AI Agent 深度剖析</button>
      </div>
      <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--text-2);cursor:pointer;">
        <input type="checkbox" id="kgBriefIncludeWeb" checked style="accent-color:var(--accent);" />
        <span>🌐 叠加搜索互联网知识（GitHub + 全网延伸）</span>
      </label>
      <div id="kgNodeBriefOut">${cachedBrief ? renderKgNodeBriefHtml(cachedBrief) : '<div class="meta" style="font-size:11.5px;">点击上方按钮，由 Agent 综合检索本地多篇笔记并可选叠加互联网知识生成深度简报。</div>'}</div>
    </div>

    <div style="padding:10px;border-radius:10px;background:var(--panel);border:1px solid var(--line);display:flex;flex-direction:column;gap:7px;">
      <div class="row" style="justify-content:space-between;gap:6px;">
        <strong style="font-size:12.5px;">💬 节点 Agent 多轮追问</strong>
        <button class="btn sm soft" id="btnSaveKgChat" onclick="saveKgNodeChatAsArticle()">💾 沉淀为文章入库</button>
      </div>
      <div class="kg-chat-stream" id="kgNodeChatStream">${renderKgNodeChatMessages(nodeKey)}</div>
      <div class="row" style="gap:6px;">
        <input id="kgChatInput" class="ctl-input" style="flex:1;height:30px;font-size:12px;" placeholder="继续追问此节点的原理、对比或实战细节..." onkeydown="if(event.key==='Enter'){ sendKgNodeChat() }" />
        <button class="btn sm primary" id="btnSendKgChat" onclick="sendKgNodeChat()">发送</button>
      </div>
      <div class="row" style="justify-content:space-between;gap:6px;flex-wrap:wrap;">
        <label style="display:flex;align-items:center;gap:5px;font-size:11px;color:var(--text-2);cursor:pointer;">
          <input type="checkbox" id="kgChatUseWeb" style="accent-color:var(--accent);" />
          <span>🌐 本轮叠加联网</span>
        </label>
        <select id="kgChatTargetTopic" class="ctl-select" style="height:24px;font-size:11px;max-width:165px;" title="沉淀文章时可选同步归入专题或学习课程">
          <option value="">沉淀仅入知识笔记</option>
          ${(state.overview?.topics || []).map(t => `<option value="${escHtml(t.id)}">${t.kind === 'learning' ? '🎓' : '🧭'} ${escHtml(t.name)}</option>`).join('')}
        </select>
      </div>
    </div>

    <div style="display:flex;flex-direction:column;gap:6px;margin-top:2px;">
      ${rawNode.nodeType === 'video' ? `<button class="btn sm primary" onclick="openVideoDetail(${escJs(rawNode.id)})">📖 阅读这篇笔记</button><button class="btn sm soft" onclick="openVideoDetail(${escJs(rawNode.id)}, false, 'mindmap')">🧠 思维导图看内容</button>` : ''}
      ${rawNode.nodeType === 'entity' ? (() => {
        const wikiMeta = (state.overview?.evergreenWikis || []).find(w => w.entityId === rawNode.id)
        const dirtyBadge = wikiMeta?.isDirty ? `（🆕 ${wikiMeta.pendingNewVideos || 1} 篇待融合）` : ''
        return `<button class="btn sm primary" onclick="openEvergreenWiki(${escJs(rawNode.id)})">${wikiMeta ? '📖 查看常青 Wiki' + dirtyBadge : '✨ 生成常青 Wiki'}</button>`
      })() : ''}
      ${url ? `<a class="btn sm primary" href="${safeHref(url)}" target="_blank" rel="noopener noreferrer">↗ ${isGh ? '访问 GitHub 仓库' : '直接打开链接'}</a><button class="btn sm" onclick="copyText(${escJs(url)})">📋 复制链接地址</button>` : ''}
      ${meta.markdownPath ? `<div class="row" style="gap:6px;"><button class="btn sm" style="flex:1;" onclick="openInObsidian(${escJs(meta.markdownPath)})">🟣 Obsidian</button><button class="btn sm" style="flex:1;" onclick="revealInFinder(${escJs(meta.markdownPath)})">📁 访达查看</button></div>` : ''}
      <button class="btn sm" onclick="loadGraph(${escJs(rawNode.nodeType)}, ${escJs(rawNode.id)}, ${escJs(rawNode.label)})">🎯 以此节点为中心聚焦</button>
    </div>
    ${relList ? `<div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:6px;"><strong style="font-size:12px;color:var(--text-3);">直接关联节点（点击跳转）</strong>${relList}</div>` : ''}
  `
}

function renderG6KnowledgeGraph() {
  const container = document.getElementById('g6GraphContainer')
  const minimapEl = document.getElementById('kgMinimap')
  if (!container) return
  if (g6Graph) {
    try { g6Graph.destroy() } catch { /* ignore */ }
    g6Graph = null
  }
  // Keep minimap div intact while clearing any old canvases
  Array.from(container.children).forEach(ch => { if (ch.id !== 'kgMinimap') ch.remove() })
  if (minimapEl) minimapEl.innerHTML = ''

  const visibleNodes = kgRawData.nodes.filter(n => kgVisibleTypes.has(n.nodeType))
  const visibleKeySet = new Set(visibleNodes.map(n => n.nodeType + ':' + n.id))
  const visibleEdges = kgRawData.edges.filter(e =>
    visibleKeySet.has(e.sourceType + ':' + e.sourceId) && visibleKeySet.has(e.targetType + ':' + e.targetId),
  )

  const statsBadge = document.getElementById('graphStatsBadge')
  if (statsBadge) statsBadge.textContent = `${visibleNodes.length} 节点 · ${visibleEdges.length} 关系`

  if (!visibleNodes.length) {
    const empty = document.createElement('div')
    empty.className = 'meta'
    empty.style.cssText = 'position:absolute;inset:0;display:grid;place-items:center;text-align:center;padding:24px;'
    empty.textContent = '收藏视频后，这里会自动构建领域、视频、核心知识点与 GitHub 开源项目的语义知识图谱'
    container.appendChild(empty)
    return
  }
  if (typeof window.G6 === 'undefined') {
    const err = document.createElement('div')
    err.className = 'meta'
    err.style.cssText = 'position:absolute;inset:0;display:grid;place-items:center;padding:24px;'
    err.textContent = 'AntV G6 图谱引擎加载失败，请刷新页面重试'
    container.appendChild(err)
    return
  }

  const cs = getComputedStyle(document.documentElement)
  const panelBg = cs.getPropertyValue('--panel').trim() || '#1a1b26'
  const textColor = cs.getPropertyValue('--text').trim() || '#c0caf5'
  const mutedColor = cs.getPropertyValue('--text-3').trim() || '#565f89'
  const strokeColor = cs.getPropertyValue('--line-strong').trim() || '#3b4261'
  const colors = {
    account: cs.getPropertyValue('--amber').trim() || '#e0af68',
    video: cs.getPropertyValue('--accent').trim() || '#7aa2f7',
    entity: cs.getPropertyValue('--green').trim() || '#9ece6a',
    category: cs.getPropertyValue('--purple').trim() || '#bb9af7',
    github: cs.getPropertyValue('--cyan').trim() || '#7dcfff',
  }

  const short = (s, n = 16) => { const str = String(s || ''); return str.length > n ? str.slice(0, n - 1) + '…' : str }

  const g6Nodes = visibleNodes.map(n => {
    const key = n.nodeType + ':' + n.id
    const isCenter = Boolean(kgRawData.centerId && n.id === kgRawData.centerId && n.nodeType === kgRawData.centerType)
    const isGh = n.nodeType === 'entity' && n.meta?.kind === 'github_repo'
    const color = isGh ? colors.github : (colors[n.nodeType] || colors.video)
    const icon = n.nodeType === 'category' ? '📂 '
      : isGh ? '⭐ '
      : n.nodeType === 'entity' ? '🧩 '
      : n.nodeType === 'video' ? '🎬 '
      : '👤 '
    const size = n.nodeType === 'category' ? [142, 38]
      : n.nodeType === 'video' ? [152, 34]
      : isGh ? [146, 36]
      : [132, 34]
    return {
      id: key,
      rawNode: n,
      label: icon + short(n.label, n.nodeType === 'video' ? 12 : 11),
      type: 'rect',
      size,
      style: {
        fill: isCenter ? color : panelBg,
        stroke: color,
        lineWidth: isCenter ? 2.6 : 1.8,
        radius: n.nodeType === 'category' ? 10 : 17,
        shadowColor: color,
        shadowBlur: isCenter ? 20 : 8,
        cursor: 'pointer',
      },
      labelCfg: {
        position: 'center',
        style: {
          fill: isCenter ? '#ffffff' : textColor,
          fontSize: isCenter ? 12.5 : 11.5,
          fontWeight: isCenter || n.nodeType === 'category' ? 650 : 500,
        },
      },
    }
  })

  const g6Edges = visibleEdges.map((e, idx) => ({
    id: e.id || ('edge-' + idx),
    source: e.sourceType + ':' + e.sourceId,
    target: e.targetType + ':' + e.targetId,
    label: kgRelationLabel(e.relation, e.aspect, e.partOrder).slice(0, 10),
    style: {
      stroke: strokeColor,
      lineWidth: 1.5,
      opacity: 0.78,
      endArrow: { path: window.G6.Arrow.triangle(6, 7, 4), fill: strokeColor, d: 4 },
    },
    labelCfg: {
      autoRotate: true,
      style: {
        fill: mutedColor,
        fontSize: 10,
        background: { fill: panelBg, padding: [1, 4, 1, 4], radius: 3 },
      },
    },
  }))

  const layoutCfg = kgLayoutType === 'radial'
    ? { type: 'radial', unitRadius: 120, preventOverlap: true, nodeSpacing: 28, strictRadial: false }
    : kgLayoutType === 'concentric'
      ? { type: 'concentric', minNodeSpacing: 36, preventOverlap: true }
      : kgLayoutType === 'dagre'
        ? { type: 'dagre', rankdir: 'LR', nodesep: 28, ranksep: 68 }
        : { type: 'force', linkDistance: 140, nodeStrength: -260, edgeStrength: 0.4, preventOverlap: true, nodeSpacing: 24 }

  const plugins = []
  if (minimapEl && window.G6.Minimap) {
    plugins.push(new window.G6.Minimap({ container: minimapEl, size: [130, 84] }))
  }

  const graph = new window.G6.Graph({
    container,
    width: container.clientWidth || 720,
    height: container.clientHeight || 540,
    fitView: true,
    fitViewPadding: [36, 36, 36, 36],
    animate: true,
    plugins,
    layout: layoutCfg,
    modes: {
      default: ['drag-canvas', 'zoom-canvas', 'drag-node'],
    },
    nodeStateStyles: {
      highlight: { lineWidth: 3, shadowBlur: 20, opacity: 1 },
      dark: { opacity: 0.2 },
    },
    edgeStateStyles: {
      highlight: { stroke: colors.video, lineWidth: 2.4, opacity: 1 },
      dark: { opacity: 0.12 },
    },
  })

  graph.on('node:mouseenter', evt => {
    const item = evt.item
    graph.setAutoPaint(false)
    graph.getNodes().forEach(n => graph.setItemState(n, 'dark', true))
    graph.setItemState(item, 'dark', false)
    graph.setItemState(item, 'highlight', true)
    graph.getEdges().forEach(edge => {
      if (edge.getSource() === item) {
        graph.setItemState(edge.getTarget(), 'dark', false)
        graph.setItemState(edge.getTarget(), 'highlight', true)
        graph.setItemState(edge, 'highlight', true)
      } else if (edge.getTarget() === item) {
        graph.setItemState(edge.getSource(), 'dark', false)
        graph.setItemState(edge.getSource(), 'highlight', true)
        graph.setItemState(edge, 'highlight', true)
      } else {
        graph.setItemState(edge, 'dark', true)
      }
    })
    graph.paint()
    graph.setAutoPaint(true)
  })

  graph.on('node:mouseleave', () => {
    graph.setAutoPaint(false)
    graph.getNodes().forEach(n => graph.clearItemStates(n))
    graph.getEdges().forEach(e => graph.clearItemStates(e))
    graph.paint()
    graph.setAutoPaint(true)
  })

  graph.on('node:click', evt => {
    const model = evt.item.getModel()
    if (model?.rawNode) {
      renderKgInspector(model.rawNode, visibleEdges, visibleNodes)
    }
  })

  graph.on('node:dblclick', evt => {
    const raw = evt.item.getModel()?.rawNode
    if (!raw) return
    if (raw.nodeType === 'video') openVideoDetail(raw.id)
    else loadGraph(raw.nodeType, raw.id)
  })

  graph.data({ nodes: g6Nodes, edges: g6Edges })
  graph.render()
  g6Graph = graph

  if (window.__kgResizeObserver) {
    try { window.__kgResizeObserver.disconnect() } catch { /* ignore */ }
  }
  if (typeof ResizeObserver !== 'undefined') {
    let lastW = container.clientWidth
    let lastH = container.clientHeight
    let resizeTimer = null
    const ro = new ResizeObserver(() => {
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        if (!g6Graph || g6Graph.get('destroyed')) return
        const w = container.clientWidth
        const h = container.clientHeight
        if (w > 40 && h > 40 && (Math.abs(w - lastW) >= 6 || Math.abs(h - lastH) >= 6)) {
          lastW = w
          lastH = h
          g6Graph.changeSize(w, h)
          g6Graph.fitView(28)
        }
      }, 120)
    })
    ro.observe(container)
    window.__kgResizeObserver = ro
  }
}

let kgLodMode = 'auto'
let kgBreadcrumbs = []

function setKgLodMode(mode) {
  kgLodMode = mode
  document.querySelectorAll('#kgLodSeg .seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.lod === mode)
  })
  loadGraph()
}

function renderKgBreadcrumbs(lodApplied, totalNodes, hiddenNodes) {
  const bar = document.getElementById('kgBreadcrumbBar')
  if (!bar) return
  const show = kgBreadcrumbs.length > 0 || lodApplied === 'macro'
  bar.classList.toggle('hidden', !show)
  if (!show) return
  const parts = [
    `<button class="btn sm" style="height:22px;padding:0 8px;font-size:11.5px;" onclick="loadGraph()">🌐 全局${lodApplied === 'macro' ? '鸟瞰' : '图谱'}</button>`,
  ]
  kgBreadcrumbs.forEach((crumb, idx) => {
    const isLast = idx === kgBreadcrumbs.length - 1
    parts.push('<span class="meta">›</span>')
    parts.push(
      isLast
        ? `<span class="badge accent">${escHtml(crumb.label)}</span>`
        : `<button class="btn sm" style="height:22px;padding:0 8px;font-size:11.5px;" onclick="jumpKgBreadcrumb(${idx})">${escHtml(crumb.label)}</button>`,
    )
  })
  if (lodApplied === 'macro' && hiddenNodes > 0) {
    parts.push(`<span class="meta" style="margin-left:auto;">🗺️ 宏观鸟瞰模式（已折叠 ${hiddenNodes} 个细节节点，双击任意领域/主题词下钻）</span>`)
  }
  bar.innerHTML = parts.join('')
}

function jumpKgBreadcrumb(index) {
  const target = kgBreadcrumbs[index]
  if (!target) { loadGraph(); return }
  kgBreadcrumbs = kgBreadcrumbs.slice(0, index)
  loadGraph(target.type, target.id, target.label)
}

async function loadGraph(centerType, centerId, labelHint) {
  state.graphCenterType = centerType || ''
  state.graphCenterId = centerId || ''
  if (!centerType || !centerId) {
    kgBreadcrumbs = []
  } else {
    const resolvedLabel = labelHint
      || (centerType === 'entity' ? state.entities.find(e => e.id === centerId)?.name : null)
      || (centerType === 'category' ? (state.overview?.categories || []).find(c => c.id === centerId)?.name : null)
      || centerId
    const existingIdx = kgBreadcrumbs.findIndex(b => b.type === centerType && b.id === centerId)
    if (existingIdx >= 0) kgBreadcrumbs = kgBreadcrumbs.slice(0, existingIdx + 1)
    else kgBreadcrumbs = [...kgBreadcrumbs.slice(-4), { type: centerType, id: centerId, label: resolvedLabel }]
  }
  renderEntityRail()
  const params = new URLSearchParams({ depth: '2', lod: kgLodMode })
  if (centerType && centerId) { params.set('centerType', centerType); params.set('centerId', centerId) }
  const data = await api('/graph?' + params.toString())
  if (!data.ok) return
  const { nodes, edges, lodApplied, totalGraphNodes, hiddenDetailNodes } = data.graph
  document.querySelectorAll('#kgLodSeg .seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.lod === (lodApplied || 'detail'))
  })
  renderKgBreadcrumbs(lodApplied || 'detail', totalGraphNodes || nodes.length, hiddenDetailNodes || 0)
  kgRawData = { nodes, edges, centerType: centerType || '', centerId: centerId || '' }
  renderKnowledgeGraph()
  if (centerType && centerId) {
    const centerNode = nodes.find(n => n.nodeType === centerType && n.id === centerId)
    renderKgInspector(centerNode || null, edges, nodes)
  } else {
    renderKgInspector(null, edges, nodes)
  }

  const coveredEl = document.getElementById('graphCoveredBy')
  if (data.coveredBy && data.coveredBy.length) {
    coveredEl.innerHTML = '<div style="font-size:13px;font-weight:650;">讲解过这个知识点 / 项目的视频笔记</div>' + data.coveredBy.map(c => `
      <article class="card clickable" onclick="openVideoDetail(${escJs(c.video.id)})">
        <div class="row">
          <strong>${escHtml(c.video.title)}</strong>
          <span class="badge green">${escHtml(c.aspect || '讲解')}${c.partOrder ? ' · 第 ' + Number(c.partOrder) + ' 集' : ''}</span>
        </div>
        <div class="meta">博主：${escHtml(c.video.accountName)}</div>
        <div style="font-size:13px;color:var(--text-2);">${escHtml(c.note || c.video.summary)}</div>
      </article>
    `).join('')
  } else {
    coveredEl.innerHTML = ''
  }
}


/* ==================== GRAPH INSPECTOR RESIZER & MULTI-TURN CHAT ==================== */
const kgNodeChatCache = new Map()
const KG_INSPECTOR_W_KEY = 'dsh_vkb_kg_inspector_w'

function initKgInspectorResizer() {
  const stage = document.getElementById('kgStageWrap')
  const handle = document.getElementById('kgInspectorResizer')
  if (!stage || !handle) return
  try {
    const saved = Number(localStorage.getItem(KG_INSPECTOR_W_KEY))
    if (Number.isFinite(saved) && saved >= 260 && saved <= Math.round(window.innerWidth * 0.65)) {
      stage.style.setProperty('--kg-inspector-w', saved + 'px')
    }
  } catch { /* ignore */ }
  handle.addEventListener('pointerdown', e => {
    const inspector = document.getElementById('kgInspector')
    if (!inspector) return
    e.preventDefault()
    handle.classList.add('dragging')
    try { handle.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    const startX = e.clientX
    const startW = inspector.getBoundingClientRect().width
    const maxW = Math.max(360, Math.round(window.innerWidth * 0.65))
    let latestW = startW
    const onMove = ev => {
      latestW = Math.round(Math.min(maxW, Math.max(260, startW + (startX - ev.clientX))))
      stage.style.setProperty('--kg-inspector-w', latestW + 'px')
    }
    const onUp = () => {
      handle.classList.remove('dragging')
      try { localStorage.setItem(KG_INSPECTOR_W_KEY, String(latestW)) } catch { /* ignore */ }
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onUp)
      if (typeof graph3d !== 'undefined' && graph3d) {
        const c3 = document.getElementById('graph3dContainer')
        if (c3) try { graph3d.width(c3.clientWidth).height(c3.clientHeight) } catch { /* ignore */ }
      }
      if (typeof g6Graph !== 'undefined' && g6Graph) {
        const c2 = document.getElementById('g6GraphContainer')
        if (c2) try { g6Graph.changeSize(c2.clientWidth, c2.clientHeight) } catch { /* ignore */ }
      }
    }
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onUp)
  })
}

function renderKgNodeChatMessages(nodeKey) {
  const msgs = kgNodeChatCache.get(nodeKey) || []
  if (!msgs.length) {
    return '<div class="meta" style="font-size:11.5px;">针对该节点继续追问，所有对话可一键 AI 润色沉淀为正式知识文章入库。</div>'
  }
  return msgs.map(m => `
    <div class="kg-chat-msg ${m.role === 'user' ? 'user' : 'assistant'}">
      <div style="font-size:10.5px;color:var(--text-3);margin-bottom:2px;">${m.role === 'user' ? '👤 你' : '🤖 Agent'}${m.useWeb ? ' · 🌐联网' : ''}</div>
      <div style="white-space:pre-wrap;">${escHtml(m.content)}</div>
    </div>
  `).join('')
}

async function sendKgNodeChat() {
  const node = kgActiveInspectorNode
  if (!node) return
  const inp = document.getElementById('kgChatInput')
  const btn = document.getElementById('btnSendKgChat')
  const question = (inp?.value || '').trim()
  if (!question) return
  const includeWeb = Boolean(document.getElementById('kgChatUseWeb')?.checked)
  const nodeKey = node.nodeType + ':' + node.id
  const msgs = kgNodeChatCache.get(nodeKey) || []
  msgs.push({ role: 'user', content: question, useWeb: includeWeb })
  kgNodeChatCache.set(nodeKey, msgs)
  if (inp) inp.value = ''
  const streamEl = document.getElementById('kgNodeChatStream')
  if (streamEl) { streamEl.innerHTML = renderKgNodeChatMessages(nodeKey); streamEl.scrollTop = streamEl.scrollHeight }
  if (btn) { btn.disabled = true; btn.textContent = '思考中...' }
  try {
    const cachedBrief = kgNodeBriefCache.get(`${nodeKey}:web`) || kgNodeBriefCache.get(`${nodeKey}:local`)
    const briefText = cachedBrief ? `${cachedBrief.overview || ''}\n${cachedBrief.localSynthesis || ''}\n${cachedBrief.webInsights || ''}`.trim() : ''
    const data = await api('/graph/node-chat', {
      method: 'POST',
      body: JSON.stringify({
        nodeType: node.nodeType,
        nodeId: node.id,
        label: node.label,
        brief: briefText,
        history: msgs.slice(0, -1),
        question,
        includeWeb,
      }),
    })
    if (!data.ok) throw new Error(data.error || '追问失败')
    msgs.push({ role: 'assistant', content: data.answer, useWeb: data.usedWeb })
    kgNodeChatCache.set(nodeKey, msgs)
    if (streamEl) { streamEl.innerHTML = renderKgNodeChatMessages(nodeKey); streamEl.scrollTop = streamEl.scrollHeight }
  } catch (err) {
    toast('追问失败：' + (err.message || err), 'err')
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '发送' }
  }
}

async function saveKgNodeChatAsArticle() {
  const node = kgActiveInspectorNode
  if (!node) return
  const nodeKey = node.nodeType + ':' + node.id
  const msgs = kgNodeChatCache.get(nodeKey) || []
  const cachedBrief = kgNodeBriefCache.get(`${nodeKey}:web`) || kgNodeBriefCache.get(`${nodeKey}:local`)
  if (!msgs.length && !cachedBrief) {
    toast('请先执行节点剖析或至少追问一轮后再沉淀入库', 'err')
    return
  }
  const btn = document.getElementById('btnSaveKgChat')
  const targetTopicId = document.getElementById('kgChatTargetTopic')?.value || ''
  if (btn) { btn.disabled = true; btn.textContent = 'AI 润色入库中...' }
  try {
    const briefText = cachedBrief ? `${cachedBrief.overview || ''}\n${cachedBrief.localSynthesis || ''}\n${cachedBrief.webInsights || ''}`.trim() : ''
    const data = await api('/graph/node-chat/save-article', {
      method: 'POST',
      body: JSON.stringify({
        nodeType: node.nodeType,
        nodeId: node.id,
        label: node.label,
        brief: briefText,
        messages: msgs,
        targetTopicId: targetTopicId || undefined,
      }),
    })
    if (!data.ok) throw new Error(data.error || '沉淀失败')
    toast(`已沉淀为正式文章《${data.video.title}》并挂回原节点`, 'ok')
    await loadOverview()
  } catch (err) {
    toast('沉淀失败：' + (err.message || err), 'err')
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '💾 沉淀为文章入库' }
  }
}

