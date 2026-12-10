/* ---------- Fullscreen Image Lightbox ---------- */
let lightboxImages = []
let lightboxIdx = 0

function openLightbox(index) {
  if (!lightboxImages.length) return
  lightboxIdx = Math.max(0, Math.min(index, lightboxImages.length - 1))
  const stage = document.getElementById('lbStage')
  stage.classList.remove('zoomed')
  document.getElementById('lbZoomBtn').textContent = '🔍 1:1 原图'
  renderLightbox()
  document.getElementById('imgLightbox').classList.remove('hidden')
}

function renderLightbox() {
  const item = lightboxImages[lightboxIdx]
  if (!item) return
  document.getElementById('lbImg').src = item.src
  document.getElementById('lbCaption').textContent = item.caption || ''
  document.getElementById('lbCounter').textContent = `${lightboxIdx + 1} / ${lightboxImages.length}`
  const multi = lightboxImages.length > 1
  document.getElementById('lbPrevBtn').classList.toggle('hidden', !multi)
  document.getElementById('lbNextBtn').classList.toggle('hidden', !multi)
}

function stepLightbox(delta) {
  if (lightboxImages.length <= 1) return
  lightboxIdx = (lightboxIdx + delta + lightboxImages.length) % lightboxImages.length
  renderLightbox()
}

function toggleLightboxZoom() {
  const stage = document.getElementById('lbStage')
  const zoomed = stage.classList.toggle('zoomed')
  document.getElementById('lbZoomBtn').textContent = zoomed ? '🔎 适应屏幕' : '🔍 1:1 原图'
}

function closeLightbox() {
  document.getElementById('imgLightbox').classList.add('hidden')
}

/* ---------- Video Reading & Inline Edit View ---------- */
let currentDetailData = null
let detailEditMode = false
let detailReadTab = 'article' // 'article' | 'mindmap' | 'enrich'
let detailChapterIdx = 0
let articleTreeGraph = null

function fmtSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0')
}

async function openVideoDetail(videoId, editMode = false, readTab = 'article') {
  const data = await api('/videos/' + encodeURIComponent(videoId))
  if (!data.ok || !data.video) { toast('读取笔记失败', 'err'); return }
  currentDetailData = data
  detailEditMode = editMode
  detailReadTab = readTab
  detailChapterIdx = 0
  renderDetailDrawer()
  document.getElementById('detailBackdrop').classList.remove('hidden')
}

function setDetailReadTab(tab) {
  detailReadTab = tab
  renderDetailDrawer()
}

function setDetailChapter(idx) {
  const chapters = currentDetailData?.video?.chapters || []
  if (!chapters.length) return
  detailChapterIdx = Math.max(0, Math.min(idx, chapters.length - 1))
  const mount = document.getElementById('chapterReaderMount')
  if (mount) {
    mount.innerHTML = buildChapterReaderHtml(currentDetailData.video)
  } else {
    renderDetailDrawer()
  }
}

function stepDetailChapter(delta) {
  const chapters = currentDetailData?.video?.chapters || []
  if (chapters.length <= 1) return
  setDetailChapter(detailChapterIdx + delta)
}

function buildChapterReaderHtml(v) {
  const chapters = v.chapters || []
  if (!chapters.length) return ''
  const idx = Math.max(0, Math.min(detailChapterIdx, chapters.length - 1))
  detailChapterIdx = idx
  const ch = chapters[idx]
  const fallbackFrame = (!ch.keyframePath && v.keyframes && v.keyframes[idx]) ? v.keyframes[idx] : ''
  const framePath = ch.keyframePath || fallbackFrame || ''
  const imgSrc = framePath ? (API + '/media/frame?path=' + encodeURIComponent(framePath)) : ''
  const lbIdx = framePath ? Math.max(0, lightboxImages.findIndex(x => x.path === framePath)) : -1
  const hasPrev = idx > 0
  const hasNext = idx < chapters.length - 1

  return `
    <div class="chapter-reader">
      <div class="chapter-phone-col">
        <div class="chapter-phone-frame" ${imgSrc ? `onclick="openLightbox(${lbIdx})"` : ''}>
          ${imgSrc
            ? `<img src="${escHtml(imgSrc)}" alt="${escHtml(ch.title)}" /><span class="frame-zoom-hint">🔍 点击放大</span>`
            : `<div class="meta" style="padding:20px;text-align:center;">本节暂无画面截图</div>`}
          ${chapters.length > 1 ? `
            <button type="button" class="chapter-phone-nav prev" ${hasPrev ? '' : 'disabled'} onclick="event.stopPropagation();stepDetailChapter(-1)" title="上一页 (←)">‹</button>
            <button type="button" class="chapter-phone-nav next" ${hasNext ? '' : 'disabled'} onclick="event.stopPropagation();stepDetailChapter(1)" title="下一页 (→)">›</button>
          ` : ''}
        </div>
        <div class="chapter-pager">
          <button type="button" class="btn sm" ${hasPrev ? '' : 'disabled'} onclick="stepDetailChapter(-1)">◀ 上一节</button>
          <span class="meta" style="font-weight:600;color:var(--text);">${idx + 1} / ${chapters.length}</span>
          <button type="button" class="btn sm" ${hasNext ? '' : 'disabled'} onclick="stepDetailChapter(1)">下一节 ▶</button>
        </div>
      </div>

      <div class="chapter-explain-col">
        ${chapters.length > 1 ? `
          <div class="chapter-pills">
            ${chapters.map((c, i) => `
              <button type="button" class="chapter-pill ${i === idx ? 'active' : ''}" onclick="setDetailChapter(${i})" title="${escHtml(c.title)}">${i + 1}. ${escHtml(c.title)}</button>
            `).join('')}
          </div>
        ` : ''}
        <div class="chapter-explain-body">
          <div class="row" style="flex-wrap:wrap;gap:8px;">
            <strong style="font-size:16px;line-height:1.4;color:var(--text);">${escHtml(ch.title)}</strong>
            <span class="badge accent">${fmtSec(ch.startSec)} – ${fmtSec(ch.endSec)}</span>
          </div>
          ${ch.summary ? `<div style="font-size:14px;color:var(--text-2);line-height:1.8;white-space:pre-wrap;">${escHtml(ch.summary)}</div>` : ''}
          ${(ch.bullets && ch.bullets.length) ? `
            <div>
              <div class="meta" style="margin-bottom:6px;font-weight:600;color:var(--text);">本节核心要点</div>
              <ul class="points-list" style="font-size:13.5px;line-height:1.8;">${ch.bullets.map(b => `<li>${escHtml(b)}</li>`).join('')}</ul>
            </div>
          ` : ''}
          ${chapters.length > 1 ? `
            <div class="row" style="margin-top:auto;padding-top:10px;border-top:1px solid var(--line);">
              <span class="meta">提示：支持键盘 ← / → 方向键快速翻页</span>
              <div class="row" style="gap:6px;">
                <button type="button" class="btn sm" ${hasPrev ? '' : 'disabled'} onclick="stepDetailChapter(-1)">◀ 上一节</button>
                <button type="button" class="btn sm primary" ${hasNext ? '' : 'disabled'} onclick="stepDetailChapter(1)">下一节 ▶</button>
              </div>
            </div>
          ` : ''}
        </div>
      </div>
    </div>
  `
}

function renderDetailDrawer() {
  const data = currentDetailData
  if (!data?.video) return
  const v = data.video
  const entities = data.entities || []
  const videoTopicIds = new Set((data.topics || []).map(t => t.id))
  const allTopics = state.overview?.topics || []
  const allCats = state.overview?.categories || []
  const chapters = v.chapters || []

  // Build unified gallery for fullscreen lightbox (chapters first, then remaining keyframes)
  const gallery = []
  const seenPaths = new Set()
  chapters.forEach((ch, i) => {
    if (ch.keyframePath && !seenPaths.has(ch.keyframePath)) {
      seenPaths.add(ch.keyframePath)
      gallery.push({
        path: ch.keyframePath,
        src: API + '/media/frame?path=' + encodeURIComponent(ch.keyframePath),
        caption: `${ch.title || ('第 ' + (i + 1) + ' 节')} (${fmtSec(ch.startSec)} – ${fmtSec(ch.endSec)})`,
      })
    }
  })
  ;(v.keyframes || []).forEach((fp, i) => {
    if (fp && !seenPaths.has(fp)) {
      seenPaths.add(fp)
      gallery.push({
        path: fp,
        src: API + '/media/frame?path=' + encodeURIComponent(fp),
        caption: `关键帧截图 #${i + 1}`,
      })
    }
  })
  lightboxImages = gallery
  const galleryIndexOf = fp => gallery.findIndex(g => g.path === fp)

  if (detailEditMode) {
    document.getElementById('detailBody').innerHTML = `
      <div class="row">
        <span class="badge accent">正在编辑笔记</span>
        <div class="row">
          <button class="btn sm" onclick="detailEditMode=false;renderDetailDrawer()">取消</button>
          <button class="btn sm primary" onclick="saveDetailEdits(${escJs(v.id)})">保存并同步 Markdown</button>
        </div>
      </div>
      <div class="field">
        <label>笔记标题</label>
        <input id="edTitle" value="${escHtml(v.title)}" />
      </div>
      <div class="field">
        <label>知识领域</label>
        <select id="edCategory">
          ${allCats.map(c => `<option value="${escHtml(c.id)}" ${c.id === v.categoryId ? 'selected' : ''}>${escHtml(c.name)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label>标签（用逗号或空格分隔）</label>
        <input id="edTags" value="${escHtml((v.tags || []).join(', '))}" />
      </div>
      <div class="field">
        <label>核心摘要</label>
        <textarea id="edSummary" style="min-height:74px;">${escHtml(v.summary || '')}</textarea>
      </div>
      <div class="field">
        <label>干货要点（每行一条）</label>
        <textarea id="edKeyPoints" style="min-height:92px;">${escHtml((v.keyPoints || []).join('\n'))}</textarea>
      </div>
      <div class="field">
        <label>个人批注与心得</label>
        <textarea id="edUserNotes" style="min-height:84px;" placeholder="写下你的思考、实践坑点或延伸灵感...">${escHtml(v.userNotes || '')}</textarea>
      </div>
      <div class="field">
        <label>口播整理稿</label>
        <textarea id="edTranscript" style="min-height:110px;">${escHtml(v.transcript || '')}</textarea>
      </div>
    `
    return
  }

  document.getElementById('detailBody').innerHTML = `
    <div class="row" style="flex-wrap:wrap;gap:8px;">
      <div class="row" style="gap:6px;flex-wrap:wrap;">
        <span class="badge accent">${v.platform === 'douyin' ? '抖音' : v.platform === 'local' ? '本地视频' : v.platform === 'image' ? '🖼️ 图文笔记' : 'B站'} · ${escHtml(v.categoryName || v.categoryId)}</span>
        <span class="badge ${v.analysisMode === 'visual-only' ? 'amber' : 'green'}">${v.platform === 'image' ? '🖼️ 视觉解析' : v.analysisMode === 'visual-only' ? '🎬 仅画面解析' : '🎙️ 音画融合'}</span>
      </div>
      <div class="row" style="gap:6px;flex-wrap:wrap;">
        <div class="seg-row" style="grid-template-columns:1fr 1fr 1fr;width:336px;margin:0;">
          <button class="seg-btn ${detailReadTab === 'article' ? 'active' : ''}" onclick="setDetailReadTab('article')">📖 图文讲义</button>
          <button class="seg-btn ${detailReadTab === 'mindmap' ? 'active' : ''}" onclick="setDetailReadTab('mindmap')">🧠 思维导图</button>
          <button class="seg-btn ${detailReadTab === 'enrich' ? 'active' : ''}" onclick="setDetailReadTab('enrich')">🌐 延伸推荐 (${(v.enrichments || []).length})</button>
        </div>
        <button class="btn sm soft" id="btnEnrichVideo" onclick="enrichVideoItem(${escJs(v.id)})">🌐 联网扩展推荐</button>
        <button class="btn sm soft" id="btnDistillVideoSkill" onclick="distillSkillFromVideo(${escJs(v.id)})">🧪 蒸馏为 Skill</button>
        <button class="btn sm" onclick="openInObsidian(${escJs(data.markdownPath || '')})" title="在本地 Obsidian 中直接打开该笔记的 Markdown 文件">🟣 Obsidian</button>
        <button class="btn sm" onclick="detailEditMode=true;renderDetailDrawer()">✏️ 编辑</button>
        ${v.sourceUrl ? `<a class="btn sm" href="${safeHref(v.sourceUrl)}" target="_blank" rel="noopener noreferrer">原视频 ↗</a>` : ''}
      </div>
    </div>
    <div style="font-size:19px;font-weight:700;line-height:1.4;">${escHtml(v.title)}</div>
    <div class="meta">
      <span>博主：${escHtml(v.accountName || v.accountId)}</span>
      ${v.publishedAt ? `<span>日期：${escHtml(v.publishedAt)}</span>` : ''}
      ${v.durationSec ? `<span>时长：${fmtSec(v.durationSec)}</span>` : ''}
    </div>

    ${detailReadTab === 'mindmap' ? `
      <div class="drawer-sec">
        <div class="row" style="margin-bottom:8px;flex-wrap:wrap;gap:8px;">
          <span class="meta">用思维导图快速看懂整条视频 · 点击任意章节节点即可联动查看该节截图与要点</span>
          <div class="row" style="gap:6px;">
            <button class="btn sm" onclick="fitArticleMindMap()">适应画布</button>
            <button class="btn sm soft" onclick="exportArticleMindMapPng()">导出高清 PNG</button>
          </div>
        </div>
        <div id="articleMindMapBox" class="article-mm-container"></div>
        <div id="articleMindMapPreview" class="check-card" style="margin-top:10px;gap:8px;">
          <div class="meta">👆 点击上方思维导图中的章节节点，在这里即时预览该章节的高清截图与核心讲解</div>
        </div>
      </div>
    ` : detailReadTab === 'enrich' ? `
      <div class="drawer-sec" id="detailEnrichSection">
        <div class="row" style="margin-bottom:10px;flex-wrap:wrap;gap:8px;">
          <h4>🌐 联网扩展推荐：GitHub 开源项目 / 官方文档 / 实用应用与网站 (${(v.enrichments || []).length})</h4>
          <button class="btn sm primary" onclick="enrichVideoItem(${escJs(v.id)})">🔄 立即联网搜索 / 刷新推荐</button>
        </div>
        ${(v.enrichments && v.enrichments.length) ? `
          <div class="enrich-grid">
            ${v.enrichments.map(item => {
              const kindLabel = item.kind === 'github_repo' ? '⭐ GitHub 开源' : item.kind === 'doc' ? '📘 官方文档' : item.kind === 'app' ? '🧩 实用应用' : '🌐 推荐网站'
              return `
                <div class="enrich-card">
                  <div class="row" style="gap:6px;">
                    <span class="badge ${item.kind === 'github_repo' ? 'green' : 'accent'}">${kindLabel}${item.stars ? ' · ★ ' + Number(item.stars).toLocaleString() : ''}</span>
                    ${item.language ? `<span class="meta">${escHtml(item.language)}</span>` : ''}
                  </div>
                  <div style="font-weight:650;font-size:13.5px;word-break:break-word;">${escHtml(item.name)}</div>
                  <div style="font-size:12.5px;color:var(--text-2);line-height:1.6;">${escHtml(item.reason || item.description || '')}</div>
                  <div class="row" style="margin-top:auto;padding-top:8px;gap:6px;justify-content:flex-start;">
                    <a class="btn sm primary" href="${safeHref(item.url)}" target="_blank" rel="noopener noreferrer">↗ 访问链接</a>
                    <button class="btn sm" onclick="copyText(${escJs(item.url)})">📋 复制地址</button>
                  </div>
                </div>
              `
            }).join('')}
          </div>
        ` : `<div class="check-card" style="text-align:center;padding:28px 16px;gap:10px;">
          <div style="font-size:14px;font-weight:600;">暂无联网扩展推荐</div>
          <div class="meta">点击上方「🔄 立即联网搜索 / 刷新推荐」，将自动结合本篇内容在 GitHub 与互联网检索相关高星开源仓库、官方文档与实用工具。</div>
        </div>`}
      </div>
    ` : `
    <div class="drawer-sec">
      <div class="row" style="margin-bottom:6px;flex-wrap:wrap;gap:6px;">
        <h4>核心摘要</h4>
        <div class="row" style="gap:6px;">
          <span class="badge ${v.valueTier === 'L3' ? 'green' : 'accent'}">⭐ ${Number(v.qualityScore ?? 3.5).toFixed(1)} · ${escHtml(v.valueTier || 'L2')}</span>
          ${v.libraryStatus === 'archived'
            ? `<button class="btn sm soft" onclick="setVideoLibraryStatus(${escJs(v.id)},'verified')">💎 捞回正式库</button>`
            : `<button class="btn sm" onclick="setVideoLibraryStatus(${escJs(v.id)},'archived')">🗑️ 移入隔离区</button>`}
        </div>
      </div>
      ${v.curationNote ? `<div class="meta" style="margin-bottom:6px;">🤖 AI 质检：${escHtml(v.curationNote)}</div>` : ''}
      <div style="font-size:13.5px;color:var(--text-2);line-height:1.7;">${escHtml(v.summary || '（暂无摘要）')}</div>
    </div>

    ${(v.applicableScenarios?.length || v.actionableSteps?.length || v.pitfalls?.length || v.extractedArtifacts?.length) ? `
      <div class="drawer-sec" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;">
        ${v.applicableScenarios?.length ? `
          <div class="check-card" style="gap:6px;">
            <strong style="font-size:12.5px;">🎯 适用场景与触发时机</strong>
            <div class="tags">${v.applicableScenarios.map(s => `<span class="tag">${escHtml(s)}</span>`).join('')}</div>
          </div>
        ` : ''}
        ${v.actionableSteps?.length ? `
          <div class="check-card" style="gap:6px;">
            <strong style="font-size:12.5px;">🛠️ 可执行步骤（SOP）</strong>
            <ol style="margin:0;padding-left:18px;font-size:12.5px;color:var(--text-2);line-height:1.6;">
              ${v.actionableSteps.map(s => `<li>${escHtml(s)}</li>`).join('')}
            </ol>
          </div>
        ` : ''}
        ${v.pitfalls?.length ? `
          <div class="check-card" style="gap:6px;border-color:color-mix(in srgb,var(--amber) 45%,var(--line));">
            <strong style="font-size:12.5px;">⚠️ 避坑清单与注意事项</strong>
            <ul style="margin:0;padding-left:18px;font-size:12.5px;color:var(--text-2);line-height:1.6;">
              ${v.pitfalls.map(p => `<li>${escHtml(p)}</li>`).join('')}
            </ul>
          </div>
        ` : ''}
        ${v.extractedArtifacts?.length ? `
          <div class="check-card" style="gap:6px;">
            <strong style="font-size:12.5px;">📋 提取的命令 / 配置 / 关键指标</strong>
            <div style="display:flex;flex-direction:column;gap:6px;">
              ${v.extractedArtifacts.map(a => `
                <div style="background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:6px 8px;">
                  <div class="row" style="margin-bottom:3px;">
                    <span class="meta">${escHtml(a.label)} (${escHtml(a.kind)})</span>
                    <button class="btn sm" style="height:20px;padding:0 6px;font-size:10.5px;" onclick="copyText(${escJs(a.content)})">📋 复制</button>
                  </div>
                  <code style="font-size:11.5px;word-break:break-all;">${escHtml(a.content)}</code>
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}
      </div>
    ` : ''}

    ${chapters.length ? `
      <div class="drawer-sec">
        <div class="row" style="margin-bottom:8px;">
          <h4>📖 图文章节讲义 (${chapters.length} 节 · 左图右文翻页阅读)</h4>
          <span class="meta">点击左侧手机画面可全屏放大</span>
        </div>
        <div id="chapterReaderMount">${buildChapterReaderHtml(v)}</div>
      </div>
    ` : ((v.keyPoints && v.keyPoints.length) ? `
      <div class="drawer-sec">
        <h4>干货要点</h4>
        <ul class="points-list">${v.keyPoints.map(p => `<li>${escHtml(p)}</li>`).join('')}</ul>
      </div>
    ` : '')}

    <div class="drawer-sec">
      <h4>✨ 按你的文字要求继续扩展分析</h4>
      <div class="check-card" style="gap:8px;">
        <textarea id="expandPromptInput" style="min-height:60px;" placeholder="输入你的进一步要求，例如：把图里的命令整理成一键脚本 / 拆解第 2 张图的架构细节 / 对比并找开源替代项目..."></textarea>
        <div class="row" style="flex-wrap:wrap;gap:8px;">
          <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--text-2);cursor:pointer;">
            <input type="checkbox" id="expandEnrichCheck" checked style="accent-color:var(--accent);" />
            <span>同时联网搜索 GitHub 仓库与推荐网站</span>
          </label>
          <button class="btn sm primary" id="btnExpandVideo" onclick="expandVideoItem(${escJs(v.id)})">✨ 开始扩展分析</button>
        </div>
      </div>
    </div>

    <div class="drawer-sec">
      <div class="row" style="margin-bottom:8px;">
        <h4>🌐 延伸阅读与推荐项目 / 应用 / 网站 (${(v.enrichments || []).length})</h4>
        <button class="btn sm soft" onclick="enrichVideoItem(${escJs(v.id)})">🔄 联网刷新推荐</button>
      </div>
      ${(v.enrichments && v.enrichments.length) ? `
        <div class="enrich-grid">
          ${v.enrichments.map(item => {
            const kindLabel = item.kind === 'github_repo' ? '⭐ GitHub 开源' : item.kind === 'doc' ? '📘 官方文档' : item.kind === 'app' ? '🧩 实用应用' : '🌐 推荐网站'
            return `
              <div class="enrich-card">
                <div class="row" style="gap:6px;">
                  <span class="badge ${item.kind === 'github_repo' ? 'green' : 'accent'}">${kindLabel}${item.stars ? ' · ★ ' + Number(item.stars).toLocaleString() : ''}</span>
                  ${item.language ? `<span class="meta">${escHtml(item.language)}</span>` : ''}
                </div>
                <div style="font-weight:650;font-size:13px;word-break:break-word;">${escHtml(item.name)}</div>
                <div style="font-size:12px;color:var(--text-2);line-height:1.55;">${escHtml(item.reason || item.description || '')}</div>
                <div class="row" style="margin-top:auto;padding-top:6px;gap:6px;justify-content:flex-start;">
                  <a class="btn sm primary" href="${safeHref(item.url)}" target="_blank" rel="noopener noreferrer">↗ 访问链接</a>
                  <button class="btn sm" onclick="copyText(${escJs(item.url)})">复制地址</button>
                </div>
              </div>
            `
          }).join('')}
        </div>
      ` : `<div class="meta" style="padding:12px;background:var(--panel-2);border:1px dashed var(--line);border-radius:8px;">暂无联网扩展推荐，点击右侧「🔄 联网刷新推荐」即可自动搜索 GitHub 开源仓库、官方文档与实用应用。</div>`}
    </div>

    <div class="drawer-sec">
      <div class="row"><h4>✍️ 个人批注与心得</h4><button class="btn sm" onclick="detailEditMode=true;renderDetailDrawer()">编辑批注</button></div>
      <div style="font-size:13px;color:var(--text-2);line-height:1.65;background:var(--panel-2);padding:10px 12px;border-radius:8px;border:1px solid var(--line);white-space:pre-wrap;">${escHtml(v.userNotes || '暂无个人批注，点击「编辑批注」记录你的思考与心得。')}</div>
    </div>

    ${entities.length ? `
      <div class="drawer-sec">
        <h4>关联知识点 / GitHub 开源项目（支持直接访问地址）</h4>
        <div style="display:flex;flex-wrap:wrap;gap:8px;">
          ${entities.map(item => {
            const url = item.entity.canonicalUrl || (item.entity.kind === 'github_repo' && item.entity.repoFullName ? 'https://github.com/' + item.entity.repoFullName : '')
            return `
              <div style="display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:8px;background:var(--panel-2);border:1px solid var(--line);font-size:12px;">
                <span style="font-weight:600;color:${item.entity.kind === 'github_repo' ? 'var(--green)' : 'var(--text)'};">${item.entity.kind === 'github_repo' ? '⭐ ' : ''}${escHtml(item.entity.name)}${item.entity.stars ? ' ★' + Number(item.entity.stars).toLocaleString() : ''}</span>
                ${url ? `<a class="btn sm primary" style="height:22px;padding:0 7px;font-size:11px;" href="${safeHref(url)}" target="_blank" rel="noopener noreferrer">↗ 访问</a><button class="btn sm" style="height:22px;padding:0 7px;font-size:11px;" onclick="copyText(${escJs(url)})">复制</button>` : ''}
                <button class="btn sm" style="height:22px;padding:0 7px;font-size:11px;" onclick="closeDetail();openEntityGraph(${escJs(item.entity.id)})">🕸️ 图谱</button>
              </div>
            `
          }).join('')}
        </div>
      </div>
    ` : ''}

    ${(v.keyframes && v.keyframes.length) ? `
      <div class="drawer-sec">
        <h4>🖼️ 全部关键帧截图 (${v.keyframes.length} 张 · 点击全屏放大查看)</h4>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:10px;">
          ${v.keyframes.map((fp, idx) => {
            const src = API + '/media/frame?path=' + encodeURIComponent(fp)
            const gIdx = galleryIndexOf(fp)
            return `<div class="frame-preview-box" style="height:108px;" onclick="openLightbox(${gIdx >= 0 ? gIdx : 0})"><img src="${escHtml(src)}" alt="关键帧 ${idx + 1}" loading="lazy" style="max-height:108px;" /><span class="frame-zoom-hint" style="right:6px;bottom:6px;padding:2px 6px;font-size:10.5px;">🔍 #${idx + 1}</span></div>`
          }).join('')}
        </div>
      </div>
    ` : ''}

    <div class="drawer-sec">
      <h4>所属专题（点击加入或移出）</h4>
      <div class="tags">
        ${allTopics.map(t => {
          const joined = videoTopicIds.has(t.id)
          return `<span class="tag ${joined ? 'active' : ''}" onclick="toggleVideoTopic(${escJs(v.id)}, ${escJs(t.id)}, ${!joined})">${joined ? '✓ ' : '+ '}${escHtml(t.name)}</span>`
        }).join('') || '<span class="meta">暂无专题，可在左侧栏「+ 新建」专题</span>'}
      </div>
    </div>

    <details class="drawer-sec">
      <summary style="cursor:pointer;font-size:12.5px;color:var(--text-3);font-weight:600;">${v.analysisMode === 'visual-only' ? '展开画面解析记录（视觉提取）' : '展开口播整理稿 / 原始记录'}</summary>
      <div class="transcript-box" style="margin-top:8px;">${escHtml(v.transcript || v.description || '（无文字记录）')}</div>
    </details>
    `}

    <div class="row" style="padding-top:10px;border-top:1px solid var(--line);flex-wrap:wrap;gap:8px;">
      <div class="row" style="gap:6px;flex-wrap:wrap;">
        <button class="btn sm" onclick="toggleKeep(${escJs(v.id)}, ${!v.keepVideo})">${v.keepVideo ? '★ 已永久保留原视频' : '保留原视频 MP4'}</button>
        <button class="btn sm" id="btnReanalyzeSame" onclick="reanalyzeVideo(${escJs(v.id)})">重新整理</button>
        <button class="btn sm soft" id="btnReanalyzeSwitch" onclick="reanalyzeVideo(${escJs(v.id)}, ${v.analysisMode === 'visual-only' ? "'audio-visual'" : "'visual-only'"})">${v.analysisMode === 'visual-only' ? '🎙️ 切音画重分析' : '🎬 切仅画面重分析'}</button>
      </div>
      <button class="btn sm danger" onclick="deleteVideoItem(${escJs(v.id)})">删除这条笔记</button>
    </div>
    <div id="detailBusyBanner" class="hidden" style="margin-top:8px;padding:10px 12px;border-radius:8px;background:var(--accent-soft);border:1px solid var(--accent-line);color:var(--accent-ink);font-size:12.5px;font-weight:600;">
      ⏳ AI 正在处理中，请稍候...
    </div>
  `
  if (detailReadTab === 'mindmap') {
    requestAnimationFrame(() => renderArticleMindMap(v, entities, galleryIndexOf))
  }
}

function renderArticleMindMap(v, entities, galleryIndexOf) {
  const container = document.getElementById('articleMindMapBox')
  if (!container) return
  if (articleTreeGraph) {
    try { articleTreeGraph.destroy() } catch { /* ignore */ }
    articleTreeGraph = null
  }
  if (typeof window.G6 === 'undefined') {
    container.innerHTML = '<div class="meta" style="padding:24px;text-align:center;">AntV G6 组件未加载，请刷新页面重试</div>'
    return
  }
  const cs = getComputedStyle(document.documentElement)
  const panelBg = cs.getPropertyValue('--panel').trim() || '#1a1b26'
  const textColor = cs.getPropertyValue('--text').trim() || '#c0caf5'
  const lineColor = cs.getPropertyValue('--line-strong').trim() || '#3b4261'
  const accent = cs.getPropertyValue('--accent').trim() || '#7aa2f7'
  const green = cs.getPropertyValue('--green').trim() || '#9ece6a'
  const purple = cs.getPropertyValue('--purple').trim() || '#bb9af7'
  const cyan = cs.getPropertyValue('--cyan').trim() || '#7dcfff'
  const amber = cs.getPropertyValue('--amber').trim() || '#e0af68'

  const short = (s, n = 22) => { const str = String(s || ''); return str.length > n ? str.slice(0, n - 1) + '…' : str }
  const chapters = v.chapters || []
  const children = []
  if (chapters.length > 0) {
    chapters.forEach((ch, idx) => {
      children.push({
        id: 'ch-' + idx,
        label: `[${fmtSec(ch.startSec)}] ${short(ch.title, 18)}`,
        nodeKind: 'chapter',
        chapterIdx: idx,
        children: (ch.bullets || []).slice(0, 4).map((b, bi) => ({
          id: `ch-${idx}-b-${bi}`,
          label: short(b, 24),
          nodeKind: 'point',
          chapterIdx: idx,
        })),
      })
    })
  } else if (v.keyPoints && v.keyPoints.length) {
    v.keyPoints.slice(0, 6).forEach((kp, idx) => {
      children.push({ id: 'kp-' + idx, label: short(kp, 24), nodeKind: 'point' })
    })
  }
  if (entities.length > 0) {
    children.push({
      id: 'grp-entities',
      label: `🔗 关联项目/知识点 (${entities.length})`,
      nodeKind: 'group',
      children: entities.slice(0, 6).map((item, idx) => ({
        id: 'ent-' + idx,
        label: (item.entity.kind === 'github_repo' ? '⭐ ' : '') + short(item.entity.name, 22),
        nodeKind: 'entity',
        entityUrl: item.entity.canonicalUrl || (item.entity.repoFullName ? 'https://github.com/' + item.entity.repoFullName : ''),
      })),
    })
  }
  if (v.enrichments && v.enrichments.length > 0) {
    children.push({
      id: 'grp-enrich',
      label: `🌐 推荐项目/网站 (${v.enrichments.length})`,
      nodeKind: 'group',
      children: v.enrichments.slice(0, 5).map((item, idx) => ({
        id: 'enr-' + idx,
        label: short(item.name, 22),
        nodeKind: 'enrich',
        entityUrl: item.url,
      })),
    })
  }

  const treeData = {
    id: 'root',
    label: short(v.title, 24),
    nodeKind: 'root',
    children,
  }

  const width = container.clientWidth || 860
  const height = container.clientHeight || 420
  const graph = new window.G6.TreeGraph({
    container,
    width,
    height,
    fitView: true,
    fitViewPadding: [24, 36, 24, 36],
    modes: {
      default: ['drag-canvas', 'zoom-canvas', { type: 'collapse-expand', onChange(item, collapsed) { const d = item.getModel(); d.collapsed = collapsed; return true } }],
    },
    defaultNode: {
      type: 'rect',
      size: [180, 34],
      style: { radius: 8, fill: panelBg, stroke: accent, lineWidth: 1.5, cursor: 'pointer' },
      labelCfg: { style: { fill: textColor, fontSize: 12, fontWeight: 500 } },
    },
    defaultEdge: {
      type: 'cubic-horizontal',
      style: { stroke: lineColor, lineWidth: 1.6 },
    },
    layout: {
      type: 'mindmap',
      direction: 'H',
      getHeight: () => 34,
      getWidth: () => 185,
      getVGap: () => 10,
      getHGap: () => 36,
    },
  })

  graph.node(node => {
    const strokeMap = { root: accent, chapter: cyan, point: lineColor, group: purple, entity: green, enrich: amber }
    const fillMap = { root: accent, chapter: panelBg, point: panelBg, group: panelBg, entity: panelBg, enrich: panelBg }
    const isRoot = node.nodeKind === 'root'
    return {
      size: [isRoot ? 210 : 184, isRoot ? 40 : 32],
      style: {
        fill: fillMap[node.nodeKind] || panelBg,
        stroke: strokeMap[node.nodeKind] || lineColor,
        lineWidth: isRoot ? 2 : 1.5,
        radius: 8,
        shadowColor: isRoot ? accent : 'transparent',
        shadowBlur: isRoot ? 12 : 0,
      },
      labelCfg: {
        style: {
          fill: isRoot ? '#ffffff' : textColor,
          fontSize: isRoot ? 13 : 11.5,
          fontWeight: isRoot || node.nodeKind === 'chapter' ? 650 : 500,
        },
      },
    }
  })

  graph.on('node:click', evt => {
    const model = evt.item.getModel()
    const preview = document.getElementById('articleMindMapPreview')
    if (!preview) return
    if (typeof model.chapterIdx === 'number' && chapters[model.chapterIdx]) {
      const ch = chapters[model.chapterIdx]
      const imgSrc = ch.keyframePath ? (API + '/media/frame?path=' + encodeURIComponent(ch.keyframePath)) : ''
      const gIdx = ch.keyframePath ? galleryIndexOf(ch.keyframePath) : -1
      preview.innerHTML = `
        <div class="row">
          <strong>📌 ${escHtml(ch.title)}</strong>
          <span class="badge">${fmtSec(ch.startSec)} – ${fmtSec(ch.endSec)}</span>
        </div>
        ${imgSrc ? `<div class="frame-preview-box" style="max-height:220px;" onclick="openLightbox(${gIdx >= 0 ? gIdx : 0})"><img src="${escHtml(imgSrc)}" style="max-height:220px;" /><span class="frame-zoom-hint">🔍 点击全屏放大</span></div>` : ''}
        ${ch.summary ? `<div style="font-size:13px;color:var(--text-2);line-height:1.6;">${escHtml(ch.summary)}</div>` : ''}
        ${(ch.bullets && ch.bullets.length) ? `<ul class="points-list">${ch.bullets.map(b => `<li>${escHtml(b)}</li>`).join('')}</ul>` : ''}
      `
    } else if (model.entityUrl) {
      preview.innerHTML = `
        <div class="row">
          <strong>🔗 ${escHtml(model.label)}</strong>
          <div class="row" style="gap:6px;">
            <a class="btn sm primary" href="${safeHref(model.entityUrl)}" target="_blank" rel="noopener noreferrer">↗ 直接访问</a>
            <button class="btn sm" onclick="copyText(${escJs(model.entityUrl)})">复制地址</button>
          </div>
        </div>
      `
    }
  })

  graph.data(treeData)
  graph.render()
  graph.fitView(28)
  articleTreeGraph = graph
  if (window.__mmResizeObserver) {
    try { window.__mmResizeObserver.disconnect() } catch { /* ignore */ }
  }
  if (typeof ResizeObserver !== 'undefined') {
    let lastW = container.clientWidth
    let lastH = container.clientHeight
    let mmTimer = null
    const ro = new ResizeObserver(() => {
      if (mmTimer) clearTimeout(mmTimer)
      mmTimer = setTimeout(() => {
        if (!articleTreeGraph || articleTreeGraph.get('destroyed')) return
        const w = container.clientWidth
        const h = container.clientHeight
        if (w > 40 && h > 40 && (Math.abs(w - lastW) >= 6 || Math.abs(h - lastH) >= 6)) {
          lastW = w
          lastH = h
          articleTreeGraph.changeSize(w, h)
          articleTreeGraph.fitView(28)
        }
      }, 120)
    })
    ro.observe(container)
    window.__mmResizeObserver = ro
  }
}

function fitArticleMindMap() {
  if (articleTreeGraph) articleTreeGraph.fitView(28)
}

function exportArticleMindMapPng() {
  if (articleTreeGraph) articleTreeGraph.downloadFullImage('video-mindmap', 'image/png', { padding: [24, 24, 24, 24] })
}

async function expandVideoItem(videoId) {
  const inputEl = document.getElementById('expandPromptInput')
  const instruction = (inputEl?.value || '').trim()
  if (!instruction) { toast('请先输入你的扩展分析要求', 'err'); return }
  const enrichOnline = document.getElementById('expandEnrichCheck')?.checked !== false
  const btn = document.getElementById('btnExpandVideo')
  const busy = document.getElementById('detailBusyBanner')
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 扩展分析中...' }
  if (busy) {
    busy.textContent = '✨ 正在结合原图与你的要求进行深度扩展分析并联网检索资源（约 10～25 秒）...'
    busy.classList.remove('hidden')
  }
  try {
    const res = await api('/videos/' + encodeURIComponent(videoId) + '/expand', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction, enrichOnline }),
    })
    if (res.ok) {
      toast('扩展分析已完成并追加到章节与 Markdown！', 'ok')
      await loadOverview()
      openVideoDetail(videoId, false, 'article')
    } else {
      toast(res.error?.message || '扩展分析失败', 'err')
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '✨ 开始扩展分析' }
    if (busy) busy.classList.add('hidden')
  }
}

async function enrichVideoItem(videoId) {
  const btn = document.getElementById('btnEnrichVideo')
  const busy = document.getElementById('detailBusyBanner')
  if (btn) { btn.disabled = true; btn.textContent = '🌐 搜索中...' }
  if (busy) {
    busy.textContent = '🌐 正在联网搜索 GitHub 高星开源仓库、官方文档与实用应用/网站，请稍候（约 5～12 秒）...'
    busy.classList.remove('hidden')
  }
  try {
    const res = await api('/videos/' + encodeURIComponent(videoId) + '/enrich', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (res.ok) {
      toast(`联网扩展完成：推荐 ${res.enrichmentsCount || 0} 个资源，发现 ${res.discoveredReposCount || 0} 个 GitHub 仓库`, 'ok')
      await loadOverview()
      openVideoDetail(videoId, false, 'enrich')
    } else {
      toast(res.error?.message || '联网扩展失败', 'err')
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🌐 联网扩展推荐' }
    if (busy) busy.classList.add('hidden')
  }
}

async function saveDetailEdits(videoId) {
  const tagsRaw = document.getElementById('edTags').value
  const tags = tagsRaw.split(/[,，\s]+/).map(s => s.replace(/^#/, '').trim()).filter(Boolean)
  const keyPoints = document.getElementById('edKeyPoints').value.split('\n').map(s => s.trim()).filter(Boolean)
  const res = await api('/videos/' + encodeURIComponent(videoId), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: document.getElementById('edTitle').value.trim(),
      categoryId: document.getElementById('edCategory').value,
      tags,
      summary: document.getElementById('edSummary').value.trim(),
      keyPoints,
      userNotes: document.getElementById('edUserNotes').value,
      transcript: document.getElementById('edTranscript').value,
    }),
  })
  if (res.ok) {
    toast('笔记已保存并同步到本地 Markdown', 'ok')
    await loadOverview()
    if (state.view === 'notes') runSearch()
    openVideoDetail(videoId, false)
  } else {
    toast(res.error?.message || '保存失败', 'err')
  }
}

function openSingleVideoMindMap(videoId) {
  openVideoDetail(videoId, false, 'mindmap')
}
function closeDetail() {
  if (articleTreeGraph) {
    try { articleTreeGraph.destroy() } catch { /* ignore */ }
    articleTreeGraph = null
  }
  document.getElementById('detailBackdrop').classList.add('hidden')
}
async function toggleKeep(videoId, keep) {
  const res = await api('/videos/' + encodeURIComponent(videoId) + '/retention', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepVideo: keep }),
  })
  if (res.ok) { toast(keep ? '已设为永久保留原视频' : '已恢复默认省空间模式', 'ok'); openVideoDetail(videoId) }
}
async function reanalyzeVideo(videoId, analysisMode) {
  const b1 = document.getElementById('btnReanalyzeSame')
  const b2 = document.getElementById('btnReanalyzeSwitch')
  const busy = document.getElementById('detailBusyBanner')
  if (b1) { b1.disabled = true; b1.textContent = '⏳ 整理中...' }
  if (b2) b2.disabled = true
  if (busy) {
    busy.textContent = analysisMode === 'visual-only'
      ? '⏳ 正在按「仅画面分析」分批看图并重新整理笔记（约 15～40 秒），请稍候...'
      : '⏳ AI 正在重新整理摘要、简体润色与图文章节（约 10～25 秒），请稍候...'
    busy.classList.remove('hidden')
  }
  toast(analysisMode === 'visual-only' ? '正在按「仅画面分析」重新整理这篇笔记...' : 'AI 正在重新整理这篇笔记，请稍等 10～20 秒...', 'info')
  try {
    const res = await api('/videos/' + encodeURIComponent(videoId) + '/reanalyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(analysisMode ? { analysisMode } : {}),
    })
    if (res.ok) { toast('已重新整理完成', 'ok'); loadOverview(); runSearch(); openVideoDetail(videoId) }
    else {
      const msg = res.error?.message || '重新整理失败'
      toast(msg, 'err')
      if (res.error?.code === 'VISION_MODEL_REQUIRED' || /视觉模型不支持看图/.test(msg)) {
        closeDetail()
        openSetupWizard(2)
      }
    }
  } finally {
    if (b1) { b1.disabled = false; b1.textContent = '重新整理' }
    if (b2) b2.disabled = false
    if (busy) busy.classList.add('hidden')
  }
}
async function deleteVideoItem(videoId) {
  if (!confirm('确定要删除这条视频笔记吗？')) return
  const res = await api('/videos/' + encodeURIComponent(videoId), { method: 'DELETE' })
  if (res.ok) { closeDetail(); toast('已删除', 'ok'); loadOverview(); runSearch() }
}

