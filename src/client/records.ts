import type { Field, JsonObject, RecordAttachment, RecordFieldItem, UserRecordSummary } from '../shared.ts'
import { fieldLabels } from '../shared.ts'
import { button } from './fields.ts'
import { esc, icon, safeUrl } from './helpers.ts'

function formatSize(n?: number) {
  if (!n || !Number.isFinite(n) || n <= 0)
    return ''
  if (n < 1024)
    return `${n} B`
  if (n < 1024 * 1024) {
    return `${(n / 1024).toFixed(n < 10240
      ? 1
      : 0)} KB`
  }
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function formatDuration(seconds?: number) {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0)
    return ''
  const total = Math.round(seconds)
  const hours = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (hours > 0)
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  return `${mins}:${String(secs).padStart(2, '0')}`
}

function formatAttachmentMeta(file: RecordAttachment) {
  const parts: string[] = []
  if (file.duration)
    parts.push(formatDuration(file.duration))
  if (file.width && file.height && file.mediaType === 1)
    parts.push(`${file.width}×${file.height}`)
  if (file.size)
    parts.push(formatSize(file.size))
  return parts.join(' · ')
}

function enrichFieldItem(item: RecordFieldItem, schemaFields?: Field[]): RecordFieldItem {
  const schemaField = item.fieldId
    ? schemaFields?.find(f => f.Id === item.fieldId)
    : undefined
  if (!schemaField)
    return item
  const fieldName = item.fieldName && !/^字段 \d+$/.test(item.fieldName)
    ? item.fieldName
    : schemaField.Name || item.fieldName
  const fieldType = item.fieldType ?? schemaField.FieldType
  let texts = item.texts
  if (!texts.length && item.values.length && Array.isArray(schemaField.ControlOptions?.Options)) {
    const mapped = item.values
      .map(v => schemaField.ControlOptions.Options.find((o: JsonObject) => String(o.Value) === String(v))?.Text)
      .filter((x): x is string => typeof x === 'string' && x.length > 0)
    if (mapped.length)
      texts = mapped
  }
  return {
    ...item,
    fieldName,
    fieldType,
    texts,
  }
}

function renderAttachments(files: RecordAttachment[]) {
  if (!files.length)
    return ''
  const images = files.filter(f => f.mediaType === 1)
  const videos = files.filter(f => f.mediaType === 2)
  const audios = files.filter(f => f.mediaType === 4)
  const docs = files.filter(f => f.mediaType === 3)
  const sections: string[] = []

  if (images.length) {
    sections.push(`<div class="record-image-grid">${images.map((file) => {
      const url = safeUrl(file.url)
      const thumb = safeUrl(file.thumbnailUrl || file.url)
      const meta = formatAttachmentMeta(file)
      return `<figure class="record-image-card">${url
        ? `<button type="button" class="record-image-thumb" data-action="lightbox-image" data-src="${esc(url)}" data-name="${esc(file.name)}" aria-label="放大查看 ${esc(file.name)}"><img src="${esc(thumb || url)}" alt="${esc(file.name)}" loading="lazy"></button>`
        : `<div class="record-media-fallback">${icon('image')}<span>暂无法加载图片</span></div>`}<figcaption class="record-media-meta"><span class="record-media-name" title="${esc(file.name)}">${esc(file.name)}</span><span class="record-media-sub">${meta
        ? `<span>${esc(meta)}</span>`
        : ''}${url
        ? `<a href="${esc(url)}" target="_blank" rel="noreferrer">查看原图</a>`
        : ''}</span></figcaption></figure>`
    }).join('')}</div>`)
  }

  if (videos.length) {
    sections.push(`<div class="record-video-grid">${videos.map((file) => {
      const url = safeUrl(file.url)
      const poster = file.thumbnailUrl
        ? safeUrl(file.thumbnailUrl)
        : ''
      const meta = formatAttachmentMeta(file)
      return `<figure class="record-video-card">${url
        ? `<video src="${esc(url)}" ${poster
          ? `poster="${esc(poster)}"`
          : ''} controls playsinline preload="metadata"></video>`
        : `<div class="record-media-fallback">${icon('video')}<span>暂无法加载视频</span></div>`}<figcaption class="record-media-meta"><span class="record-media-name" title="${esc(file.name)}">${icon('video')}<span>${esc(file.name)}</span></span><span class="record-media-sub">${meta
        ? `<span>${esc(meta)}</span>`
        : ''}${url
        ? `<a href="${esc(url)}" target="_blank" rel="noreferrer">打开 / 下载</a>`
        : ''}</span></figcaption></figure>`
    }).join('')}</div>`)
  }

  if (audios.length) {
    sections.push(`<div class="record-audio-list">${audios.map((file) => {
      const url = safeUrl(file.url)
      const meta = formatAttachmentMeta(file)
      return `<div class="record-audio-card"><div class="record-media-meta"><span class="record-media-name" title="${esc(file.name)}">${esc(file.name)}</span><span class="record-media-sub">${meta
        ? `<span>${esc(meta)}</span>`
        : ''}${url
        ? `<a href="${esc(url)}" target="_blank" rel="noreferrer">打开 / 下载</a>`
        : ''}</span></div>${url
        ? `<audio src="${esc(url)}" controls preload="metadata"></audio>`
        : '<div class="record-media-fallback">暂无法加载音频</div>'}</div>`
    }).join('')}</div>`)
  }

  if (docs.length) {
    sections.push(`<div class="record-file-list">${docs.map((file) => {
      const url = safeUrl(file.url)
      const meta = formatAttachmentMeta(file)
      const badge = (file.extension || 'FILE').toUpperCase().slice(0, 6)
      const inner = `<span class="record-file-badge">${esc(badge)}</span><span class="record-file-info"><strong>${esc(file.name)}</strong><small>${esc(meta || '点击打开或下载文件')}</small></span><span class="record-file-action">${icon('download')}<span>打开</span></span>`
      return url
        ? `<a class="record-file-card" href="${esc(url)}" target="_blank" rel="noreferrer">${inner}</a>`
        : `<div class="record-file-card is-unavailable">${inner}</div>`
    }).join('')}</div>`)
  }

  return `<div class="record-media-section">${sections.join('')}</div>`
}

function renderFieldBody(item: RecordFieldItem) {
  const parts: string[] = []
  const t = item.fieldType

  if (t === 16) {
    let coords = ''
    const rawLoc = item.values[0]
    if (rawLoc != null) {
      try {
        const parsed = typeof rawLoc === 'string'
          ? JSON.parse(rawLoc)
          : rawLoc
        if (parsed && typeof parsed.latitude === 'number' && typeof parsed.longitude === 'number')
          coords = `${parsed.latitude}, ${parsed.longitude}`
        else if (typeof rawLoc === 'string')
          coords = rawLoc
      }
      catch {
        coords = String(rawLoc)
      }
    }
    const address = item.texts.join(' · ')
    if (address || coords) {
      parts.push(`<div class="record-location">${address
        ? `<span class="record-text">${icon('pin')} ${esc(address)}</span>`
        : ''}${coords
        ? `<code>${esc(coords)}</code>`
        : ''}</div>`)
    }
  }
  else if (t != null && t >= 0 && t <= 4) {
    const labels = item.texts.length
      ? item.texts
      : item.values.map(v => String(v))
    if (labels.length)
      parts.push(`<div class="record-tags">${labels.map(label => `<span class="record-tag">${esc(label)}</span>`).join('')}</div>`)
  }
  else {
    const displayTexts = item.texts.length
      ? item.texts
      : item.values
          .filter(v => v != null && v !== '')
          .map(v => typeof v === 'object'
            ? JSON.stringify(v)
            : String(v))
    if (displayTexts.length)
      parts.push(`<div class="record-text">${esc(displayTexts.join('\n'))}</div>`)
  }

  if (item.otherValue)
    parts.push(`<div class="record-other">其他：${esc(item.otherValue)}</div>`)

  if (item.files.length)
    parts.push(renderAttachments(item.files))

  if (item.structured) {
    parts.push(`<details class="record-structured"><summary>查看结构化内容</summary><pre>${esc(JSON.stringify(item.structured, null, 2))}</pre></details>`)
  }

  return parts.join('')
}

function summarizeRecord(record: UserRecordSummary) {
  const allFiles = [
    ...record.values.flatMap(v => v.files),
    ...record.files,
  ]
  const images = allFiles.filter(f => f.mediaType === 1).length
  const videos = allFiles.filter(f => f.mediaType === 2).length
  const audios = allFiles.filter(f => f.mediaType === 4).length
  const docs = allFiles.filter(f => f.mediaType === 3).length
  const textFields = record.values.filter(v => v.texts.length || v.values.length || v.otherValue || v.structured).length + (record.content ? 1 : 0)
  const parts: string[] = []
  if (textFields)
    parts.push(`${textFields} 项内容`)
  if (images)
    parts.push(`${images} 张图片`)
  if (videos)
    parts.push(`${videos} 个视频`)
  if (audios)
    parts.push(`${audios} 段音频`)
  if (docs)
    parts.push(`${docs} 个文件`)
  return parts.length
    ? parts.join(' · ')
    : '仅包含基础署名信息'
}

export function renderRecordCard(record: UserRecordSummary, options: {
  expanded: boolean
  loading?: boolean
  schemaFields?: Field[]
}) {
  const enrichedValues = record.values.map(item => enrichFieldItem(item, options.schemaFields))
  const hasAnyContent = Boolean(record.content || enrichedValues.length || record.files.length)
  const summary = summarizeRecord(record)
  const dateText = [
    record.date,
    record.checkInTarget && !record.date.includes(record.checkInTarget)
      ? `打卡日期 ${record.checkInTarget}`
      : '',
  ].filter(Boolean).join(' · ')

  let bodyHtml = ''
  if (options.loading) {
    bodyHtml = '<div class="record-loading"><span class="spinner small"></span><span>正在读取记录内容与附件…</span></div>'
  }
  else if (!record.detailLoaded) {
    bodyHtml = `<div class="record-load-box"><span>点击加载该条记录的填写内容和上传附件。</span>${button(`${icon('eye')} 查看记录内容`, 'load-record-detail', 'button small', `data-id="${esc(record.id)}"`)}</div>`
  }
  else {
    const fieldRows = [
      ...(record.content
        ? [`<div class="record-field-row"><div class="record-field-label"><strong>填写内容</strong></div><div class="record-field-value"><div class="record-text">${esc(record.content)}</div></div></div>`]
        : []),
      ...enrichedValues.map((item) => {
        const typeTag = item.fieldType != null
          ? fieldLabels[item.fieldType]
          : ''
        return `<div class="record-field-row"><div class="record-field-label"><strong>${esc(item.fieldName)}</strong>${typeTag
          ? `<span>${esc(typeTag)}</span>`
          : ''}</div><div class="record-field-value">${renderFieldBody(item)}</div></div>`
      }),
      ...(record.files.length
        ? [`<div class="record-field-row"><div class="record-field-label"><strong>上传附件</strong></div><div class="record-field-value">${renderAttachments(record.files)}</div></div>`]
        : []),
    ]
    const inner = hasAnyContent
      ? `<div class="record-fields">${fieldRows.join('')}</div>`
      : `<div class="record-empty-row"><span>这条记录暂无可展示的填写内容或附件。</span>${button('重新读取详情', 'load-record-detail', 'text-button', `data-id="${esc(record.id)}"`)}</div>`
    bodyHtml = `<details class="record-details" data-record-details="${esc(record.id)}" ${options.expanded ? 'open' : ''}><summary class="record-summary"><span>${esc(summary)}</span><span class="record-summary-hint">展开 / 收起</span></summary><div class="record-details-body">${inner}</div></details>`
  }

  return `<article class="record-card" data-record-id="${esc(record.id)}"><header class="record-card-header"><div class="record-card-title"><div class="record-title-line"><strong>${esc(record.signature || '我的记录')}</strong>${record.number
    ? `<span class="record-meta-chip">编号 ${esc(record.number)}</span>`
    : ''}${record.itemName
    ? `<span class="record-meta-chip">${esc(record.itemName)}</span>`
    : ''}</div><small>${esc(dateText || '已提交记录')}</small></div><div class="record-card-actions">${record.editable
    ? `<span class="badge">可编辑</span>${button(`${icon('edit')} 编辑`, 'edit-record', 'button small primary', `data-id="${esc(record.id)}"`)}`
    : '<span class="badge closed">当前不可编辑</span>'}</div></header>${bodyHtml}</article>`
}

export function renderRecordsModalBody(records: UserRecordSummary[], state: {
  loadingIds: Set<string>
  expandedIds: Set<string>
  schemaFields?: Field[]
}) {
  if (!records.length)
    return '<div class="empty-state"><h3>当前列表没有本人记录</h3><p>可新建记录，或在官网确认当前账号与权限。</p></div>'
  return `<div class="record-list">${records.map(record => renderRecordCard(record, {
    expanded: state.expandedIds.has(record.id),
    loading: state.loadingIds.has(record.id),
    schemaFields: state.schemaFields,
  })).join('')}</div>`
}

export function renderLightbox(src: string, name: string) {
  const safeSrc = safeUrl(src)
  if (!safeSrc)
    return ''
  return `<div id="record-lightbox" class="lightbox-overlay" role="dialog" aria-modal="true" aria-label="${esc(name || '图片预览')}"><button type="button" class="lightbox-backdrop" data-action="close-lightbox" aria-label="关闭图片预览"></button><div class="lightbox-dialog"><header class="lightbox-header"><span title="${esc(name)}">${esc(name || '图片预览')}</span><div class="lightbox-actions"><a class="button small" href="${esc(safeSrc)}" target="_blank" rel="noreferrer">${icon('download')} 打开原图</a>${button(icon('close'), 'close-lightbox', 'icon-button', 'aria-label="关闭图片预览"')}</div></header><div class="lightbox-stage"><img src="${esc(safeSrc)}" alt="${esc(name || '图片预览')}"></div></div></div>`
}
