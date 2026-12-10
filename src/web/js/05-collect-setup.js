/* ---------- Simple Save Video Modal ---------- */
let pickedUploadFile = null
function onPickUploadFile(file) {
  if (!file) return
  pickedUploadFile = file
  const mb = (file.size / (1024 * 1024)).toFixed(1)
  document.getElementById('uFileLabel').textContent = `已选择：${file.name} (${mb} MB)`
  const titleEl = document.getElementById('uUploadTitle')
  if (!titleEl.value.trim()) {
    titleEl.value = file.name.replace(/\.[^.]+$/, '')
  }
}

let pickedImages = [] // Array<{ filename, mimeType, dataBase64 }>

function setImagePromptHint(text) {
  const el = document.getElementById('uImagePrompt')
  if (el) el.value = text
}

function renderPickedImageThumbs() {
  const box = document.getElementById('uImageThumbs')
  const lbl = document.getElementById('uImageLabel')
  if (lbl) {
    lbl.textContent = pickedImages.length
      ? `已选 ${pickedImages.length} 张图片（可继续添加或按 Cmd/Ctrl+V 粘贴）`
      : '支持 PNG / JPG / WebP / GIF（单次最多 20 张、总计 ≤ 50MB）'
  }
  if (!box) return
  box.innerHTML = pickedImages.map((img, idx) => `
    <div style="position:relative;width:78px;height:78px;border-radius:8px;overflow:hidden;border:1px solid var(--line);background:var(--panel-2);">
      <img src="data:${escHtml(img.mimeType)};base64,${img.dataBase64}" style="width:100%;height:100%;object-fit:cover;display:block;" />
      <button onclick="removePickedImage(${idx})" style="position:absolute;top:2px;right:2px;width:18px;height:18px;border-radius:999px;border:0;background:rgba(0,0,0,0.75);color:#fff;font-size:11px;cursor:pointer;line-height:1;">×</button>
    </div>
  `).join('')
}

function removePickedImage(idx) {
  pickedImages.splice(idx, 1)
  renderPickedImageThumbs()
}

async function onPickImages(fileList) {
  const files = Array.from(fileList || []).filter(f => /^image\//i.test(f.type))
  for (const f of files) {
    if (pickedImages.length >= 20) { toast('单次最多选择 20 张图片', 'err'); break }
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result || ''))
      reader.onerror = reject
      reader.readAsDataURL(f)
    })
    const b64 = dataUrl.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
    pickedImages.push({
      filename: f.name || `paste-${Date.now()}.png`,
      mimeType: f.type || 'image/png',
      dataBase64: b64,
    })
  }
  renderPickedImageThumbs()
}

function openSaveModal() { document.getElementById('saveBackdrop').classList.remove('hidden') }
function closeSaveModal() { document.getElementById('saveBackdrop').classList.add('hidden') }
function setSaveMode(mode) {
  state.saveMode = mode
  document.getElementById('saveModeUrlBtn').classList.toggle('active', mode === 'url')
  document.getElementById('saveModeUploadBtn').classList.toggle('active', mode === 'upload')
  document.getElementById('saveModeImageBtn').classList.toggle('active', mode === 'image')
  document.getElementById('saveModeTextBtn').classList.toggle('active', mode === 'text')
  document.getElementById('saveFormUrl').classList.toggle('hidden', mode !== 'url')
  document.getElementById('saveFormUpload').classList.toggle('hidden', mode !== 'upload')
  document.getElementById('saveFormImage').classList.toggle('hidden', mode !== 'image')
  document.getElementById('saveFormText').classList.toggle('hidden', mode !== 'text')
}

function uploadFileWithProgress(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url, true)
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.upload.onprogress = e => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100))
    }
    xhr.onload = () => {
      try {
        const json = JSON.parse(xhr.responseText || '{}')
        if (xhr.status >= 200 && xhr.status < 300 && json.ok) resolve(json)
        else reject(new Error(json.error?.message || `上传失败 (${xhr.status})`))
      } catch {
        reject(new Error(`上传失败 (${xhr.status})`))
      }
    }
    xhr.onerror = () => reject(new Error('网络中断，上传失败'))
    xhr.send(file)
  })
}

async function submitSaveVideo() {
  const btn = document.getElementById('saveSubmitBtn')
  btn.disabled = true; btn.textContent = state.saveMode === 'upload' ? '上传中...' : '整理中...'
  const distillSkill = document.getElementById('sDistillSkill')?.checked === true
  const distillSkillPrompt = document.getElementById('sDistillSkillPrompt')?.value.trim() || undefined
  try {
    if (state.saveMode === 'image') {
      if (!pickedImages.length) throw new Error('请先选择、拖入或按 Cmd/Ctrl+V 粘贴至少 1 张图片')
      const res = await api('/jobs/upload-images', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          images: pickedImages,
          title: document.getElementById('uImageTitle')?.value.trim() || undefined,
          prompt: document.getElementById('uImagePrompt')?.value.trim() || undefined,
          splitPerImage: document.getElementById('uImageSplit')?.checked === true,
          distillSkill,
          distillSkillPrompt,
        }),
      })
      if (!res.ok) throw new Error(res.error?.message || '上传图片分析失败')
      pickedImages = []
      document.getElementById('uImageInput').value = ''
      document.getElementById('uImageTitle').value = ''
      document.getElementById('uImagePrompt').value = ''
      renderPickedImageThumbs()
      toast(`已上传 ${res.imageCount} 张图片，正在后台视觉解析${distillSkill ? '并蒸馏 Skill' : '并提取资源'}！`, 'ok')
      startJobPolling()
    } else if (state.saveMode === 'upload') {
      if (!pickedUploadFile) throw new Error('请先选择一个本地视频文件')
      const params = new URLSearchParams({
        filename: pickedUploadFile.name,
        keepVideo: document.getElementById('uUploadKeep').checked ? '1' : '0',
        analysisMode: document.getElementById('uAnalysisMode')?.value || 'audio-visual',
        distillSkill: distillSkill ? '1' : '0',
      })
      if (distillSkillPrompt) params.set('distillSkillPrompt', distillSkillPrompt)
      const title = document.getElementById('uUploadTitle').value.trim()
      const accountName = document.getElementById('uUploadAccount').value.trim()
      if (title) params.set('title', title)
      if (accountName) params.set('accountName', accountName)

      const wrap = document.getElementById('uploadProgressWrap')
      const bar = document.getElementById('uploadProgressBar')
      const txt = document.getElementById('uploadProgressText')
      wrap.classList.remove('hidden')
      bar.style.width = '0%'
      txt.textContent = '上传中 0%'

      await uploadFileWithProgress(API + '/jobs/upload?' + params.toString(), pickedUploadFile, pct => {
        bar.style.width = pct + '%'
        txt.textContent = `上传中 ${pct}%`
      })
      pickedUploadFile = null
      document.getElementById('uFileInput').value = ''
      document.getElementById('uFileLabel').textContent = '支持 MP4 / MOV / MKV / WebM（最大 2GB，最长支持 1 小时）'
      document.getElementById('uUploadTitle').value = ''
      wrap.classList.add('hidden')
      toast(`视频已上传！正在后台整理知识库${distillSkill ? '并自动蒸馏 Skill' : ''}`, 'ok')
      startJobPolling()
    } else if (state.saveMode === 'url') {
      const raw = document.getElementById('sUrl').value.trim()
      if (!raw) throw new Error('请先粘贴视频链接、小红书/知乎或任意互联网网址')
      const platform = detectClientUrlPlatform(raw)
      const isWeb = platform === 'xiaohongshu' || platform === 'zhihu' || platform === 'web'
      const usePhone = document.getElementById('sUsePhone').checked
      const maxMin = Math.min(Math.max(Number(document.getElementById('sRecordMin')?.value || 10), 1), 60)
      const res = await api('/jobs/collect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform,
          mode: isWeb ? 'direct-url' : (usePhone ? 'hybrid' : 'direct-url'),
          url: raw,
          recordDurationSec: Math.round(maxMin * 60),
          autoStopOnLoop: document.getElementById('sAutoLoop')?.checked !== false,
          keepVideo: document.getElementById('sKeepVideo').checked,
          analysisMode: document.getElementById('sAnalysisMode')?.value || 'audio-visual',
          customPrompt: isWeb ? (document.getElementById('sWebPrompt')?.value.trim() || undefined) : undefined,
          analyzeImages: isWeb ? (document.getElementById('sAnalyzeImages')?.checked === true) : undefined,
          autoAnalyze: true,
          distillSkill,
          distillSkillPrompt,
        }),
      })
      if (!res.ok) throw new Error(res.error?.message || '提交后台任务失败')
      document.getElementById('sUrl').value = ''
      if (document.getElementById('sWebPrompt')) document.getElementById('sWebPrompt').value = ''
      onSaveUrlInput()
      toast(`已加入后台整理队列${distillSkill ? '（完成后自动蒸馏 Skill）' : ''}`, 'ok')
      startJobPolling()
    } else {
      const title = document.getElementById('tTitle').value.trim()
      if (!title) throw new Error('请填写笔记标题')
      const body = document.getElementById('tBody').value.trim()
      const accountName = document.getElementById('tAccount').value.trim() || '我的笔记'
      const res = await api('/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transcript: body,
          item: {
            platform: 'bilibili',
            externalVideoId: 'note-' + Date.now(),
            accountExternalId: 'note-' + accountName,
            accountName,
            title,
            description: body.slice(0, 300),
            pinnedComments: '',
            sourceUrl: 'https://note.local/' + Date.now(),
            publishedAt: new Date().toISOString().slice(0, 10),
            durationSec: 0,
            captureMode: 'direct-url',
            localVideoPath: null,
          },
        }),
      })
      if (!res.ok) throw new Error(res.error?.message || '整理失败')
      document.getElementById('tTitle').value = ''
      document.getElementById('tBody').value = ''
      toast('已整理好并加入知识库！', 'ok')
    }
    closeSaveModal()
    await loadOverview()
    switchView('notes')
  } catch (err) {
    toast(err.message || String(err), 'err')
  } finally {
    btn.disabled = false; btn.textContent = '开始整理'
  }
}

/* ---------- Beginner 4-Step Setup Wizard & DSH Model Catalog ---------- */
function openSetupWizard(step = 1) {
  document.getElementById('wizardBackdrop').classList.remove('hidden')
  setWizardStep(step)
  refreshWizardDoctor()
  loadModelCatalog()
}
function closeSetupWizard() { document.getElementById('wizardBackdrop').classList.add('hidden') }
function setWizardStep(step) {
  const s = Math.min(Math.max(step, 1), 4)
  state.wizStep = s
  document.querySelectorAll('.wiz-step').forEach(el => {
    el.classList.toggle('active', Number(el.dataset.wstep) === s)
  })
  for (const n of [1, 2, 3, 4]) {
    document.getElementById('wizStep-' + n).classList.toggle('hidden', n !== s)
  }
  document.getElementById('wizPrevBtn').style.visibility = s === 1 ? 'hidden' : 'visible'
  document.getElementById('wizNextBtn').textContent = s === 4 ? '✅ 完成配置，开始看知识' : '下一步 →'
}
async function nextWizardStep() {
  if (state.wizStep === 2) {
    await saveModelSettings(true)
  }
  if (state.wizStep < 4) { setWizardStep(state.wizStep + 1); return }
  dismissWelcome()
  closeSetupWizard()
  toast('配置已完成！以后打开直接看你的知识库即可', 'ok')
}

function encodeModelOption(sel) {
  return sel && sel.provider && sel.model ? JSON.stringify({ provider: sel.provider, model: sel.model }) : ''
}
function decodeModelOption(val) {
  if (!val) return null
  try {
    const parsed = JSON.parse(val)
    return parsed.provider && parsed.model ? { provider: parsed.provider, model: parsed.model } : null
  } catch {
    return null
  }
}

async function loadModelCatalog() {
  const banner = document.getElementById('dshModelBanner')
  const data = await api('/models')
  if (!data.ok) {
    banner.textContent = '读取 DSH 模型列表失败'
    return
  }
  const groups = data.groups || []
  const totalModels = groups.reduce((acc, g) => acc + (g.models?.length || 0), 0)
  const defLabel = data.defaultModel?.model
    ? `${data.defaultModel.provider} / ${data.defaultModel.model}`
    : 'DSH 当前默认模型'

  if (totalModels > 0) {
    banner.innerHTML = `<span class="badge green">已连接 DSH</span> 共读取到 ${groups.length} 个服务商、${totalModels} 个可用模型（当前默认：<code>${escHtml(defLabel)}</code>）`
  } else if (data.dshConnected) {
    banner.innerHTML = `<span class="badge amber">已连接 DSH</span> 暂未读取到模型列表，请先在 DSH 设置中配置好模型提供方`
  } else {
    banner.innerHTML = `<span class="badge">独立预览模式</span> 在 DSH 桌面端中打开此面板后，会自动列出你在 DSH 里配置的全部模型`
  }

  const buildOptions = (defaultText, selectedObj) => {
    const selectedVal = encodeModelOption(selectedObj)
    let html = `<option value="">${escHtml(defaultText)}</option>`
    let matched = !selectedVal
    for (const g of groups) {
      html += `<optgroup label="${escHtml(g.name || g.id)}">`
      for (const m of (g.models || [])) {
        const val = encodeModelOption({ provider: g.id, model: m.id })
        if (val === selectedVal) matched = true
        html += `<option value="${escHtml(val)}" ${val === selectedVal ? 'selected' : ''}>${escHtml(m.name || m.id)}</option>`
      }
      html += '</optgroup>'
    }
    if (selectedVal && !matched && selectedObj) {
      html += `<option value="${escHtml(selectedVal)}" selected>${escHtml(selectedObj.provider + ' / ' + selectedObj.model)}（已保存）</option>`
    }
    return html
  }

  const settings = data.settings || {}
  document.getElementById('mSummaryModel').innerHTML = buildOptions(`跟随 DSH 默认（${defLabel}）`, settings.summaryModel)
  document.getElementById('mGraphModel').innerHTML = buildOptions('和上面「视频总结模型」用同一个', settings.graphModel)
  document.getElementById('mVisionDshModel').innerHTML = buildOptions('选择支持看图的多模态模型（如 Gemini / GPT-4o / Qwen-VL）', settings.visionDshModel)
  if (settings.visionProvider) document.getElementById('mVisionProvider').value = settings.visionProvider
  document.getElementById('mVisionApiBaseUrl').value = settings.visionApiBaseUrl || ''
  document.getElementById('mVisionModel').value = settings.visionModel || ''
  document.getElementById('mVisionApiKey').value = ''
  document.getElementById('visionKeyHint').textContent = settings.hasVisionApiKey ? '（已保存 Key）' : ''
  const defMode = settings.defaultAnalysisMode || 'audio-visual'
  document.getElementById('mDefaultAnalysisMode').value = defMode
  document.getElementById('mVisualMaxKeyframes').value = String(settings.visualMaxKeyframes || 24)
  if (document.getElementById('sAnalysisMode')) document.getElementById('sAnalysisMode').value = defMode
  if (document.getElementById('uAnalysisMode')) document.getElementById('uAnalysisMode').value = defMode
  if (settings.asrProvider) document.getElementById('mAsrProvider').value = settings.asrProvider
  document.getElementById('mAsrModelLocal').value = settings.asrModel || 'small'
  document.getElementById('mAsrCommand').value = settings.asrCommand || ''
  document.getElementById('mAsrApiBaseUrl').value = settings.asrApiBaseUrl || 'https://api.openai.com/v1'
  document.getElementById('mAsrModelCloud').value = settings.asrModel || 'whisper-1'
  document.getElementById('mAsrApiKey').value = ''
  document.getElementById('asrKeyHint').textContent = settings.hasAsrApiKey ? '（已保存 Key）' : ''

  if (settings.embeddingProvider) document.getElementById('mEmbeddingProvider').value = settings.embeddingProvider
  document.getElementById('mEmbOllamaUrl').value = settings.embeddingApiBaseUrl || 'http://127.0.0.1:11434/v1'
  document.getElementById('mEmbOllamaModel').value = settings.embeddingModel || 'nomic-embed-text'
  document.getElementById('mEmbCloudUrl').value = settings.embeddingApiBaseUrl || 'https://api.openai.com/v1'
  document.getElementById('mEmbCloudModel').value = settings.embeddingModel || 'text-embedding-3-small'
  document.getElementById('mEmbApiKey').value = ''
  document.getElementById('embKeyHint').textContent = settings.hasEmbeddingApiKey ? '（已保存 Key）' : ''

  document.getElementById('mGithubEnrich').checked = settings.githubEnrichOnline !== false
  document.getElementById('mGithubToken').value = ''
  document.getElementById('ghKeyHint').textContent = settings.hasGithubToken ? '（已保存 Token）' : ''
  if (document.getElementById('mXhsCookie')) document.getElementById('mXhsCookie').value = ''
  if (document.getElementById('xhsCookieHint')) document.getElementById('xhsCookieHint').textContent = settings.hasXiaohongshuCookie ? '（已保存 Cookie）' : ''
  if (document.getElementById('mZhihuCookie')) document.getElementById('mZhihuCookie').value = ''
  if (document.getElementById('zhihuCookieHint')) document.getElementById('zhihuCookieHint').textContent = settings.hasZhihuCookie ? '（已保存 Cookie）' : ''
  if (document.getElementById('mJinaApiKey')) document.getElementById('mJinaApiKey').value = ''
  if (document.getElementById('jinaKeyHint')) document.getElementById('jinaKeyHint').textContent = settings.hasJinaApiKey ? '（已保存 Key）' : ''
  syncProviderSubForms()
}

function detectClientUrlPlatform(raw) {
  const s = String(raw || '')
  if (/douyin\.com|iesdouyin\.com/i.test(s)) return 'douyin'
  if (/bilibili\.com|b23\.tv/i.test(s)) return 'bilibili'
  if (/xiaohongshu\.com|xhslink\.com/i.test(s)) return 'xiaohongshu'
  if (/zhihu\.com|zhuanlan\.zhihu\.com/i.test(s)) return 'zhihu'
  if (/https?:\/\//i.test(s)) return 'web'
  return 'douyin'
}

function onSaveUrlInput() {
  const raw = document.getElementById('sUrl')?.value.trim() || ''
  const hint = document.getElementById('sUrlPlatformHint')
  const webOpts = document.getElementById('sWebOpts')
  const vidOpts = document.getElementById('sVideoOpts')
  if (!raw) {
    if (hint) hint.textContent = '自动识别平台'
    webOpts?.classList.add('hidden')
    vidOpts?.classList.remove('hidden')
    return
  }
  const p = detectClientUrlPlatform(raw)
  const labels = {
    douyin: '🎬 识别为：抖音视频',
    bilibili: '🎬 识别为：B站视频',
    xiaohongshu: '📕 识别为：小红书笔记',
    zhihu: '📘 识别为：知乎专栏/回答',
    web: '🌐 识别为：互联网网页',
  }
  if (hint) hint.textContent = labels[p] || '自动识别平台'
  const isWeb = p === 'xiaohongshu' || p === 'zhihu' || p === 'web'
  webOpts?.classList.toggle('hidden', !isWeb)
  vidOpts?.classList.toggle('hidden', isWeb)
}

function fillDockerAsrPreset() {
  document.getElementById('mAsrApiBaseUrl').value = 'http://127.0.0.1:8000/v1'
  document.getElementById('mAsrModelCloud').value = 'Systran/faster-whisper-small'
  document.getElementById('mAsrApiKey').value = ''
  toast('已填入本机 Docker 默认参数（Linux 请把 127.0.0.1 改为服务器 IP），点保存即生效', 'ok')
}

function syncProviderSubForms() {
  const asr = document.getElementById('mAsrProvider').value
  document.getElementById('asrLocalFields').classList.toggle('hidden', asr !== 'local-whisper' && asr !== 'local-funasr')
  document.getElementById('asrCloudFields').classList.toggle('hidden', asr !== 'cloud-openai')

  const emb = document.getElementById('mEmbeddingProvider').value
  document.getElementById('embOllamaFields').classList.toggle('hidden', emb !== 'ollama')
  document.getElementById('embCloudFields').classList.toggle('hidden', emb !== 'openai-compatible')

  const vis = document.getElementById('mVisionProvider')?.value || 'follow-llm'
  document.getElementById('visionDshFields')?.classList.toggle('hidden', vis !== 'dsh')
  document.getElementById('visionCustomFields')?.classList.toggle('hidden', vis !== 'openai-compatible' && vis !== 'ollama')
}

async function saveModelSettings(silent = false) {
  const asrProvider = document.getElementById('mAsrProvider').value
  const embeddingProvider = document.getElementById('mEmbeddingProvider').value
  const payload = {
    summaryModel: decodeModelOption(document.getElementById('mSummaryModel').value),
    graphModel: decodeModelOption(document.getElementById('mGraphModel').value),
    visionProvider: document.getElementById('mVisionProvider')?.value || 'follow-llm',
    visionDshModel: decodeModelOption(document.getElementById('mVisionDshModel')?.value || ''),
    visionModel: document.getElementById('mVisionModel')?.value.trim() || '',
    visionApiBaseUrl: document.getElementById('mVisionApiBaseUrl')?.value.trim() || '',
    visionApiKey: document.getElementById('mVisionApiKey')?.value.trim() || '',
    defaultAnalysisMode: document.getElementById('mDefaultAnalysisMode')?.value || 'audio-visual',
    visualMaxKeyframes: Math.min(Math.max(Number(document.getElementById('mVisualMaxKeyframes')?.value || 24), 4), 48),
    asrProvider,
    asrModel: asrProvider === 'cloud-openai'
      ? document.getElementById('mAsrModelCloud').value.trim()
      : document.getElementById('mAsrModelLocal').value.trim(),
    asrCommand: document.getElementById('mAsrCommand').value.trim(),
    asrApiBaseUrl: document.getElementById('mAsrApiBaseUrl').value.trim(),
    asrApiKey: document.getElementById('mAsrApiKey').value.trim(),
    embeddingProvider,
    embeddingModel: embeddingProvider === 'ollama'
      ? document.getElementById('mEmbOllamaModel').value.trim()
      : document.getElementById('mEmbCloudModel').value.trim(),
    embeddingApiBaseUrl: embeddingProvider === 'ollama'
      ? document.getElementById('mEmbOllamaUrl').value.trim()
      : document.getElementById('mEmbCloudUrl').value.trim(),
    embeddingApiKey: document.getElementById('mEmbApiKey').value.trim(),
    githubEnrichOnline: document.getElementById('mGithubEnrich').checked,
    githubToken: document.getElementById('mGithubToken').value.trim(),
    ...(document.getElementById('mXhsCookie')?.value.trim() ? { xiaohongshuCookie: document.getElementById('mXhsCookie').value.trim() } : {}),
    ...(document.getElementById('mZhihuCookie')?.value.trim() ? { zhihuCookie: document.getElementById('mZhihuCookie').value.trim() } : {}),
    ...(document.getElementById('mJinaApiKey')?.value.trim() ? { jinaApiKey: document.getElementById('mJinaApiKey').value.trim() } : {}),
  }
  const res = await api('/settings/models', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (res.ok) {
    document.getElementById('modelSaveHint').textContent = '✅ 已保存并立即生效'
    if (res.settings?.hasAsrApiKey) document.getElementById('asrKeyHint').textContent = '（已保存 Key）'
    if (res.settings?.hasEmbeddingApiKey) document.getElementById('embKeyHint').textContent = '（已保存 Key）'
    if (res.settings?.hasGithubToken) document.getElementById('ghKeyHint').textContent = '（已保存 Token）'
    if (res.settings?.hasVisionApiKey) document.getElementById('visionKeyHint').textContent = '（已保存 Key）'
    if (res.settings?.hasXiaohongshuCookie && document.getElementById('xhsCookieHint')) document.getElementById('xhsCookieHint').textContent = '（已保存 Cookie）'
    if (res.settings?.hasZhihuCookie && document.getElementById('zhihuCookieHint')) document.getElementById('zhihuCookieHint').textContent = '（已保存 Cookie）'
    if (res.settings?.hasJinaApiKey && document.getElementById('jinaKeyHint')) document.getElementById('jinaKeyHint').textContent = '（已保存 Key）'
    if (res.settings?.defaultAnalysisMode) {
      if (document.getElementById('sAnalysisMode')) document.getElementById('sAnalysisMode').value = res.settings.defaultAnalysisMode
      if (document.getElementById('uAnalysisMode')) document.getElementById('uAnalysisMode').value = res.settings.defaultAnalysisMode
    }
    if (!silent) toast('各环节模型与服务配置已保存并立即生效', 'ok')
  } else if (!silent) {
    toast('保存模型设置失败', 'err')
  }
}
function dismissWelcome() {
  try { localStorage.setItem(SETUP_DONE_KEY, '1') } catch { /* ignore */ }
  document.getElementById('welcomeStrip').classList.add('hidden')
  document.getElementById('setupStatusText').textContent = '配置与设置'
}

async function refreshWizardDoctor() {
  const res = await api('/doctor')
  state.doctor = res
  const bins = res.binaries || {}
  const ytOk = Boolean(bins.ytDlp?.available)
  const ffOk = Boolean(bins.ffmpeg?.available)
  const allCoreOk = ytOk && ffOk

  document.getElementById('setupDot').classList.toggle('warn', !allCoreOk)
  document.getElementById('wizCheckCore').innerHTML = `
    <div class="kv-row">
      <div><strong>1. 视频链接解析器</strong> <span class="meta" style="display:inline;">(yt-dlp)</span></div>
      <span class="badge ${ytOk ? 'green' : 'amber'}">${ytOk ? '✅ 已就绪' : '⚠️ 未安装'}</span>
    </div>
    <div class="kv-row">
      <div><strong>2. 音视频截图工具</strong> <span class="meta" style="display:inline;">(ffmpeg)</span></div>
      <span class="badge ${ffOk ? 'green' : 'amber'}">${ffOk ? '✅ 已就绪' : '⚠️ 未安装'}</span>
    </div>
    ${allCoreOk ? '<div style="color:var(--green);font-size:12.5px;font-weight:600;margin-top:4px;">太棒了！你的电脑已经全部就绪，直接点「下一步」即可。</div>' : ''}
  `
  const missing = [!ytOk && 'yt-dlp', !ffOk && 'ffmpeg'].filter(Boolean)
  const guide = document.getElementById('wizInstallGuide')
  guide.classList.toggle('hidden', allCoreOk)
  if (missing.length) {
    document.getElementById('wizInstallCmd').textContent = `brew install ${missing.join(' ')}`
  }

  const adbOk = Boolean(bins.adb?.available)
  const scrcpyOk = Boolean(bins.scrcpy?.available)
  const devCount = (res.androidDevices || []).length
  document.getElementById('wizPhoneStatus').innerHTML = `
    当前状态：连接工具 ${adbOk && scrcpyOk ? '✅ 已装好（无需再安装）' : '未安装（不用手机可忽略）'} · 在线安卓设备 ${devCount} 台
  `
  const phoneInstallBox = document.getElementById('wizPhoneInstallBox')
  if (phoneInstallBox) phoneInstallBox.classList.toggle('hidden', adbOk && scrcpyOk)
  const vaultInput = document.getElementById('wizVaultInput')
  if (vaultInput) vaultInput.value = res.paths?.vaultRoot || '~/.dsh/video-kb/vault'

  const cats = state.overview?.categories || []
  document.getElementById('wizCategoryKeep').innerHTML = cats.map(c => `
    <div class="kv-row">
      <span>${escHtml(c.name)}</span>
      <button class="btn sm ${c.keepVideoByDefault ? 'soft' : ''}" onclick="toggleCategoryKeep(${escJs(c.id)}, ${!c.keepVideoByDefault})">
        ${c.keepVideoByDefault ? '★ 永久保留视频' : '整理完自动删视频'}
      </button>
    </div>
  `).join('')
}

async function saveVaultPath() {
  const val = document.getElementById('wizVaultInput').value.trim()
  if (!val) { toast('请输入有效的文件夹路径', 'err'); return }
  const res = await api('/settings/storage', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ vaultRoot: val, syncNow: true }),
  })
  if (res.ok) {
    document.getElementById('wizVaultInput').value = res.storage.vaultRoot
    toast(`知识目录已更新，并同步了 ${res.synced?.writtenFiles?.length ?? 0} 篇笔记`, 'ok')
  } else {
    toast(res.error?.message || '保存目录失败', 'err')
  }
}

async function toggleCategoryKeep(categoryId, keep) {
  const res = await api('/categories/' + encodeURIComponent(categoryId) + '/retention', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepVideoByDefault: keep }),
  })
  if (res.ok) { await loadOverview(); refreshWizardDoctor(); toast('已更新保存规则', 'ok') }
}

async function syncMarkdown() {
  const res = await api('/sync-markdown', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  if (res.ok) toast(`已同步 ${res.result?.writtenFiles?.length ?? 0} 篇笔记到 Obsidian 文件夹`, 'ok')
  else toast('同步失败', 'err')
}

async function clearStorage(scope) {
  const msg = scope === 'all-data'
    ? '⚠️ 确定要清空【全部知识库数据、图谱、笔记目录和视频缓存】吗？\n（你的 AI 模型设置和自定义目录路径会保留，建议先点击「导出备份」）'
    : '确定仅清空当前知识目录里的笔记子文件夹（videos/accounts/entities/topics/exports）吗？\n数据库数据会保留，随时可点击「同步到 Obsidian」重新生成。'
  if (!confirm(msg)) return
  const res = await api('/storage/clear', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope }),
  })
  if (res.ok) {
    toast(scope === 'all-data' ? '已清空全部知识库与缓存（模型配置已保留）' : '已清空知识笔记目录', 'ok')
    await loadOverview()
    if (state.view === 'notes') runSearch()
    if (state.view === 'projects') { await loadEntities(); reloadGraph() }
  } else {
    toast(res.error?.message || '清理失败', 'err')
  }
}

async function sweepRetention() {
  const res = await api('/retention/sweep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  if (res.ok) {
    const deleted = (res.results || []).filter(r => r.action === 'deleted').length
    toast(`已清理 ${deleted} 个临时视频文件`, 'ok')
  }
}

async function seedDemoData() {
  toast('正在生成 2 篇示例笔记...', 'info')
  const demos = [
    {
      transcript: '第1集入门教程：今天演示如何在安卓手机部署 https://github.com/droidrun/mobilerun 通过 ADB 实现 AI 自动操作手机，包含安装配置步骤。',
      item: {
        platform: 'douyin', externalVideoId: 'demo-droidrun-p1', accountExternalId: 'demo-li', accountName: '隶先生数智视界',
        title: 'AI 控手机实战第1集：DroidRun 安装与入门配置',
        description: '开源项目地址 https://github.com/droidrun/mobilerun', pinnedComments: '',
        sourceUrl: 'https://www.douyin.com/video/demo-droidrun-p1', publishedAt: new Date().toISOString().slice(0, 10),
        durationSec: 185, captureMode: 'direct-url', localVideoPath: null,
      },
    },
    {
      transcript: '第2集源码架构解析与对比评测：深度拆解 https://github.com/droidrun/mobilerun 原理，并与 https://github.com/Genymobile/scrcpy 延迟做对比。',
      item: {
        platform: 'bilibili', externalVideoId: 'demo-droidrun-p2', accountExternalId: 'demo-geek', accountName: '极客架构师',
        title: 'DroidRun 原理拆解与 scrcpy 性能对比（第2集）',
        description: '项目对比 https://github.com/droidrun/mobilerun vs https://github.com/Genymobile/scrcpy', pinnedComments: '',
        sourceUrl: 'https://www.bilibili.com/video/BV1DemoDroid2', publishedAt: new Date().toISOString().slice(0, 10),
        durationSec: 420, captureMode: 'direct-url', localVideoPath: null,
      },
    },
  ]
  for (const payload of demos) {
    const res = await api('/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
    if (!res.ok) { toast('生成示例失败', 'err'); return }
  }
  await loadOverview()
  switchView('notes')
  toast('已生成 2 篇示例笔记，点开卡片即可阅读！', 'ok')
}

let jobPollTimer = null
let latestJobs = []
let jobsFilter = 'all'
const notifiedJobs = new Set()

function openJobsDrawer(filter = 'all') {
  jobsFilter = filter
  document.querySelectorAll('#jobsFilterSeg .seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.jf === jobsFilter)
  })
  document.getElementById('jobsBackdrop').classList.remove('hidden')
  renderJobsDrawer()
  pollJobs()
}
function closeJobsDrawer() {
  document.getElementById('jobsBackdrop').classList.add('hidden')
}
function setJobsFilter(f) {
  jobsFilter = f
  document.querySelectorAll('#jobsFilterSeg .seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.jf === f)
  })
  renderJobsDrawer()
}

function renderJobsDrawer() {
  const box = document.getElementById('jobsDrawerBody')
  if (!box) return
  const filtered = latestJobs.filter(j => {
    if (jobsFilter === 'error') return j.status === 'error'
    if (jobsFilter === 'active') return j.status === 'running' || j.status === 'queued'
    if (jobsFilter === 'done') return j.status === 'done'
    return true
  })
  if (!filtered.length) {
    box.innerHTML = `<div class="meta" style="padding:24px;text-align:center;">当前分类下暂无任务记录</div>`
    return
  }
  box.innerHTML = filtered.map(j => {
    const badgeCls = j.status === 'done' ? 'green' : j.status === 'error' ? 'amber' : 'accent'
    const statusText = j.status === 'done' ? '✅ 已完成' : j.status === 'error' ? '❌ 失败' : j.status === 'running' ? '▶ 运行中' : '🕒 排队中'
    const modeText = j.analysisMode === 'visual-only' ? '🎬 仅画面' : j.analysisMode === 'auto' ? '✨ 智能' : '🎙️ 音画'
    const ts = (j.finishedAt || j.startedAt || '').replace('T', ' ').slice(0, 19)
    return `
      <div class="check-card" style="gap:8px;${j.status === 'error' ? 'border-color:color-mix(in srgb,var(--red) 45%,var(--line));' : ''}">
        <div class="row" style="gap:8px;flex-wrap:wrap;">
          <strong style="font-size:13px;word-break:break-all;">${escHtml(j.videoTitle || j.label)}</strong>
          <span class="badge ${badgeCls}">${statusText}</span>
        </div>
        <div class="meta" style="gap:8px;flex-wrap:wrap;">
          <span>平台：${escHtml(j.platform)}</span>
          <span>模式：${modeText}</span>
          <span>状态：${escHtml(j.stage || '')}</span>
          ${ts ? `<span>时间：${escHtml(ts)}</span>` : ''}
        </div>
        ${j.error ? `<div style="font-size:12px;color:var(--red);background:color-mix(in srgb,var(--red) 10%,var(--panel));border:1px solid color-mix(in srgb,var(--red) 30%,var(--line));border-radius:7px;padding:8px 10px;line-height:1.55;word-break:break-word;">${escHtml(j.error)}</div>` : ''}
        ${(j.status === 'error' || j.status === 'done') ? `
          <div class="row" style="justify-content:flex-end;gap:6px;flex-wrap:wrap;margin-top:2px;">
            ${j.status === 'error' && j.retryable ? `<button class="btn sm primary" onclick="retryJobItem(${escJs(j.id)})">🔄 重试</button>` : ''}
            ${j.status === 'error' && j.retryable && j.analysisMode !== 'visual-only' ? `<button class="btn sm soft" onclick="retryJobItem(${escJs(j.id)}, 'visual-only')">🎬 改用仅画面重试</button>` : ''}
            <button class="btn sm danger" onclick="deleteJobItem(${escJs(j.id)})">删除记录</button>
          </div>
        ` : ''}
      </div>
    `
  }).join('')
}

async function retryJobItem(jobId, analysisMode) {
  const res = await api('/jobs/' + encodeURIComponent(jobId) + '/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(analysisMode ? { analysisMode } : {}),
  })
  if (res.ok) {
    toast('已重新加入后台队列', 'ok')
    startJobPolling()
  } else {
    toast(res.error?.message || '重试失败', 'err')
  }
}

async function deleteJobItem(jobId) {
  const res = await api('/jobs/' + encodeURIComponent(jobId), { method: 'DELETE' })
  if (res.ok) {
    toast('已移除该条日志', 'ok')
    pollJobs()
  } else {
    toast(res.error?.message || '删除失败', 'err')
  }
}

async function clearFinishedJobs() {
  const res = await api('/jobs/clear-finished', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  if (res.ok) {
    toast(`已清理 ${res.removed || 0} 条已完成记录（失败记录已保留）`, 'ok')
    pollJobs()
  }
}

function startJobPolling() {
  if (jobPollTimer) return
  pollJobs()
  jobPollTimer = setInterval(pollJobs, 3000)
}

async function pollJobs() {
  const data = await api('/jobs')
  if (!data.ok) return
  const jobs = data.jobs || []
  latestJobs = jobs
  const active = jobs.filter(j => j.status === 'running' || j.status === 'queued')
  const running = active.filter(j => j.status === 'running')
  const queued = active.filter(j => j.status === 'queued')
  const failed = jobs.filter(j => j.status === 'error')
  const strip = document.getElementById('jobsStrip')

  const failedBadge = document.getElementById('failedJobsBadge')
  if (failedBadge) {
    failedBadge.textContent = String(failed.length)
    failedBadge.classList.toggle('hidden', failed.length === 0)
  }

  for (const j of jobs) {
    if ((j.status === 'done' || j.status === 'error') && !notifiedJobs.has(j.id)) {
      notifiedJobs.add(j.id)
      if (j.status === 'done') {
        toast(`后台整理完成：${j.videoTitle || j.label}`, 'ok')
        loadOverview()
        if (state.view === 'notes') runSearch()
      } else if (j.status === 'error') {
        const errMsg = j.error || '未知错误'
        toast(`后台整理失败（可在「📋 任务日志」重试）：${errMsg}`, 'err')
        if (/视觉模型不支持看图|VISION_MODEL_REQUIRED/.test(errMsg)) {
          openSetupWizard(2)
        }
      }
    }
  }

  if (active.length > 0) {
    strip.classList.remove('hidden')
    strip.innerHTML = `
      <div>
        <strong>⏳ 后台串行队列：正在处理 ${running.length} 个${queued.length ? ` · 排队中 ${queued.length} 个` : ''}${failed.length ? ` · ❌ 失败 ${failed.length} 个` : ''}</strong><br />
        <span>${active.map(j => (j.status === 'running' ? '▶ ' : '🕒 ') + escHtml(j.label)).join('  |  ')}</span>
      </div>
      <div class="row" style="gap:6px;">
        ${failed.length ? `<button class="btn sm" onclick="openJobsDrawer('error')">查看失败 (${failed.length})</button>` : ''}
        <span class="badge accent">自动顺序执行</span>
      </div>
    `
  } else if (failed.length > 0) {
    strip.classList.remove('hidden')
    strip.innerHTML = `
      <div>
        <strong style="color:var(--red);">❌ 有 ${failed.length} 个任务执行失败</strong><br />
        <span>最近失败：${escHtml(failed[0].label)} — ${escHtml((failed[0].error || '').slice(0, 120))}</span>
      </div>
      <div class="row" style="gap:6px;">
        <button class="btn sm primary" onclick="openJobsDrawer('error')">查看日志与重试</button>
      </div>
    `
    if (jobPollTimer) {
      clearInterval(jobPollTimer)
      jobPollTimer = null
    }
  } else {
    strip.classList.add('hidden')
    if (jobPollTimer) {
      clearInterval(jobPollTimer)
      jobPollTimer = null
    }
  }

  if (!document.getElementById('jobsBackdrop')?.classList.contains('hidden')) {
    renderJobsDrawer()
  }
}

async function createTopicPrompt() {
  const name = prompt('请输入新专题名称（例如：AI多智能体实战、ComfyUI工作流）：')
  if (!name || !name.trim()) return
  const res = await api('/topics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: name.trim() }),
  })
  if (res.ok) {
    toast(`专题「${res.topic.name}」已创建`, 'ok')
    loadOverview()
  } else {
    toast(res.error?.message || '创建专题失败', 'err')
  }
}

async function toggleVideoTopic(videoId, topicId, add) {
  const res = add
    ? await api('/topics/' + encodeURIComponent(topicId) + '/videos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId }),
      })
    : await api('/topics/' + encodeURIComponent(topicId) + '/videos/' + encodeURIComponent(videoId), {
        method: 'DELETE',
      })
  if (res.ok) {
    toast(add ? '已加入该专题' : '已移出该专题', 'ok')
    await loadOverview()
    openVideoDetail(videoId)
  }
}

async function openSynthModal() {
  document.getElementById('synthBackdrop').classList.remove('hidden')
  document.getElementById('synthResultBox').classList.add('hidden')
  if (!state.overview) await loadOverview()
  if (!state.entities.length) await loadEntities()

  const fill = (id, list, labelFn, defaultText, curVal) => {
    document.getElementById(id).innerHTML = `<option value="">${escHtml(defaultText)}</option>` +
      (list || []).map(item => `<option value="${escHtml(item.id ?? item.name)}" ${(item.id ?? item.name) === curVal ? 'selected' : ''}>${escHtml(labelFn(item))}</option>`).join('')
  }
  fill('syTopic', state.overview?.topics, t => `${t.name} (${t.videoCount || 0}篇)`, '不限专题', state.topicId)
  fill('syCategory', state.overview?.categories, c => `${c.name} (${c.videoCount || 0}篇)`, '不限领域分类', state.categoryId)
  fill('syAccount', state.overview?.accounts, a => `${a.name} (${a.videoCount || 0}篇)`, '不限博主账号', state.accountId)
  fill('syTag', (state.overview?.tags || []).map(t => ({ id: t.name, name: t.name, count: t.count })), t => `#${t.name} (${t.count || 0})`, '不限标签', state.tag)
  fill('syEntity', state.entities, e => `${e.name} (${e.videoCount || 0}篇)`, '不限项目/实体', state.entityId)
}

function closeSynthModal() {
  document.getElementById('synthBackdrop').classList.add('hidden')
}

async function runSynthesize() {
  const formats = [
    document.getElementById('syFmtMd').checked && 'markdown',
    document.getElementById('syFmtPdf').checked && 'pdf',
    document.getElementById('syFmtPptx').checked && 'pptx',
  ].filter(Boolean)
  if (!formats.length) { toast('请至少选择一种导出格式', 'err'); return }

  const btn = document.getElementById('synthSubmitBtn')
  btn.disabled = true; btn.textContent = '正在合成生成...'
  try {
    const res = await api('/synthesize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: document.getElementById('syTitle').value.trim() || undefined,
        topicId: document.getElementById('syTopic').value || undefined,
        categoryId: document.getElementById('syCategory').value || undefined,
        accountId: document.getElementById('syAccount').value || undefined,
        tag: document.getElementById('syTag').value || undefined,
        entityId: document.getElementById('syEntity').value || undefined,
        formats,
      }),
    })
    if (!res.ok) throw new Error(res.error?.message || '生成失败')
    const r = res.result
    const box = document.getElementById('synthResultBox')
    box.classList.remove('hidden')
    box.innerHTML = `
      <div class="row">
        <strong>✅ 已合成：${escHtml(r.doc.title)}</strong>
        <span class="badge green">共整合 ${Number(r.videoCount)} 篇知识</span>
      </div>
      <div style="font-size:12.5px;color:var(--text-2);">${escHtml(r.doc.overview)}</div>
      <div class="row" style="justify-content:flex-start;flex-wrap:wrap;gap:8px;margin-top:4px;">
        ${(r.files || []).map(f => {
          const dl = API + '/exports/download?file=' + encodeURIComponent(f.filename)
          const label = f.format === 'pdf' ? '📄 下载 PDF' : f.format === 'pptx' ? '📊 下载 PPTX' : '📝 下载 Markdown'
          return `<a class="btn sm primary" href="${escHtml(dl)}" download="${escHtml(f.filename)}">${label}</a>`
        }).join('')}
      </div>
    `
    toast('讲解文档与演示文稿已生成完毕！', 'ok')
  } catch (err) {
    toast(err.message || String(err), 'err')
  } finally {
    btn.disabled = false; btn.textContent = '开始生成'
  }
}

