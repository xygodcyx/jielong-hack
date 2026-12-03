import type { DailyCheckin } from '../automation-shared.ts'
import type { Draft, Field, FormSchema, JsonObject, RecordValue, Thread, UserRecordSummary } from '../shared.ts'
import type { LocalFile } from './fields.ts'
import type { WatermarkOptions } from './watermark.ts'
import { runLabels } from '../automation-shared.ts'
import { blankValue } from '../shared.ts'
import { button, fieldLimits, fileUrl, input, renderFieldHtml, renderWatermarkControls, typeLabel } from './fields.ts'
import { $, bytes, esc, icon, readDraft, removeDraft, request, safeUrl, writeDraft } from './helpers.ts'
import { renderLightbox, renderRecordsModalBody } from './records.ts'
import { composeImage, WATERMARK_RENDER_VERSION, watermarkDefaults } from './watermark.ts'

interface RecordsModalState {
  epoch: number
  threadId: string
  records: UserRecordSummary[]
  loadingIds: Set<string>
  expandedIds: Set<string>
}

interface AutoEditorState {
  plan: JsonObject
  schema: FormSchema
  preset: Draft
  today: DailyCheckin | null
  mailConfigured: boolean
  locals: LocalFile[]
  watermark: WatermarkOptions
  savedAt: string
  saved: boolean
  selectedPreview: string | null
}

let me: any = { authenticated: false }
let threads: Thread[] = []
let view = 'tasks'
let listType = 1
let page = 1
let more = false
let busy = false
let activeFilter = 'all'
let search = ''

// 普通任务（接龙 / 签到 / 非循环打卡）与水印工作室专用状态
let schema: FormSchema | null = null
let draft: Draft = { signature: '', number: '', values: [] }
let locals: LocalFile[] = []
let watermark = watermarkDefaults()
let prepared: any = null
let submitted = false
let savedAt = ''
let selectedPreview: string | null = null

// 自动签到预设编辑器独立状态，与普通表单彻底隔离
let autoEditor: AutoEditorState | null = null
let pendingAutomatic: JsonObject | null = null

let loginEpoch = 0
let recordsEpoch = 0
let recordsModal: RecordsModalState | null = null
let saveTimer: ReturnType<typeof setTimeout>
let previewEpoch = 0
let lastPreviewUrl = ''
let taskLoadEpoch = 0
let automationReturn = new URLSearchParams(location.search).has('automation')
const app = $('#app')
const modalRoot = $('#modal-root')

function formatBeijingTime(ts: number | null | undefined) {
  if (!ts || !Number.isFinite(ts) || ts <= 0)
    return ''
  return new Date(ts).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
}

function tokenValid(auth = me) {
  if (auth?.demo)
    return true
  return !!(auth?.authenticated && (!auth.expiresAt || auth.expiresAt > Date.now()))
}

function tokenExpired(auth = me) {
  if (auth?.demo)
    return false
  return !tokenValid(auth) && !!(auth?.expired || auth?.user)
}

function activeEditor(): {
  kind: 'auto' | 'manual'
  schema: FormSchema
  draft: Draft
  locals: LocalFile[]
  watermark: WatermarkOptions
  selectedPreview: string | null
  setSelectedPreview: (id: string | null) => void
  rerender: () => void
} | null {
  if (autoEditor) {
    const current = autoEditor
    return {
      kind: 'auto',
      schema: current.schema,
      draft: current.preset,
      locals: current.locals,
      watermark: current.watermark,
      selectedPreview: current.selectedPreview,
      setSelectedPreview: (id) => { current.selectedPreview = id },
      rerender: automaticEditorPage,
    }
  }
  if (schema) {
    return {
      kind: 'manual',
      schema,
      draft,
      locals,
      watermark,
      selectedPreview,
      setSelectedPreview: (id) => { selectedPreview = id },
      rerender: editorPage,
    }
  }
  return null
}

function toast(message: string, error = false) {
  const node = document.createElement('div')
  node.className = `toast ${error ? 'error' : ''}`
  node.textContent = message
  $('#toasts').append(node)
  setTimeout(() => node.remove(), 5000)
}

function manualDraftKey() {
  return `${me.scope || 'guest'}:${schema?.thread.id}:${schema?.recordId || 0}`
}

function autoDraftKey() {
  return `${me.scope || 'guest'}:auto-preset:${autoEditor?.plan.id}`
}

function changed() {
  if (autoEditor) {
    autoEditor.saved = false
  }
  else {
    submitted = false
    prepared = null
  }
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    void saveCurrent().catch(() => toast('草稿保存失败，请保持页面打开。', true))
  }, 500)
  updateSummary()
}

async function saveCurrent() {
  const stamp = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date())
  if (autoEditor) {
    if (autoEditor.saved)
      return
    await writeDraft(autoDraftKey(), {
      preset: autoEditor.preset,
      locals: autoEditor.locals.map(({ url: _, ...f }) => f),
      watermark: autoEditor.watermark,
      schemaHash: JSON.stringify(autoEditor.schema.fields),
      revision: autoEditor.plan.revision,
      time: autoEditor.plan.time,
      recipient: autoEditor.plan.recipient,
      at: Date.now(),
    })
    autoEditor.savedAt = stamp
    const label = $('#save-state')
    if (label)
      label.textContent = `本机已暂存 ${stamp} · 请点击保存预设`
    return
  }
  if (!schema || submitted)
    return
  await writeDraft(manualDraftKey(), {
    draft,
    locals: locals.map(({ url: _, ...f }) => f),
    watermark,
    schemaHash: JSON.stringify(schema.fields),
    at: Date.now(),
  })
  savedAt = stamp
  const label = $('#save-state')
  if (label)
    label.textContent = `草稿已保存 ${stamp}`
}

function releaseUrls() {
  for (const f of locals) {
    if (f.url)
      URL.revokeObjectURL(f.url)
  }
  if (autoEditor) {
    for (const f of autoEditor.locals) {
      if (f.url)
        URL.revokeObjectURL(f.url)
    }
  }
  if (lastPreviewUrl)
    URL.revokeObjectURL(lastPreviewUrl)
  lastPreviewUrl = ''
}

function profileContent() {
  return `<span class="avatar">${esc(me.user?.name?.slice(0, 1) || '未')}</span><div><strong>${esc(me.user?.name || '尚未登录')}</strong><small>${me.demo
    ? '演示空间'
    : tokenValid()
      ? 'Token 有效'
      : tokenExpired()
        ? 'Token 已过期 · 请重新扫码'
        : '连接你的微信账号'}</small></div>`
}

function connectionStatus() {
  if (me.demo)
    return '<span class="badge demo-badge">演示模式</span>'
  if (tokenValid()) {
    const expiry = formatBeijingTime(me.expiresAt)
    return `<span class="connected" title="${esc(expiry
      ? `Token 有效期至 ${expiry}（北京时间）`
      : '微信登录凭证有效')}"><i></i> Token 有效</span>`
  }
  if (tokenExpired())
    return '<span class="connected expired" title="登录凭证已过期，请重新扫码恢复"><i></i> Token 已过期</span>'
  return '<span class="muted">本地工作台</span>'
}

function authBanner() {
  return `<div id="auth-banner" class="notice auth-banner"><span>微信登录 Token 已失效，重新扫码后状态会立即更新。${me.mail?.remembered && (!me.mail.configured || !me.mail.recipients.length)
    ? `<small class="field-tip">${!me.mail.configured
      ? '发送登录邮件需先配置 SMTP。'
      : '此账号尚未保存通知邮箱，请先扫码并设置。'}</small>`
    : ''}</span><div class="heading-actions">${button('微信扫码恢复', 'login', 'button primary')}${loginMailButton()}</div></div>`
}

function applyAuthChrome() {
  const profile = $('.profile')
  if (profile)
    profile.innerHTML = profileContent()
  const statusSlot = $('.topbar-end')?.firstElementChild
  if (statusSlot)
    statusSlot.outerHTML = connectionStatus()
  if (tokenExpired()) {
    if (!$('#auth-banner'))
      $('.topbar')?.insertAdjacentHTML('afterend', authBanner())
    else
      $('#auth-banner').outerHTML = authBanner()
  }
  else {
    $('#auth-banner')?.remove()
  }
}

function shell(content: string) {
  app.innerHTML = `<aside class="sidebar"><a class="brand" href="/" aria-label="接龙工作台首页"><span class="brand-symbol">${icon('layers')}</span><span>接龙工作台<small>JIELONG STUDIO</small></span></a>
    <div class="workspace-label">个人工作空间</div><nav aria-label="主导航">
    ${[
      ['tasks', 'grid', '我的任务'],
      ['manual', 'edit', '手动添加'],
      ['automation', 'clock', '自动签到'],
      ['studio', 'layers', '水印工作室'],
      ['history', 'file', '提交记录'],
    ].map(([id, i, label]) => button(`${icon(i)}<span>${label}</span>${id === 'studio'
      ? '<span class="tiny-tag">本地</span>'
      : ''}`, `nav-${id}`, `nav-item ${view === id
      ? 'active'
      : ''}`)).join('')}</nav>
    <div class="sidebar-bottom"><div class="local-note">${icon('shield')}<span>本机保存登录状态<small>手动提交与自动签到独立运行</small></span></div>${button(`${icon('help')} 使用说明`, 'help', 'nav-item')}
    <div class="profile">${profileContent()}</div></div></aside>
    <div class="main-shell"><header class="topbar"><div class="breadcrumb">个人空间 <span>/</span> ${view === 'studio'
      ? '水印工作室'
      : view === 'manual'
        ? schema ? '手动添加 / 编辑任务' : '手动添加'
        : view === 'automation'
          ? autoEditor ? '自动签到 / 配置预设' : '自动签到'
          : view === 'history'
            ? '提交记录'
            : schema ? '编辑任务' : '我的任务'}</div><div class="topbar-end">${connectionStatus()}<span class="top-date">${new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: 'long',
      day: 'numeric',
      weekday: 'short',
    }).format(new Date())}</span>${tokenValid() || tokenExpired()
      ? button(`${icon('logout')} ${me.demo ? '退出演示' : '退出登录'}`, 'logout', 'button logout-button', 'title="退出当前网页登录；已启用的自动签到继续运行"')
      : ''}</div></header>
    ${tokenExpired()
      ? authBanner()
      : ''}<main id="main" tabindex="-1">${content}</main><footer class="app-footer"><span>接龙工作台 · 让每一份记录井井有条</span><span>LOCAL WORKSPACE</span></footer></div>`
}

function welcome() {
  schema = null
  autoEditor = null
  shell(`<section class="page-heading"><div><div class="eyebrow">YOUR DAILY WORKSPACE</div><h1>把每一次签到，<br class="mobile-break">都安排妥当。</h1><p>连接微信，集中处理接龙、签到与独立运行的自动打卡。</p></div><span class="heading-mark">${icon('grid')}</span></section>
    <section class="welcome-grid"><div class="connect-card"><div class="section-kicker">从这里开始</div><div class="wechat-mark">${icon('wechat')}</div><h2>${tokenExpired()
      ? '重新连接你的微信账号'
      : '连接你的微信账号'}</h2><p>${tokenExpired()
      ? '当前账号的 Token 已过期，重新扫码即可恢复工作台与自动签到。'
      : '微信扫一扫，即可加载你参与和发布的<br>接龙、签到与打卡任务。'}</p>${button(`${icon('wechat')} ${tokenExpired()
      ? '微信扫码恢复'
      : '微信扫码登录'}`, 'login', 'button primary large')}${tokenExpired()
      ? loginMailButton()
      : ''}<div class="connect-divider"><span>或先了解工作台</span></div>${button('进入演示空间', 'demo', 'button ghost wide')}<small class="connection-footnote">登录凭证仅保存在本机服务端</small></div>
    <div class="welcome-tools"><div class="feature-card green-feature"><span class="feature-icon">${icon('layers')}</span><div><span class="eyebrow">PHOTO STUDIO</span><h2>你的照片，自动加上水印</h2><p>上传照片，编辑时间、地点与经纬度。<br>即刻预览，生成后也可以直接下载。</p>${button('打开水印工作室', 'nav-studio', 'text-button')}</div><div class="mini-photo"><div class="mini-photo-art"></div><span>时间 · 地点 · 经纬度</span></div></div>
    <div class="feature-row"><div class="feature-card"><span class="feature-icon">${icon('edit')}</span><h3>普通任务，自由填写</h3><p>接龙、签到与非循环打卡按实时表单编辑，预览后确认提交。</p></div><div class="feature-card"><span class="feature-icon">${icon('clock')}</span><h3>自动签到，独立预设</h3><p>周期打卡独立保存固定预设数据，按北京时间自动提交。</p></div></div><div class="workflow-strip"><span>${icon('wechat')} 微信连接</span><i></i><span>${icon('edit')} 编辑内容</span><i></i><span>${icon('shield')} 确认提交</span></div></div></section>`)
}

function tasksPage() {
  schema = null
  autoEditor = null
  const manual = view === 'manual'
  shell(`<section class="page-heading compact"><div><div class="eyebrow">${manual ? 'SAVED TASKS' : 'MY WORKSPACE'}</div><h1>${manual ? '手动添加' : '我的任务'}<span class="title-dot">.</span></h1><p>${manual ? '通过链接或 ID 添加的任务，已保存在当前账号下。' : '手动处理普通接龙、签到与打卡；循环自动签到请在侧栏“自动签到”中独立管理。'}</p></div><div class="heading-actions">${button(`${icon('plus')} 添加任务`, 'import', 'button')}${button(`${icon('refresh')} 刷新`, 'refresh', 'button primary')}</div></section>
    ${me.demo ? '<div class="notice demo-notice">演示空间使用虚拟任务。你可以编辑、上传、生成水印并体验提交，不会影响真实记录。</div>' : ''}
    <section class="stats-row"><div><span>当前列表任务</span><strong>${threads.length.toString().padStart(2, '0')}</strong></div><div><span>接龙与签到</span><strong>${threads.filter(x => x.type !== 5).length.toString().padStart(2, '0')}</strong></div><div><span>周期打卡</span><strong>${threads.filter(x => x.type === 5).length.toString().padStart(2, '0')}</strong></div><div class="stats-description">${icon('layers')}<span>准备好你的下一份记录<small>打开任务，开始编辑</small></span></div></section>
    <section class="task-section"><div class="task-toolbar"><div class="tabs" role="tablist" aria-label="任务类型">${[
      ['all', '全部任务'],
      ['feedback', '接龙 / 签到'],
      ['checkin', '打卡'],
    ].map(([id, label]) => button(label, `filter-${id}`, `tab ${activeFilter === id
      ? 'active'
      : ''}`, `role="tab" aria-selected="${activeFilter === id}"`)).join('')}</div><div class="task-controls"><label class="search-input">${icon('search')}<input id="task-search" placeholder="搜索任务名称" value="${esc(search)}" aria-label="搜索任务名称"></label>${manual
      ? ''
      : `<select id="list-type" aria-label="任务来源">${[
        [1, '我参与的'],
        [2, '我发布的'],
        [5, '我收藏的'],
      ].map(([n, label]) => `<option value="${n}" ${listType === n
        ? 'selected'
        : ''}>${label}</option>`).join('')}</select>`}</div></div><div id="task-cards"></div><div class="load-more">${more
      ? button('加载更多任务', 'more', 'button')
      : ''}</div></section>`)
  renderTaskCards()
}

function renderTaskCards() {
  const target = $('#task-cards')
  if (!target)
    return
  const list = threads.filter(t => (activeFilter === 'all' || (activeFilter === 'checkin'
    ? t.type === 5
    : t.type !== 5)) && t.title.toLowerCase().includes(search.toLowerCase()))
  target.innerHTML = list.length
    ? `<div class="task-grid">${list.map((t, i) => `<article class="task-card"><div class="task-card-top"><span class="task-icon ${t.type === 5
      ? 'blue'
      : i % 2
        ? 'amber'
        : ''}">${icon(t.type === 5
      ? 'file'
      : t.type === 90
        ? 'shield'
        : 'layers')}</span><span class="badge ${t.status === 'closed'
      ? 'closed'
      : ''}">${t.status === 'open'
      ? '开放中'
      : t.status === 'closed'
        ? '已结束'
        : '查看可用状态'}</span></div><div class="task-type">${typeLabel(t.type)}</div><h2>${esc(t.title)}</h2><p>${esc(t.author || '接龙管家任务')}</p><div class="task-card-bottom"><span>${icon('file')} ${esc(t.date?.split('T')[0] || '打开查看详情')}</span>${button(`打开任务 ${icon('chevron')}`, 'open-task', 'text-button', `data-id="${esc(t.id)}"`)}</div></article>`).join('')}<button class="add-task-card" data-action="import">${icon('plus')}<strong>打开另一个任务</strong><span>粘贴接龙链接或任务 ID</span></button></div>`
    : `<div class="empty-state">${icon('grid')}<h2>${busy ? '正在加载任务…' : '这里还没有任务'}</h2><p>${search
      ? '试试其他关键词。'
      : view === 'manual'
        ? '添加接龙链接、短 ID 或数字 ThreadId，下次可以直接打开。'
        : '切换任务来源，或粘贴任务链接打开。'}</p>${button('添加任务', 'import', 'button')}</div>`
}

async function loadTasks(append = false) {
  const epoch = ++taskLoadEpoch
  const taskView = view
  busy = true
  if (!append) {
    threads = []
    page = 1
    tasksPage()
  }
  try {
    const data = await request(view === 'manual'
      ? `/api/manual-threads?page=${page}`
      : `/api/threads?page=${page}&listType=${listType}`)
    if (epoch !== taskLoadEpoch || view !== taskView)
      return
    threads = [
      ...new Map([
        ...threads,
        ...data.threads,
      ].map(t => [t.id, t])).values(),
    ] as Thread[]
    more = data.page.PageIndex * data.page.PageSize < data.page.TotalRecords
    busy = false
    tasksPage()
  }
  catch (e) {
    busy = false
    if (epoch === taskLoadEpoch && view === taskView)
      tasksPage()
    throw e
  }
}

// 普通接龙 / 签到 / 非循环打卡 & 水印工作室编辑器（不含自动签到逻辑）
function editorPage() {
  if (!schema)
    return
  const studio = view === 'studio'
  const hasWatermark = schema.fields.some(f => f.FieldType === 25)
  shell(`<section class="editor-heading"><div><div class="editor-breadcrumb">${!studio
    ? button(`${icon('back')} ${view === 'manual'
        ? '手动添加'
        : '我的任务'}`, view === 'manual'
        ? 'nav-manual'
        : 'nav-tasks', 'text-button')
    : '<span class="eyebrow">PHOTO STUDIO</span>'}</div><h1>${esc(schema.thread.title)}</h1><p>${studio
    ? '一张照片，一份清晰的时间与地点记录。'
    : `${typeLabel(schema.thread.type)} · ${esc(schema.thread.author || '接龙管家')} · ${schema.recordId ? '编辑已有记录' : '手动提交'}`}</p>${!studio
    ? `<div class="thread-identifier"><span>ThreadId</span><code>${esc(schema.thread.id)}</code></div>`
    : ''}</div><div class="heading-actions">${!studio
    ? button(`${icon('file')} 我的已有记录`, 'records', 'button') + (schema.thread.type === 5
      ? button(`${icon('clock')} 加入自动签到`, 'auto-start', 'button')
      : '')
    : ''}<span id="save-state" class="draft-state">${savedAt
    ? `草稿已保存 ${savedAt}`
    : '自动保存本地草稿'}</span></div></section>
    ${!schema.canSubmit && !studio
      ? `<div class="notice error-notice">${esc(schema.unavailableReason)}</div>`
      : ''}${!studio && me.demo
      ? '<div class="notice demo-notice">当前为演示任务，所有提交仅记录在本机。</div>'
      : ''}
    <div class="editor-grid"><form id="editor-form" class="editor-form"><fieldset class="editor-fields"><section class="form-card"><div class="card-heading"><span class="feature-icon">${icon(studio ? 'layers' : 'edit')}</span><div><h2>${studio ? '上传照片' : '填写表单'}</h2><p>${studio ? '支持 JPEG、PNG、WebP，可批量生成水印。' : '根据任务要求，准备好这次的手动提交记录。'}</p></div></div>
    ${!studio
      ? `<div class="identity-fields">${input(`署名${schema.requireSignature ? '<span class="required">*</span>' : ''}`, draft.signature, `id="signature-input" maxlength="200" placeholder="请输入署名" ${schema.requireSignature ? 'required' : ''}`)}${schema.requireNumber
        ? input(`${esc(schema.numberLabel)}<span class="required">*</span>`, draft.number, 'id="number-input" maxlength="200" required')
        : ''}</div>`
      : ''}${schema.fields.map(f => renderFieldHtml(f, draft.values.find(v => v.FieldId === f.Id) || blankValue(f), { schema: schema!, locals, watermark })).join('')}
    ${schema.needPrivacy
      ? '<label class="privacy-consent"><input id="privacy-consent" type="checkbox" required>我已阅读原任务的个人信息使用说明，同意将所填内容提交至该任务。</label>'
      : ''}</section></fieldset>
    <div class="editor-submit"><span>${icon('shield')} ${studio
      ? '图片在本地生成'
      : '核对预览后，再确认提交'}</span>${button(studio
      ? `${icon('download')} 导出水印照片`
      : `${icon('eye')} 预览并准备提交`, studio ? 'export' : 'prepare', 'button primary large', !schema.canSubmit && !studio
      ? 'disabled'
      : '')}</div></form>
    <aside class="preview-sidebar"><section class="preview-card"><div class="preview-card-title"><h2>${hasWatermark ? '照片预览' : '表单概览'}</h2><span class="badge subtle">实时预览</span></div><div id="photo-preview" class="photo-preview"><div class="preview-placeholder">${icon('layers')}<strong>让照片带上你的记录</strong><span>选择照片后，在这里预览效果</span></div></div><div id="preview-caption" class="preview-caption">${hasWatermark ? '水印将直接合成到图片中' : '所有内容均可在提交前核对'}</div>${hasWatermark
      ? renderWatermarkControls(watermark, view !== 'studio')
      : ''}</section>${!studio
      ? '<section class="summary-card"><h3>本次记录</h3><div id="form-summary"></div></section>'
      : ''}<p class="preview-note">${icon('shield')} ${studio ? '生成与下载都在浏览器内完成。' : '原任务的开放时间、权限与审核结果以接龙管家为准。'}</p></aside></div>`)
  updateSummary()
  void updatePreview()
}

// 独立的自动签到预设编辑器（不校验隐私确认、不强制核对实时表单变更、随时可编辑保存）
function automaticEditorPage() {
  if (!autoEditor)
    return
  const { plan, schema: autoSchema, preset, today, mailConfigured } = autoEditor
  const hasWatermark = autoSchema.fields.some(f => f.FieldType === 25)
  const todayHint = today
    ? `今日（${today.date}）状态：${runLabels[today.status]}。${today.message}${['success', 'unknown', 'missed'].includes(today.status) || today.submittedAt
      ? ' 今日记录已保留不受影响，保存后的预设将用于后续日期。'
      : ' 保存后将同步更新今日待执行的预设数据。'}`
    : '每次到达设定时间，后台都会直接使用此处保存的预设数据自动打卡。'
  shell(`<section class="editor-heading"><div><div class="editor-breadcrumb">${button(`${icon('back')} 自动签到`, 'nav-automation', 'text-button')}</div><h1>${esc(autoSchema.thread.title)}</h1><p>自动签到预设 · 每日 ${esc(plan.time)}（北京时间） · ${plan.enabled ? '已启动' : '已暂停'}</p><div class="thread-identifier"><span>ThreadId</span><code>${esc(autoSchema.thread.id)}</code></div></div><div class="heading-actions">${button(`${icon('refresh')} 同步原任务字段`, 'auto-refresh-form', 'button', 'title="仅在原任务新增或调整题目时手动拉取，不会丢失已填字段"')}<span id="save-state" class="draft-state">${autoEditor.savedAt
    ? `本机已暂存 ${autoEditor.savedAt} · 请点击保存预设`
    : plan.presetConfigured
      ? '预设已保存在本机服务端'
      : '请核对预设内容后保存'}</span></div></section>
    ${me.demo ? '<div class="notice demo-notice">当前为演示自动签到计划，所有执行仅记录在本机。</div>' : ''}
    <div class="editor-grid"><form id="editor-form" class="editor-form"><section class="form-card automatic-settings"><div class="card-heading"><span class="feature-icon">${icon('clock')}</span><div><h2>自动签到计划设置</h2><p>独立使用预设数据执行，不受普通签到/接龙流程或原任务隐私提示影响。</p></div><span class="badge ${plan.enabled ? '' : 'closed'}">${plan.enabled ? '已启动' : '已暂停'}</span></div>
    <div class="notice">${esc(todayHint)}</div>
    <div class="two-columns">${input('签到时间（北京时间）', plan.time, 'id="auto-time" type="time" min="00:00" max="22:59" required')}${input('通知邮箱（可留空）', plan.recipient, 'id="auto-recipient" type="text" inputmode="email" placeholder="留空则仅在站内查看" maxlength="254"')}</div>
    <p class="field-tip">${mailConfigured ? '邮件服务可用；邮箱留空或填写不完整时使用站内模式。' : '邮件服务未配置完整，当前使用站内模式，不影响自动签到。'} 到点直接按预设数据提交，若登录过期会在重新扫码且未过 23:00 时补交当天。</p></section>
    <fieldset class="editor-fields"><section class="form-card"><div class="card-heading"><span class="feature-icon">${icon('edit')}</span><div><h2>预设提交数据</h2><p>以下内容会持久保存为本计划的固定模板，每天自动签到直接使用。</p></div></div>
    <div class="identity-fields">${input(`署名${autoSchema.requireSignature ? '<span class="required">*</span>' : ''}`, preset.signature, `id="signature-input" maxlength="200" placeholder="请输入署名" ${autoSchema.requireSignature ? 'required' : ''}`)}${autoSchema.requireNumber
      ? input(`${esc(autoSchema.numberLabel)}<span class="required">*</span>`, preset.number, 'id="number-input" maxlength="200" required')
      : ''}</div>${autoSchema.fields.map(f => renderFieldHtml(f, preset.values.find(v => v.FieldId === f.Id) || blankValue(f), { schema: autoSchema, locals: autoEditor!.locals, watermark: autoEditor!.watermark })).join('')}</section></fieldset>
    <div class="editor-submit"><span>${icon('shield')} 保存后每天固定使用这套预设数据</span><div class="automatic-save-actions">${button(plan.enabled ? '保存并暂停' : '仅保存预设', 'auto-save-paused', 'button')}${button(plan.enabled ? '保存预设' : '保存预设并启动', 'auto-save', 'button primary large')}</div></div></form>
    <aside class="preview-sidebar"><section class="preview-card"><div class="preview-card-title"><h2>${hasWatermark ? '预设照片预览' : '预设概览'}</h2><span class="badge subtle">独立预设</span></div><div id="photo-preview" class="photo-preview"><div class="preview-placeholder">${icon('layers')}<strong>让照片带上你的记录</strong><span>选择照片后，在这里预览效果</span></div></div><div id="preview-caption" class="preview-caption">${hasWatermark ? '水印会提前合成并保存在本机预设中' : '自动签到按这里保存的预设内容提交'}</div>${hasWatermark
      ? renderWatermarkControls(autoEditor.watermark, true)
      : ''}</section><section class="summary-card"><h3>预设摘要</h3><div id="form-summary"></div></section><p class="preview-note">${icon('shield')} 自动签到仅核对今日是否已签与任务是否开放，不会因原任务表单微调或隐私说明提示而中断。</p></aside></div>`)
  updateSummary()
  void updatePreview()
}

function updateSummary() {
  const target = $('#form-summary')
  const ed = activeEditor()
  if (!target || !ed)
    return
  const completed = ed.draft.values.filter(v => v.Files.length || v.Values.length || v.Texts.some(x => String(x) !== ''))
  target.innerHTML = `<div><span>填写人</span><strong>${esc(ed.draft.signature || '待填写')}</strong></div><div><span>已填写字段</span><strong>${completed.length} / ${ed.schema.fields.filter(f => ![12, 13, 14].includes(f.FieldType) && !f.IsHidden).length}</strong></div><div><span>媒体附件</span><strong>${ed.draft.values.reduce((n, v) => n + v.Files.length, 0)} 个</strong></div>`
}

async function updatePreview() {
  const epoch = ++previewEpoch
  const target = $('#photo-preview')
  const ed = activeEditor()
  if (!target || !ed)
    return
  const candidates = ed.draft.values.flatMap(v => v.Files.map(f => ({
    f,
    field: ed.schema.fields.find(x => x.Id === v.FieldId)!,
  }))).filter(x => x.field && [8, 19, 25].includes(x.field.FieldType))
  const current = candidates.find(x => x.f.ClientId === ed.selectedPreview) || candidates.find(x => x.field.FieldType === 25) || candidates[0]
  if (!current) {
    target.innerHTML = `<div class="preview-placeholder">${icon('layers')}<strong>让照片带上你的记录</strong><span>选择照片后，在这里预览效果</span></div>`
    return
  }
  const { f, field } = current
  const local = ed.locals.find(x => x.id === f.ClientId)
  let src = fileUrl(f, ed.locals)
  if (local && field.FieldType === 25) {
    try {
      const blob = await composeImage(local.file, ed.watermark)
      if (epoch !== previewEpoch)
        return
      if (lastPreviewUrl)
        URL.revokeObjectURL(lastPreviewUrl)
      src = lastPreviewUrl = URL.createObjectURL(blob)
    }
    catch (e) {
      if (epoch === previewEpoch)
        toast((e as Error).message, true)
      return
    }
  }
  if (epoch !== previewEpoch)
    return
  target.innerHTML = `<img src="${esc(src)}" alt="${field.FieldType === 25
    ? '水印效果预览'
    : '图片预览'}">`
  $('#preview-caption').textContent = `${f.Name || f.FileName || '已选照片'}${local
    ? ` · ${bytes(local.file.size)}`
    : ''}`
}

async function openTask(id: string, recordId: string | number = 0, providedSchema?: FormSchema) {
  taskLoadEpoch++
  await saveCurrent()
  const data = providedSchema || await request(`/api/threads/${encodeURIComponent(id)}/form?recordId=${encodeURIComponent(recordId)}`)
  releaseUrls()
  autoEditor = null
  schema = data
  submitted = false
  draft = {
    signature: data.signature || me.user?.name || '',
    number: data.number,
    values: structuredClone(data.values),
  }
  locals = []
  watermark = watermarkDefaults()
  prepared = null
  savedAt = ''
  selectedPreview = null
  if (view !== 'manual')
    view = 'tasks'
  const setting = data.fields.find((f: Field) => f.FieldType === 25)?.WatermarkPhotoSetting
  if (setting) {
    const bits = Number(setting.AntiCheating?.WatermarkPhoto ?? 7)
    watermark.showTime = !!(bits & 1)
    watermark.showAddress = !!(bits & 2)
    watermark.showCoordinates = !!(bits & 4)
    watermark.title = setting.Title || ''
  }
  try {
    const saved = await readDraft(manualDraftKey())
    if (saved && saved.schemaHash === JSON.stringify(schema!.fields)) {
      draft = saved.draft
      locals = saved.locals
      watermark = saved.watermark
      toast('已恢复本地草稿')
    }
  }
  catch { }
  editorPage()
  window.scrollTo(0, 0)
}

async function openStudio() {
  taskLoadEpoch++
  await saveCurrent()
  releaseUrls()
  autoEditor = null
  view = 'studio'
  submitted = false
  schema = {
    thread: {
      id: 'local-watermark',
      title: '水印工作室',
      author: '',
      type: 0,
      status: 'open',
      date: '',
    },
    fields: [
      {
        Id: 1,
        Name: '你的照片',
        FieldType: 25,
        MaxPhotoCount: 30,
      },
    ],
    values: [],
    signature: '',
    number: '',
    recordId: 0,
    itemId: 0,
    requireSignature: false,
    requireNumber: false,
    numberLabel: '',
    uploadConfig: {
      Image: { Size: 30 },
    },
    canSubmit: true,
    unavailableReason: '',
    endpoint: '',
    needPrivacy: false,
  }
  draft = {
    signature: '',
    number: '',
    values: [
      blankValue(schema.fields[0]),
    ],
  }
  locals = []
  watermark = watermarkDefaults()
  prepared = null
  savedAt = ''
  try {
    const saved = await readDraft(manualDraftKey())
    if (saved) {
      draft = saved.draft
      locals = saved.locals
      watermark = saved.watermark
    }
  }
  catch { }
  editorPage()
}

async function addFiles(fieldId: number, files: File[]) {
  const ed = activeEditor()
  if (!ed)
    return
  const f = ed.schema.fields.find(f => f.Id === fieldId)!
  const v = ed.draft.values.find(v => v.FieldId === fieldId)!
  const l = fieldLimits(f, ed.schema)
  if (f.IsDisabled || f.IsFixed)
    return
  if (v.Files.length + files.length > l.max)
    throw new Error(`「${f.Name}」最多选择 ${l.max} 个文件。`)
  for (const file of files) {
    if (!file.size || file.size > l.mb * 1024 * 1024)
      throw new Error(`文件「${file.name}」超过 ${l.mb} MB 或为空。`)
    if ([8, 19, 25].includes(f.FieldType) && !['image/jpeg', 'image/png', 'image/webp'].includes(file.type))
      throw new Error('照片请使用 JPEG、PNG 或 WebP 格式。')
    if (f.FieldType === 9 && !file.type.startsWith('video/'))
      throw new Error('请选择视频文件。')
  }
  for (const file of files) {
    const id = crypto.randomUUID()
    ed.locals.push({ id, fieldId, file })
    v.Files.push({
      ClientId: id,
      Name: file.name,
      FileName: file.name,
      MediaType: [8, 19, 25].includes(f.FieldType)
        ? 1
        : f.FieldType === 9
          ? 2
          : f.FieldType === 15
            ? 4
            : 3,
    })
    ed.setSelectedPreview(id)
  }
  changed()
  ed.rerender()
}

function modal(title: string, content: string, footer = '', wide = false) {
  modalRoot.innerHTML = `<div class="modal-overlay"><section class="modal${wide ? ' modal-wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}"><div class="modal-heading"><h2>${title}</h2>${button(icon('close'), 'close-modal', 'icon-button', 'aria-label="关闭弹窗"')}</div><div class="modal-content">${content}</div>${footer
    ? `<div class="modal-footer">${footer}</div>`
    : ''}</section></div>`
  setTimeout(() => $<HTMLElement>('input,button', modalRoot)?.focus(), 0)
}

function closeModal() {
  loginEpoch++
  recordsEpoch++
  recordsModal = null
  pendingAutomatic = null
  modalRoot.innerHTML = ''
  if (tokenExpired())
    void syncAuthState().catch(() => { })
}

async function login() {
  const epoch = ++loginEpoch
  modal('微信扫码登录', '<div class="qr-loading">正在获取微信登录二维码…</div>')
  const data = await request('/api/auth/login', {})
  if (epoch !== loginEpoch)
    return
  modal('微信扫码登录', `<div class="qr-panel"><div class="qr-frame"><img src="${esc(data.qrUrl)}?t=${Date.now()}" alt="微信登录二维码"></div><h3 id="qr-status">请使用微信扫一扫</h3><p>扫码后在微信中确认登录<br>二维码约 5 分钟内有效</p>${loginMailButton()}</div>`)
  while (epoch === loginEpoch) {
    const result = await request('/api/auth/poll', {})
    if (epoch !== loginEpoch)
      return
    if (result.status === 'success') {
      closeModal()
      me = await request('/api/auth/me')
      applyAuthChrome()
      toast('微信连接成功，Token 状态已更新')
      if (autoEditor || (schema && view !== 'studio'))
        return
      if (automationReturn || view === 'automation')
        await automationPage()
      else if (view === 'history')
        await historyPage()
      else
        await loadTasks()
      return
    }
    if (result.status === 'expired') {
      $('#qr-status').textContent = '二维码已过期'
      $('.qr-panel').insertAdjacentHTML('beforeend', button('刷新二维码', 'login', 'button primary'))
      return
    }
    if (result.status === 'scanned')
      $('#qr-status').textContent = '已扫码，请在微信中确认'
    await new Promise(r => setTimeout(r, 1500))
  }
}

function loginMailButton() {
  if (!tokenExpired() || !me.mail?.remembered)
    return ''
  const reason = !me.mail.configured
    ? '尚未配置 SMTP 邮件服务'
    : !me.mail.recipients.length
        ? '此账号尚未保存通知邮箱'
        : ''
  return button(`${icon('mail')} 发送登录二维码邮件`, 'login-mail', 'button', reason
    ? `disabled title="${esc(reason)}"`
    : '')
}

async function testMailDialog() {
  loginEpoch++
  try {
    me = await request('/api/auth/me')
    applyAuthChrome()
  }
  catch { }
  const valid = tokenValid()
  const expiry = formatBeijingTime(me.expiresAt)
  modal('发送测试邮件', `<p>发送一封测试邮件，检查邮件服务并查看当前账号信息。</p><div class="notice"><p>微信名称：${esc(me.user?.name || '微信用户')}</p><p>Token 状态：<strong>${valid ? '有效' : '已过期'}</strong></p><p>Token 到期：${esc(valid && expiry
    ? `${expiry}（北京时间）`
    : '已过期，请重新扫码')}</p></div>${input('收件邮箱', me.mail?.recipients[0] || '', 'id="test-mail-recipient" type="email" maxlength="254" placeholder="请输入接收测试邮件的邮箱" required')}<p class="field-tip">${me.mail?.configured ? '此操作仅发送邮件，不会触发签到或修改计划。' : '尚未配置 SMTP 邮件服务，请先完成服务配置。'}</p><p id="mail-send-status" role="status" aria-live="polite"></p>`, button('关闭', 'close-modal', 'button') + button('发送测试邮件', 'send-test-mail', 'button primary', me.mail?.configured && valid
    ? ''
    : 'disabled'))
}

async function showMailResult(ids: string[], node: HTMLElement) {
  node.textContent = '已加入发送队列，正在发送…'
  for (let attempt = 0; attempt < 20 && node.isConnected; attempt++) {
    const query = new URLSearchParams(ids.map(id => ['id', id]))
    const data = await request(`/api/auth/mail-status?${query}`)
    if (!node.isConnected)
      return
    if (data.notices.every((notice: JsonObject) => notice.state === 'sent')) {
      node.textContent = '邮件已发送，请检查收件箱和垃圾邮件。'
      return
    }
    const failed = data.notices.find((notice: JsonObject) => notice.error || ['failed', 'unknown', 'expired'].includes(notice.state))
    if (failed) {
      node.textContent = failed.error || '邮件发送未完成，请检查配置。'
      return
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  if (node.isConnected)
    node.textContent = '邮件仍在队列中，可在自动签到页查看最近邮件状态。'
}

async function stageFilesFor(targetSchema: FormSchema, targetDraft: Draft, targetLocals: LocalFile[], targetWatermark: WatermarkOptions) {
  const outgoing = structuredClone(targetDraft)
  for (const value of outgoing.values) {
    for (const [index, f] of value.Files.entries()) {
      if (!f.ClientId)
        continue
      const local = targetLocals.find(l => l.id === f.ClientId)!
      const field = targetSchema.fields.find(x => x.Id === value.FieldId)!
      const fingerprint = JSON.stringify(field.FieldType === 25
        ? { watermark: targetWatermark, renderer: WATERMARK_RENDER_VERSION }
        : null)
      if (!local.stagedId || local.stagedFingerprint !== fingerprint) {
        if ($('#prepare-progress'))
          $('#prepare-progress').textContent = `正在处理 ${local.file.name}…`
        const data = new FormData()
        let file = local.file
        if (field.FieldType === 25 && targetWatermark.enabled) {
          const blob = await composeImage(file, targetWatermark)
          file = new File([blob], `${file.name.replace(/\.[^.]+$/, '')}-watermark.jpg`, { type: 'image/jpeg' })
        }
        data.append('file', file)
        const staged = await request('/api/media', data)
        local.stagedId = staged.id
        local.stagedFingerprint = fingerprint
      }
      value.Files[index] = { LocalId: local.stagedId }
    }
  }
  return outgoing
}

async function prepare() {
  if (!schema)
    return
  const form = $<HTMLFormElement>('#editor-form')
  if (!form.reportValidity())
    return
  await saveCurrent()
  modal('正在准备预览', '<div class="prepare-progress"><span class="spinner"></span><h3 id="prepare-progress">正在验证表单…</h3><p>完成后请核对内容，再确认提交。</p></div>')
  const outgoing = await stageFilesFor(schema, draft, locals, watermark)
  $('#prepare-progress').textContent = '正在上传附件并生成最终预览…'
  prepared = await request(`/api/threads/${encodeURIComponent(schema.thread.id)}/prepare?recordId=${encodeURIComponent(schema.recordId)}`, { ...outgoing, privacyAgreed: !schema.needPrivacy || $<HTMLInputElement>('#privacy-consent')?.checked })
  const rows = prepared.payload.RecordValues.filter((v: RecordValue) => v.HasValue).map((v: RecordValue) => `<div class="review-row"><strong>${esc(v.FieldName)}</strong><div>${v.Texts.map((x: any) => `<span>${esc(x)}</span>`).join('')}${v.FieldType === 16 && v.Values[0]
    ? `<code>${esc(v.Values[0])}</code>`
    : ''}${v.Files.map((f: JsonObject) => `<a href="${esc(safeUrl(f.Url))}" target="_blank" rel="noreferrer">${f.MediaType === 1
    ? `<img src="${esc(safeUrl(f.Url))}" alt="${esc(f.Name || f.FileName)}">`
    : icon('file')}<span>${esc(f.Name || f.FileName)}</span></a>`).join('')}</div></div>`).join('')
  modal('确认本次提交', `<div class="review-title"><span class="feature-icon">${icon('shield')}</span><div><h3>${esc(schema.thread.title)}</h3><p>${schema.recordId ? '修改已有记录' : '新建记录'} · ${esc(draft.signature)} · ${prepared.summary.files} 个附件</p></div></div>${me.demo ? '<div class="notice demo-notice">演示提交：仅保存本机记录。</div>' : ''}<div class="review-fields">${rows || '<p>本次仅提交署名。</p>'}</div><details class="payload-details"><summary>查看提交数据</summary><pre>${esc(JSON.stringify(prepared.payload, null, 2))}</pre></details><p class="field-tip">预览在 10 分钟内有效。请核对水印图片、位置和所有字段。</p>`, button('返回编辑', 'close-modal', 'button') + button(me.demo ? '确认演示提交' : '确认提交至接龙管家', 'submit', 'button primary'))
}

async function submit(buttonEl: HTMLButtonElement) {
  if (!prepared || !schema)
    throw new Error('请重新生成预览。')
  buttonEl.disabled = true
  buttonEl.textContent = '正在提交…'
  try {
    const result = await request(`/api/threads/${encodeURIComponent(schema.thread.id)}/submit`, { key: prepared.key })
    submitted = true
    clearTimeout(saveTimer)
    await removeDraft(manualDraftKey())
    prepared = null
    modal('提交完成', `<div class="success-panel"><span>${icon('shield')}</span><h3>${result.demo ? '演示提交成功' : '接龙管家已确认提交'}</h3><p>${esc(result.message)}</p></div>`, button('返回任务列表', 'done', 'button primary'))
  }
  catch (e) {
    prepared = null
    modal('提交未完成', `<div class="notice error-notice">${esc((e as Error).message)}</div>`, button('返回编辑', 'close-modal', 'button'))
    throw e
  }
}

async function exportImages() {
  const files = locals.filter(f => schema!.fields.find(x => x.Id === f.fieldId)?.FieldType === 25)
  if (!files.length)
    throw new Error('请先选择要生成水印的照片。')
  for (const file of files) {
    const blob = await composeImage(file.file, watermark)
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${file.file.name.replace(/\.[^.]+$/, '')}-watermark.jpg`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 10000)
  }
  toast(`已生成 ${files.length} 张照片`)
}

async function historyPage() {
  await saveCurrent()
  schema = null
  autoEditor = null
  view = 'history'
  shell('<div class="empty-state">正在加载提交记录…</div>')
  if (!tokenValid()) {
    welcome()
    return
  }
  const data = await request('/api/history')
  shell(`<section class="page-heading compact"><div><div class="eyebrow">ACTIVITY</div><h1>提交记录<span class="title-dot">.</span></h1><p>在当前账号会话中，查看每次手动与自动提交的结果。</p></div>${button(`${icon('refresh')} 刷新`, 'nav-history', 'button')}</section><section class="history-list">${data.items.length
    ? data.items.map((x: any) => `<article class="history-item"><span class="history-icon ${x.status !== 'success'
        ? 'warning'
        : ''}">${icon(x.status === 'success'
        ? 'shield'
        : 'help')}</span><div><h3>${esc(x.title)} ${x.automatic ? '<span class="badge subtle">自动签到</span>' : ''}${x.demo ? ' <span class="badge demo-badge">演示</span>' : ''}</h3><p>${esc(x.message)}</p><small>${new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(x.createdAt))}${x.signature
        ? ` · ${esc(x.signature)}`
        : ''}</small></div><span class="badge ${x.status !== 'success'
        ? 'closed'
        : ''}">${x.status === 'success'
        ? '已完成'
        : x.status === 'unknown'
          ? '待核实'
          : '未提交'}</span></article>`).join('')
    : `<div class="empty-state">${icon('file')}<h2>还没有提交记录</h2><p>完成第一次提交后，你会在这里看到结果。</p></div>`}</section>`)
}

function syncExpandedRecordsFromDom() {
  if (!recordsModal)
    return
  for (const details of Array.from(modalRoot.querySelectorAll<HTMLDetailsElement>('[data-record-details]'))) {
    const id = details.dataset.recordDetails
    if (!id)
      continue
    if (details.open)
      recordsModal.expandedIds.add(id)
    else
      recordsModal.expandedIds.delete(id)
  }
}

function rerenderRecordsModal() {
  const container = $('#records-modal-body', modalRoot)
  if (!container || !recordsModal)
    return
  container.innerHTML = renderRecordsModalBody(recordsModal.records, {
    loadingIds: recordsModal.loadingIds,
    expandedIds: recordsModal.expandedIds,
    schemaFields: schema?.fields,
  })
}

async function showRecords() {
  if (!schema)
    return
  const threadId = schema.thread.id
  const epoch = ++recordsEpoch
  recordsModal = null
  modal('我的已有记录', '<div class="prepare-progress"><span class="spinner"></span><h3 id="prepare-progress">正在读取我的已有记录…</h3><p>不可编辑的记录也会展示填写内容及上传的文件、图片和视频。</p></div>', '', true)
  const data = await request(`/api/threads/${encodeURIComponent(threadId)}/records`)
  if (epoch !== recordsEpoch || !schema || schema.thread.id !== threadId)
    return
  const list = Array.isArray(data.records)
    ? data.records as UserRecordSummary[]
    : []
  recordsModal = {
    epoch,
    threadId,
    records: list,
    loadingIds: new Set<string>(),
    expandedIds: new Set(list.slice(0, 3).map(r => r.id)),
  }
  modal('我的已有记录', `<div id="records-modal-body">${renderRecordsModalBody(recordsModal.records, {
    loadingIds: recordsModal.loadingIds,
    expandedIds: recordsModal.expandedIds,
    schemaFields: schema.fields,
  })}</div>`, '', true)
}

async function loadRecordDetail(recordId: string) {
  if (!recordsModal || !recordId)
    return
  const current = recordsModal
  const { epoch, threadId } = current
  syncExpandedRecordsFromDom()
  current.loadingIds.add(recordId)
  rerenderRecordsModal()
  try {
    const data = await request(`/api/threads/${encodeURIComponent(threadId)}/records/${encodeURIComponent(recordId)}`)
    if (!recordsModal || recordsModal.epoch !== epoch)
      return
    const updated = data.record as UserRecordSummary
    const index = recordsModal.records.findIndex(r => r.id === recordId)
    if (index >= 0)
      recordsModal.records[index] = updated
    recordsModal.expandedIds.add(recordId)
  }
  finally {
    if (recordsModal && recordsModal.epoch === epoch) {
      recordsModal.loadingIds.delete(recordId)
      rerenderRecordsModal()
    }
  }
}

function tokenStatusPanel() {
  if (me.demo)
    return ''
  const valid = tokenValid()
  const expiry = formatBeijingTime(me.expiresAt)
  return `<section class="token-status-card ${valid ? '' : 'is-expired'}"><div class="token-status-main"><span class="feature-icon">${icon('shield')}</span><div><div class="token-status-title"><strong>微信凭证状态</strong><span class="badge ${valid ? '' : 'closed'}">${valid ? 'Token 有效' : 'Token 已过期'}</span></div><p>${esc(me.user?.name || '微信账号')} · ${valid
    ? (expiry
        ? `预计有效期至 ${expiry}（北京时间）`
        : '当前登录有效')
    : 'Token 已失效，自动签到暂停等待重新扫码恢复。'}</p></div></div><div class="heading-actions">${button(`${icon('wechat')} ${valid ? '重新扫码刷新' : '微信扫码恢复'}`, 'login', valid ? 'button' : 'button primary')}${!valid
    ? loginMailButton()
    : ''}</div></section>`
}

async function automationPage() {
  taskLoadEpoch++
  await saveCurrent()
  releaseUrls()
  schema = null
  autoEditor = null
  view = 'automation'
  try {
    me = await request('/api/auth/me')
  }
  catch { }
  if (!tokenValid()) {
    automationReturn = true
    shell(`<section class="page-heading compact"><div><div class="eyebrow">AUTO CHECK-IN</div><h1>自动签到<span class="title-dot">.</span></h1><p>独立管理周期打卡的固定预设与定时执行。</p></div></section>${tokenStatusPanel()}<div class="empty-state">${icon('clock')}<h2>${tokenExpired()
      ? 'Token 已过期，请重新扫码'
      : '登录后管理自动签到'}</h2><p>使用原微信账号扫码登录，状态会自动更新，并恢复当天未过 23:00 的自动签到。</p><div class="heading-actions">${button(`${icon('wechat')} ${tokenExpired()
      ? '微信扫码恢复'
      : '微信扫码登录'}`, 'login', 'button primary')}${loginMailButton()}</div></div>`)
    return
  }
  const data = await request('/api/automations')
  if (view !== 'automation' || schema || autoEditor)
    return
  if (data.auth) {
    me = {
      ...me,
      ...data.auth,
    }
  }
  const mailStates: Record<string, string> = {
    pending: '等待发送',
    sending: '发送中',
    sent: '已发送',
    failed: '发送失败',
    unknown: '请检查收件箱',
    expired: '二维码已过期',
  }
  shell(`<section class="page-heading compact"><div><div class="eyebrow">AUTO CHECK-IN</div><h1>自动签到<span class="title-dot">.</span></h1><p>独立于普通接龙与单次签到，按你保存好的预设数据定时自动打卡。</p></div><div class="heading-actions">${button(`${icon('plus')} 添加自动签到`, 'auto-add', 'button primary')}${!me.demo
    ? button(`${icon('mail')} 发送测试邮件`, 'test-mail', 'button')
    : ''}${button(`${icon('refresh')} 刷新状态`, 'nav-automation', 'button')}</div></section>
    ${tokenStatusPanel()}
    <div class="automatic-intro"><div>${icon('clock')}<strong>固定预设，按时提交</strong><p>配置一次预设数据后每天直接使用，不再拉取昨日记录或因表单微调与隐私提示中断。</p></div><div>${icon('shield')}<strong>与普通任务彻底隔离</strong><p>仅用于周期打卡；关闭网页继续执行，登录过期扫码恢复后自动更新状态并补交当天。</p></div><div>${icon('file')}<strong>${data.mail.configured ? '可选邮件通知' : '站内模式'}</strong><p>${data.mail.configured ? '填写邮箱可接收结果和续期提醒，也可以留空。' : '无需配置邮箱，结果、预设与 Token 状态都在这里查看。'}</p></div></div>
    ${me.demo ? '<div class="notice demo-notice">演示计划只在本机模拟执行，不会发送真实签到或邮件。</div>' : ''}
    <section class="automatic-list">${data.plans.length
      ? data.plans.map((plan: JsonObject) => {
          const today = plan.today as DailyCheckin | null
          const status = plan.loginExpired
            ? '等待重新登录'
            : today
              ? runLabels[today.status]
              : plan.presetConfigured
                ? '等待到点执行'
                : '待配置预设'
          const summary = plan.presetSummary || {
            signature: '',
            fieldCount: 0,
            totalFields: 0,
            files: 0,
          }
          return `<article class="automatic-card"><div class="automatic-card-heading"><span class="task-icon blue">${icon('clock')}</span><div><span class="task-type">自动打卡 · ThreadId ${esc(plan.thread.id)}</span><h2>${esc(plan.thread.title)}</h2></div><span class="badge ${!plan.enabled || plan.loginExpired || today?.status === 'unknown' || today?.status === 'failed'
            ? 'closed'
            : ''}">${plan.enabled
            ? esc(status)
            : '已暂停'}</span></div>
        <div class="automatic-facts"><div><span>每日计划时间</span><strong>${esc(plan.time)} <small>北京时间</small></strong></div><div><span>预设数据</span><strong>${plan.presetConfigured
          ? `${esc(summary.signature || '已配置')} <small>${summary.fieldCount}/${summary.totalFields} 项${summary.files
            ? ` · ${summary.files} 附件`
            : ''}</small>`
          : '尚未保存预设'}</strong></div><div><span>通知方式</span><strong>${plan.emailEnabled
          ? esc(plan.recipient)
          : '站内查看'}</strong></div><div><span>今日状态</span><strong>${esc(status)}</strong></div></div>
        <p class="automatic-message">${esc(plan.loginExpired
          ? 'Token 已过期，请使用原微信账号重新扫码，恢复后会自动更新状态。'
          : today?.message || (plan.presetConfigured ? '到点后将直接使用已保存的预设数据提交。' : '请点击“配置预设并启动”填写自动签到要提交的内容。'))}</p>
        <div class="automatic-card-actions">${plan.loginExpired
          ? button(`${icon('wechat')} 重新扫码`, 'login', 'button primary')
          : ''}${button(`${icon('edit')} ${plan.presetConfigured ? '编辑预设数据' : '配置预设并启动'}`, 'auto-open', 'button', `data-id="${esc(plan.id)}"`)}${plan.enabled
          ? button('暂停自动签到', 'auto-pause', 'text-button', `data-id="${esc(plan.id)}"`)
          : plan.presetConfigured
            ? button('启动自动签到', 'auto-resume', 'text-button', `data-id="${esc(plan.id)}"`)
            : ''}${plan.emailEnabled
          ? button(`${icon('mail')} 发送通知邮件`, 'auto-notify', 'text-button', `data-id="${esc(plan.id)}"`)
          : ''}</div>
        ${plan.recent.length
          ? `<details class="automatic-records"><summary>最近签到记录</summary>${plan.recent.slice(0, 7).map((run: DailyCheckin) => `<div><time>${esc(run.date)}</time><span>${esc(runLabels[run.status])}</span><p>${esc(run.message)}</p></div>`).join('')}</details>`
          : ''}</article>`
        }).join('')
      : `<div class="empty-state">${icon('clock')}<h2>还没有自动签到计划</h2><p>点击上方“添加自动签到”，选择周期打卡任务或粘贴链接即可配置固定预设。</p>${button(`${icon('plus')} 添加自动签到`, 'auto-add', 'button primary')}</div>`}</section>
    ${data.notices.length
      ? `<section class="automatic-mail-history"><h2>最近邮件通知</h2>${data.notices.map((notice: JsonObject) => `<div><span>${esc(notice.subject)}</span><span class="muted">${esc(mailStates[notice.state] || notice.state)}</span></div>`).join('')}</section>`
      : ''}`)
}

async function openAutoAddModal() {
  modal('添加自动签到任务', `${input('周期打卡链接 / 分享链接 / 短 ID / ThreadId', '', 'id="auto-import-input" placeholder="粘贴周期打卡任务链接或数字 ThreadId"')}<p class="field-tip">仅支持周期打卡任务。添加后直接配置固定预设数据，独立于普通签到与接龙。</p><div id="auto-pick-section"><p class="muted">正在读取你的周期打卡列表…</p></div>`, button('关闭', 'close-modal', 'button') + button('解析并配置预设', 'auto-create-from-input', 'button primary'))
  try {
    const [joined, manual] = await Promise.all([
      request('/api/threads?page=1&listType=1'),
      request('/api/manual-threads?page=1'),
    ])
    const section = $('#auto-pick-section')
    if (!section)
      return
    const checkins = [
      ...new Map([
        ...joined.threads,
        ...manual.threads,
      ].filter((t: Thread) => t.type === 5).map((t: Thread) => [t.id, t])).values(),
    ] as Thread[]
    section.innerHTML = checkins.length
      ? `<div class="auto-pick-heading">或直接选择已有的周期打卡：</div><div class="record-list">${checkins.map(t => `<button type="button" class="record-item" data-action="auto-create-pick" data-id="${esc(t.id)}"><span><strong>${esc(t.title)}</strong><small>ThreadId ${esc(t.id)}${t.author
        ? ` · ${esc(t.author)}`
        : ''}</small></span><span>配置预设</span></button>`).join('')}</div>`
      : '<p class="field-tip">暂未在最近列表中发现周期打卡，可直接粘贴任务链接或 ThreadId。</p>'
  }
  catch {
    const section = $('#auto-pick-section')
    if (section)
      section.innerHTML = '<p class="field-tip">可直接粘贴周期打卡链接或 ThreadId 添加。</p>'
  }
}

async function useAutomaticPreset(data: JsonObject) {
  await saveCurrent()
  releaseUrls()
  taskLoadEpoch++
  schema = null
  view = 'automation'
  const wm = watermarkDefaults()
  const setting = data.schema.fields.find((field: Field) => field.FieldType === 25)?.WatermarkPhotoSetting
  if (setting) {
    const bits = Number(setting.AntiCheating?.WatermarkPhoto ?? 7)
    wm.showTime = !!(bits & 1)
    wm.showAddress = !!(bits & 2)
    wm.showCoordinates = !!(bits & 4)
    wm.title = setting.Title || ''
  }
  autoEditor = {
    plan: structuredClone(data.plan),
    schema: structuredClone(data.schema),
    preset: structuredClone(data.preset),
    today: data.today || null,
    mailConfigured: !!data.mail?.configured,
    locals: [],
    watermark: wm,
    savedAt: '',
    saved: false,
    selectedPreview: null,
  }
  try {
    const saved = await readDraft(autoDraftKey())
    if (saved && saved.revision === autoEditor.plan.revision && saved.schemaHash === JSON.stringify(autoEditor.schema.fields)) {
      autoEditor.preset = saved.preset
      autoEditor.locals = saved.locals
      autoEditor.watermark = saved.watermark
      autoEditor.plan.time = saved.time || autoEditor.plan.time
      autoEditor.plan.recipient = saved.recipient ?? autoEditor.plan.recipient
      toast('已恢复本机暂存的预设修改，请点击保存后生效')
    }
  }
  catch { }
  automaticEditorPage()
  window.scrollTo(0, 0)
}

async function openAutomatic(id: string) {
  await useAutomaticPreset(await request(`/api/automations/${encodeURIComponent(id)}/preset`))
}

async function prepareAutomatic(enabled: boolean) {
  if (!autoEditor || !$<HTMLFormElement>('#editor-form').reportValidity())
    return
  await saveCurrent()
  modal('准备自动签到预设', '<div class="prepare-progress"><span class="spinner"></span><h3 id="prepare-progress">正在保存本机附件…</h3><p>确认后保存为本计划的固定预设数据。</p></div>')
  const outgoing = await stageFilesFor(autoEditor.schema, autoEditor.preset, autoEditor.locals, autoEditor.watermark)
  pendingAutomatic = {
    planId: autoEditor.plan.id,
    revision: autoEditor.plan.revision,
    draft: outgoing,
    time: autoEditor.plan.time,
    recipient: autoEditor.plan.recipient,
    enabled,
  }
  const rows = outgoing.values.map(value => `<div class="review-row"><strong>${esc(autoEditor!.schema.fields.find(field => field.Id === value.FieldId)?.Name)}</strong><div>${value.Texts.map(text => `<span>${esc(text)}</span>`).join('')}${value.Files.map(file => `<span>${esc(file.Name || file.FileName || '本机附件')}</span>`).join('')}${value.Values.length && !value.Texts.length
    ? `<span>${esc(value.Values.join('、'))}</span>`
    : ''}</div></div>`).join('')
  modal(enabled ? '确认保存预设并启动' : '确认保存预设（暂停）', `<div class="review-title"><span class="feature-icon">${icon('clock')}</span><div><h3>${esc(autoEditor.schema.thread.title)}</h3><p>每日 ${esc(autoEditor.plan.time)}（北京时间） · ${esc(autoEditor.preset.signature)}</p></div></div><div class="notice">${enabled ? '确认后保存这份固定预设并启动自动签到。之后每天到点直接使用这套数据提交，不校验隐私确认或原表单哈希。' : '保存这份预设数据，并暂停后续自动提交。'}</div><div class="review-fields">${rows}</div><p class="field-tip">${autoEditor.mailConfigured && /^[^\s@]+@[^\s@][^\s.@]*\.[^\s@]+$/.test(autoEditor.plan.recipient)
    ? '结果及登录续期提醒将发送到所填邮箱。'
    : '当前使用站内模式，无需邮箱；请在网站查看结果和 Token 状态。'}</p>`, button('返回编辑', 'close-modal', 'button') + button(enabled ? '确认保存并启动' : '确认保存并暂停', 'auto-confirm-save', 'button primary'))
}

async function confirmAutomatic(el: HTMLButtonElement) {
  if (!pendingAutomatic || !autoEditor)
    throw new Error('请重新核对预设内容。')
  const body = pendingAutomatic
  el.disabled = true
  try {
    const data = await request(`/api/automations/${body.planId}/save`, body)
    clearTimeout(saveTimer)
    await removeDraft(autoDraftKey())
    autoEditor.saved = true
    releaseUrls()
    autoEditor.locals = []
    autoEditor.plan = data.plan
    autoEditor.schema = data.schema
    autoEditor.preset = structuredClone(data.preset)
    autoEditor.today = data.today || null
    autoEditor.savedAt = ''
    closeModal()
    automaticEditorPage()
    toast(body.enabled ? '预设已保存，自动签到已启动' : '预设已保存，自动签到已暂停')
  }
  finally {
    el.disabled = false
  }
}

async function action(name: string, el: HTMLElement) {
  if (name === 'test-mail') {
    await testMailDialog()
    return
  }
  if (name === 'send-test-mail') {
    const recipient = $<HTMLInputElement>('#test-mail-recipient')
    if (!recipient.reportValidity())
      return
    const buttonEl = el as HTMLButtonElement
    const node = $('#mail-send-status')
    buttonEl.disabled = true
    try {
      const result = await request('/api/notifications/test', { recipient: recipient.value })
      await showMailResult(result.ids, node)
    }
    catch (error) {
      node.textContent = (error as Error).message
    }
    finally {
      buttonEl.disabled = false
    }
    return
  }
  if (name === 'login-mail' || name === 'auto-notify') {
    closeModal()
    modal(name === 'login-mail'
      ? '发送登录二维码邮件'
      : '发送签到通知', `<p>${name === 'login-mail'
      ? `发送至此账号已保存的通知邮箱：${esc(me.mail.recipients.join('、'))}。二维码约 5 分钟有效，请使用原微信账号扫码，扫码后页面状态会自动刷新。`
      : '发送当前计划与今日签到状态到已保存的通知邮箱。'}</p><p id="mail-send-status" role="status" aria-live="polite">正在准备邮件…</p>`, button('关闭', 'close-modal', 'button'))
    const node = $('#mail-send-status')
    try {
      const result = await request(name === 'login-mail'
        ? '/api/auth/login-mail'
        : `/api/automations/${el.dataset.id}/notify`, {})
      await showMailResult(result.ids, node)
    }
    catch (error) {
      node.textContent = (error as Error).message
    }
    return
  }
  if (name === 'nav-automation') {
    await automationPage()
    return
  }
  if (name === 'auto-add') {
    await openAutoAddModal()
    return
  }
  if (name === 'auto-create-from-input') {
    const buttonEl = el as HTMLButtonElement
    const value = $<HTMLInputElement>('#auto-import-input').value.trim()
    if (!value)
      throw new Error('请先粘贴周期打卡任务链接或 ThreadId。')
    buttonEl.disabled = true
    buttonEl.textContent = '正在读取任务…'
    try {
      const data = await request('/api/automations', { threadId: value })
      closeModal()
      await useAutomaticPreset(data)
    }
    finally {
      buttonEl.disabled = false
      buttonEl.textContent = '解析并配置预设'
    }
    return
  }
  if (name === 'auto-create-pick') {
    const data = await request('/api/automations', { threadId: el.dataset.id! })
    closeModal()
    await useAutomaticPreset(data)
    return
  }
  if (name === 'auto-start') {
    const data = await request('/api/automations', { threadId: schema!.thread.id })
    await useAutomaticPreset(data)
    return
  }
  if (name === 'auto-open') {
    await openAutomatic(el.dataset.id!)
    return
  }
  if (name === 'auto-refresh-form') {
    if (!autoEditor)
      return
    const data = await request(`/api/automations/${autoEditor.plan.id}/refresh`, { revision: autoEditor.plan.revision })
    await removeDraft(autoDraftKey())
    autoEditor.saved = true
    await useAutomaticPreset({
      ...data,
      mail: { configured: autoEditor.mailConfigured },
    })
    toast('已从原任务同步最新字段，并保留已填写的预设值')
    return
  }
  if (name === 'auto-save' || name === 'auto-save-paused') {
    await prepareAutomatic(name === 'auto-save')
    return
  }
  if (name === 'auto-confirm-save') {
    await confirmAutomatic(el as HTMLButtonElement)
    return
  }
  if (name === 'auto-pause' || name === 'auto-resume') {
    const enable = name === 'auto-resume'
    await request(`/api/automations/${el.dataset.id}/toggle`, { enabled: enable })
    toast(enable ? '已启动自动签到' : '已暂停后续自动签到')
    await automationPage()
    return
  }
  if (name === 'close-modal') {
    closeModal()
    return
  }
  if (name === 'nav-studio') {
    await openStudio()
    return
  }
  if (name === 'nav-tasks' || name === 'nav-manual' || name === 'done') {
    closeModal()
    await saveCurrent()
    releaseUrls()
    schema = null
    autoEditor = null
    view = name === 'nav-manual' || (name === 'done' && view === 'manual')
      ? 'manual'
      : 'tasks'
    me = await request('/api/auth/me')
    tokenValid()
      ? await loadTasks()
      : welcome()
    return
  }
  if (name === 'nav-history') {
    await historyPage()
    return
  }
  if (name === 'help') {
    modal('使用工作台', '<div class="help-content"><h3>普通任务（接龙 / 签到 / 非循环打卡）</h3><p>在“我的任务”或“手动添加”中打开任务，实时读取表单、填写并预览后手动确认提交。可随时通过“我的已有记录”查看本人已提交内容及上传的文件、图片、视频和音频，可编辑的记录可直接载入修改。</p><h3>独立自动签到</h3><p>在“自动签到”页添加周期打卡并保存一套固定预设数据（署名、字段、附件、北京时间）。每天到点直接使用预设数据提交，不受普通表单流程、隐私提示或表单微调影响。</p><h3>Token 状态与重新登录</h3><p>顶部栏与“自动签到”页会实时显示微信 Token 是否有效及到期时间。Token 过期后，在任意设备或邮件二维码重新扫码登录，页面与计划状态会自动恢复为有效，并在未超过当天 23:00 时补交今日签到。</p><h3>可选邮件通知</h3><p>邮箱和 SMTP 均为可选。未配置或留空时自动使用站内模式，不影响自动签到执行。</p><h3>水印相机与本地草稿</h3><p>水印相机在浏览器内合成时间、地点和经纬度水印；关闭水印可使用原图。预设附件保存在本机服务端，跨会话持续有效。</p></div>')
    return
  }
  if (name === 'login') {
    await login()
    return
  }
  if (name === 'demo') {
    await request('/api/auth/demo', {})
    me = await request('/api/auth/me')
    view = 'tasks'
    await loadTasks()
    return
  }
  if (name === 'logout') {
    const buttonEl = el as HTMLButtonElement
    buttonEl.disabled = true
    clearTimeout(saveTimer)
    try {
      await saveCurrent()
      await request('/api/auth/logout', {})
      location.replace('/')
    }
    catch (error) {
      buttonEl.disabled = false
      throw error
    }
    return
  }
  if (name === 'refresh') {
    await loadTasks()
    return
  }
  if (name === 'more') {
    page++
    await loadTasks(true)
    return
  }
  if (name.startsWith('filter-')) {
    activeFilter = name.slice(7)
    tasksPage()
    return
  }
  if (name === 'import') {
    if (!tokenValid())
      throw new Error('请先登录微信或进入演示空间。')
    modal('添加任务', `${input('任务链接 / 分享链接 / 短 ID / ThreadId', '', 'id="import-input" placeholder="粘贴任务链接或 jielong.com/s/… 分享链接"')}<p class="field-tip">支持自动跳转的分享链接，也可直接输入短 ID 或数字 ThreadId。添加后保存在“手动添加”分类，同一任务自动去重。</p>`, button('添加并打开', 'resolve-task', 'button primary'))
    return
  }
  if (name === 'resolve-task') {
    const buttonEl = el as HTMLButtonElement
    buttonEl.disabled = true
    buttonEl.textContent = '正在解析并保存…'
    try {
      const data = await request('/api/manual-threads', {
        value: $<HTMLInputElement>('#import-input').value.trim(),
      })
      view = 'manual'
      activeFilter = 'all'
      search = ''
      await openTask(data.id, 0, data.form)
      closeModal()
      toast('任务已保存到“手动添加”')
    }
    finally {
      buttonEl.disabled = false
      buttonEl.textContent = '添加并打开'
    }
    return
  }
  if (name === 'open-task') {
    await openTask(el.dataset.id!)
    return
  }
  if (name === 'edit-record') {
    await openTask(schema!.thread.id, el.dataset.id!)
    closeModal()
    return
  }
  if (name === 'records') {
    await showRecords()
    return
  }
  if (name === 'load-record-detail') {
    await loadRecordDetail(el.dataset.id || '')
    return
  }
  if (name === 'lightbox-image') {
    $('#record-lightbox')?.remove()
    const html = renderLightbox(el.dataset.src || '', el.dataset.name || '')
    if (html) {
      modalRoot.insertAdjacentHTML('beforeend', html)
      setTimeout(() => $<HTMLElement>('#record-lightbox [data-action="close-lightbox"]', modalRoot)?.focus(), 0)
    }
    return
  }
  if (name === 'close-lightbox') {
    $('#record-lightbox')?.remove()
    return
  }
  if (name === 'remove-file') {
    const ed = activeEditor()
    if (!ed)
      return
    const id = Number(el.dataset.field)
    const v = ed.draft.values.find(v => v.FieldId === id)!
    const index = Number(el.dataset.index)
    const f = v.Files[index]
    v.Files.splice(index, 1)
    const local = ed.locals.find(x => x.id === f.ClientId)
    if (local?.url)
      URL.revokeObjectURL(local.url)
    const nextLocals = ed.locals.filter(x => x.id !== f.ClientId)
    if (autoEditor)
      autoEditor.locals = nextLocals
    else
      locals = nextLocals
    changed()
    ed.rerender()
    return
  }
  if (name === 'preview-file') {
    const ed = activeEditor()
    if (!ed)
      return
    const v = ed.draft.values.find(v => v.FieldId === Number(el.dataset.field))!
    const f = v.Files[Number(el.dataset.index)]
    ed.setSelectedPreview(f.ClientId || null)
    await updatePreview()
    return
  }
  if (name === 'watermark-settings') {
    $<HTMLInputElement>('[data-watermark="time"]').focus()
    $('.preview-card').scrollIntoView({ behavior: 'smooth', block: 'center' })
    return
  }
  if (name === 'sync-location') {
    const ed = activeEditor()
    if (!ed)
      return
    const v = ed.draft.values.find(v => ed.schema.fields.find(f => f.Id === v.FieldId)?.FieldType === 16)
    if (!v || !v.Values[0])
      throw new Error('请先填写表单位置。')
    const p = JSON.parse(v.Values[0])
    ed.watermark.address = v.Texts[0] || ''
    ed.watermark.latitude = String(p.latitude ?? '')
    ed.watermark.longitude = String(p.longitude ?? '')
    changed()
    ed.rerender()
    return
  }
  if (name === 'geolocate') {
    const ed = activeEditor()
    if (!ed)
      return
    if (!navigator.geolocation)
      throw new Error('此浏览器不支持定位，请手动填写。')
    const position = await new Promise<GeolocationPosition>((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, () => reject(new Error('未获取到位置，请允许定位或手动填写。')), { enableHighAccuracy: true, timeout: 15000 }))
    const v = ed.draft.values.find(v => v.FieldId === Number(el.dataset.field))!
    v.Values = [
      JSON.stringify({ latitude: position.coords.latitude, longitude: position.coords.longitude }),
    ]
    changed()
    ed.rerender()
    toast('已填入设备坐标，请补充地点名称（坐标系由设备提供）。')
    return
  }
  if (name === 'prepare') {
    await prepare()
    return
  }
  if (name === 'submit') {
    await submit(el as HTMLButtonElement)
    return
  }
  if (name === 'export') {
    await exportImages()
    return
  }
  if (name === 'signature') {
    openSignature(Number(el.dataset.field))
    return
  }
  if (name === 'clear-signature') {
    const canvas = $<HTMLCanvasElement>('#signature-canvas')
    canvas.getContext('2d')!.clearRect(0, 0, canvas.width, canvas.height)
    return
  }
  if (name === 'save-signature') {
    const canvas = $<HTMLCanvasElement>('#signature-canvas')
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve))
    if (blob) {
      await addFiles(Number(canvas.dataset.field), [
        new File([blob], 'signature.png', { type: 'image/png' }),
      ])
      closeModal()
    }
  }
}

function openSignature(fieldId: number) {
  modal('手写签名', `<canvas id="signature-canvas" width="800" height="300" data-field="${fieldId}" aria-label="签名画布"></canvas>`, button('清空', 'clear-signature', 'button') + button('使用签名', 'save-signature', 'button primary'))
  const canvas = $<HTMLCanvasElement>('#signature-canvas')
  const ctx = canvas.getContext('2d')!
  let drawing = false
  ctx.lineWidth = 4
  ctx.lineCap = 'round'
  ctx.strokeStyle = '#172b24'
  const point = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect()
    return [(e.clientX - r.left) * canvas.width / r.width, (e.clientY - r.top) * canvas.height / r.height]
  }
  canvas.onpointerdown = (e) => {
    drawing = true
    canvas.setPointerCapture(e.pointerId)
    ctx.beginPath()
    const [x, y] = point(e)
    ctx.moveTo(x, y)
  }
  canvas.onpointermove = (e) => {
    if (drawing) {
      const [x, y] = point(e)
      ctx.lineTo(x, y)
      ctx.stroke()
    }
  }
  canvas.onpointerup = () => drawing = false
  canvas.onpointercancel = () => drawing = false
}

document.addEventListener('click', (e) => {
  const el = (e.target as Element).closest<HTMLElement>('[data-action]')
  if (!el)
    return
  if (el instanceof HTMLButtonElement && el.disabled)
    return
  e.preventDefault()
  void action(el.dataset.action!, el).catch((err) => {
    if ($('#prepare-progress'))
      closeModal()
    toast(err.message, true)
  })
})

document.addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement
  if (el.id === 'task-search') {
    search = el.value
    renderTaskCards()
    return
  }
  const ed = activeEditor()
  if (!ed)
    return
  if (autoEditor && ['auto-time', 'auto-recipient'].includes(el.id)) {
    autoEditor.plan[el.id === 'auto-time'
      ? 'time'
      : 'recipient'] = el.value
  }
  else if (el.id === 'signature-input') {
    ed.draft.signature = el.value
  }
  else if (el.id === 'number-input') {
    ed.draft.number = el.value
  }
  else if (el.dataset.watermark) {
    (ed.watermark as any)[el.dataset.watermark] = el.type === 'checkbox'
      ? el.checked
      : el.value
    void updatePreview()
  }
  else if (el.id === 'wm-enabled') {
    ed.watermark.enabled = el.checked
    ed.rerender()
  }
  else if (el.dataset.field) {
    const id = Number(el.dataset.field)
    const v = ed.draft.values.find(v => v.FieldId === id)!
    const f = ed.schema.fields.find(x => x.Id === id)!
    if (f.IsDisabled || f.IsFixed)
      return
    if (el.dataset.location) {
      const parent = $(`#field-${id}`)
      const address = $<HTMLInputElement>('[data-location="address"]', parent).value
      const lat = $<HTMLInputElement>('[data-location="latitude"]', parent).value
      const lng = $<HTMLInputElement>('[data-location="longitude"]', parent).value
      v.Texts = address
        ? [address]
        : []
      v.Values = lat !== '' && lng !== ''
        ? [
            JSON.stringify({
              latitude: Number(lat),
              longitude: Number(lng),
            }),
          ]
        : []
    }
    else if (el.dataset.structured) {
      try {
        const parsed = JSON.parse(el.value)
        Object.assign(v, parsed, { FieldId: id })
        el.setCustomValidity('')
      }
      catch {
        el.setCustomValidity('请输入有效 JSON')
      }
    }
    else if (f.FieldType < 5) {
      const parent = $(`#field-${id}`)
      v.Values = f.FieldType === 4
        ? (el.value
            ? [el.value]
            : [])
        : Array.from(parent.querySelectorAll<HTMLInputElement>('input:checked')).map(x => x.value)
      v.Texts = v.Values.map(x => f.ControlOptions.Options.find((o: any) => String(o.Value) === String(x))?.Text || '')
    }
    else {
      v.Texts = el.value !== ''
        ? [el.value]
        : []
    }
  }
  else {
    return
  }
  changed()
})

document.addEventListener('change', (e) => {
  const el = e.target as HTMLInputElement
  if (el.id === 'list-type') {
    listType = Number(el.value)
    void loadTasks().catch(e => toast(e.message, true))
  }
  if (el.dataset.upload && el.files) {
    void addFiles(Number(el.dataset.upload), Array.from(el.files)).catch(e => toast(e.message, true))
  }
})

document.addEventListener('dragover', (e) => {
  const target = (e.target as Element).closest('[data-drop]')
  if (target) {
    e.preventDefault()
    target.classList.add('dragover')
  }
})

document.addEventListener('dragleave', (e) => {
  (e.target as Element).closest('[data-drop]')?.classList.remove('dragover')
})

document.addEventListener('drop', (e) => {
  const target = (e.target as Element).closest<HTMLElement>('[data-drop]')
  if (target) {
    e.preventDefault()
    target.classList.remove('dragover')
    void addFiles(Number(target.dataset.drop), Array.from(e.dataTransfer?.files || [])).catch(e => toast(e.message, true))
  }
})

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const lightbox = $('#record-lightbox')
    if (lightbox) {
      lightbox.remove()
      return
    }
    closeModal()
  }
  if (e.key === 'Tab' && modalRoot.firstElementChild) {
    const nodes = Array.from(modalRoot.querySelectorAll<HTMLElement>('button:not(:disabled),input,textarea,select,a[href]')).filter(x => x.offsetParent !== null)
    if (e.shiftKey && document.activeElement === nodes[0]) {
      e.preventDefault()
      nodes.at(-1)?.focus()
    }
    else if (!e.shiftKey && document.activeElement === nodes.at(-1)) {
      e.preventDefault()
      nodes[0]?.focus()
    }
  }
})

document.addEventListener('submit', (e) => {
  e.preventDefault()
})

let syncingAuth = false
async function syncAuthState() {
  if (syncingAuth || me.demo || (!tokenExpired() && !me.authenticated) || document.visibilityState !== 'visible')
    return
  syncingAuth = true
  const previous = me
  const wasValid = tokenValid(previous)
  try {
    const current = await request('/api/auth/me')
    if (me !== previous || current.scope !== previous.scope)
      return
    const nowValid = tokenValid(current)
    const expiryChanged = current.expiresAt !== previous.expiresAt
    me = current
    if (!wasValid && nowValid) {
      if ($('#qr-status') || $('#mail-send-status'))
        closeModal()
      applyAuthChrome()
      toast('微信登录已恢复，Token 状态已更新')
      if (!schema && !autoEditor && view !== 'studio') {
        if (view === 'automation' || automationReturn)
          await automationPage()
        else if (view === 'history')
          await historyPage()
        else
          await loadTasks()
      }
    }
    else if (wasValid && !nowValid && tokenExpired(current)) {
      applyAuthChrome()
      if (view === 'automation' && !autoEditor && !modalRoot.firstElementChild)
        await automationPage()
    }
    else if (nowValid && expiryChanged) {
      applyAuthChrome()
      if (view === 'automation' && !autoEditor && !modalRoot.firstElementChild)
        await automationPage()
    }
    else if (tokenExpired(current)) {
      applyAuthChrome()
    }
  }
  finally {
    syncingAuth = false
  }
}

document.addEventListener('auth-expired', () => {
  if (tokenExpired() && !me.authenticated)
    return
  me = {
    ...me,
    expired: true,
    authenticated: false,
    expiresAt: null,
  }
  automationReturn = view === 'automation'
  toast('登录已失效，重新扫码后会立即更新状态。', true)
  applyAuthChrome()
  void syncAuthState().catch(() => { })
})

window.addEventListener('focus', () => {
  void syncAuthState().catch(() => { })
})
document.addEventListener('visibilitychange', () => {
  void syncAuthState().catch(() => { })
})
window.addEventListener('pagehide', () => {
  void saveCurrent()
})

async function init() {
  me = await request('/api/auth/me')
  if (tokenValid()) {
    if (automationReturn)
      await automationPage()
    else
      await loadTasks()
  }
  else if (automationReturn) {
    await automationPage()
  }
  else {
    welcome()
  }
}
void init().catch((e) => {
  welcome()
  toast(e.message, true)
})

// Token 过期时每 5 秒检查一次恢复状态（覆盖邮件二维码/跨设备登录），正常状态每 30 秒同步状态与自动签到列表
let pollCount = 0
setInterval(() => {
  pollCount++
  if (tokenExpired()) {
    void syncAuthState().catch(() => { })
    return
  }
  if (pollCount % 6 !== 0)
    return
  void syncAuthState().catch(() => { })
  if (view === 'automation' && !schema && !autoEditor && tokenValid() && !modalRoot.firstElementChild && document.visibilityState === 'visible')
    void automationPage().catch(() => { })
}, 5000)
