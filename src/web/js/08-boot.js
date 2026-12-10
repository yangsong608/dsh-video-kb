/* ---------- Boot ---------- */
window.addEventListener('keydown', e => {
  if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
    e.preventDefault(); document.getElementById('searchInput').focus()
  } else if (e.key === 'Escape') {
    const lb = document.getElementById('imgLightbox')
    if (lb && !lb.classList.contains('hidden')) { closeLightbox(); return }
    closeDetail(); closeSaveModal(); closeSetupWizard(); closeSynthModal(); closeChatDrawer(); closeJobsDrawer(); closeConsolidateModal(); closeWikiModal(); closeSkillModal(); closeMultiDistillModal(); closeTopicCreateModal(); closeTopicNotePicker(); closeTopicImportModal()
  } else if (e.key === 'ArrowLeft') {
    if (!document.getElementById('imgLightbox')?.classList.contains('hidden')) {
      stepLightbox(-1)
    } else if (
      !document.getElementById('detailBackdrop')?.classList.contains('hidden')
      && detailReadTab === 'article' && !detailEditMode
      && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA'
    ) {
      stepDetailChapter(-1)
    }
  } else if (e.key === 'ArrowRight') {
    if (!document.getElementById('imgLightbox')?.classList.contains('hidden')) {
      stepLightbox(1)
    } else if (
      !document.getElementById('detailBackdrop')?.classList.contains('hidden')
      && detailReadTab === 'article' && !detailEditMode
      && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA'
    ) {
      stepDetailChapter(1)
    }
  }
})

;(function initDropZone() {
  const dz = document.getElementById('uploadDropZone')
  if (dz) {
    dz.addEventListener('dragover', e => { e.preventDefault(); dz.style.borderColor = 'var(--accent)' })
    dz.addEventListener('dragleave', () => { dz.style.borderColor = 'var(--accent-line)' })
    dz.addEventListener('drop', e => {
      e.preventDefault()
      dz.style.borderColor = 'var(--accent-line)'
      if (e.dataTransfer?.files?.[0]) onPickUploadFile(e.dataTransfer.files[0])
    })
  }
  const idz = document.getElementById('imageDropZone')
  if (idz) {
    idz.addEventListener('dragover', e => { e.preventDefault(); idz.style.borderColor = 'var(--accent)' })
    idz.addEventListener('dragleave', () => { idz.style.borderColor = 'var(--accent-line)' })
    idz.addEventListener('drop', e => {
      e.preventDefault()
      idz.style.borderColor = 'var(--accent-line)'
      if (e.dataTransfer?.files?.length) onPickImages(e.dataTransfer.files)
    })
  }
  window.addEventListener('paste', e => {
    const modal = document.getElementById('saveBackdrop')
    if (!modal || modal.classList.contains('hidden')) return
    const items = Array.from(e.clipboardData?.items || [])
    const imgFiles = items.filter(it => it.type.startsWith('image/')).map(it => it.getAsFile()).filter(Boolean)
    if (imgFiles.length > 0) {
      e.preventDefault()
      setSaveMode('image')
      onPickImages(imgFiles)
      toast(`已从剪贴板粘贴 ${imgFiles.length} 张图片`, 'ok')
    }
  })
})()


;(async function boot() {
  let saved = 'auto', setupDone = false
  try {
    saved = localStorage.getItem(PALETTE_KEY) || 'auto'
    setupDone = localStorage.getItem(SETUP_DONE_KEY) === '1'
    const savedRecMin = localStorage.getItem('dsh_vkb_rec_min')
    if (savedRecMin && document.getElementById('sRecordMin')) {
      document.getElementById('sRecordMin').value = savedRecMin
    }
  } catch { /* ignore */ }
  setPalette(saved)
  initHostThemeBridge()
  initKgInspectorResizer()
  initWsSideResizers()
  await loadOverview()
  if (!setupDone) {
    document.getElementById('welcomeStrip').classList.remove('hidden')
  } else {
    document.getElementById('setupStatusText').textContent = '配置与设置'
  }
  refreshWizardDoctor()
  loadModelCatalog()
  switchView('notes')
  pollJobs()
})()
