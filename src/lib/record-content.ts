import type { Field, JsonObject, RecordAttachment, RecordFieldItem, UserRecordSummary } from '../shared.ts'
import { uploadHostAllowed } from './media.ts'

const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'bmp',
  'heic',
  'heif',
  'avif',
])
const VIDEO_EXTENSIONS = new Set([
  'mp4',
  'mov',
  'webm',
  'm4v',
  'ogv',
  '3gp',
  'mkv',
  'avi',
])
const AUDIO_EXTENSIONS = new Set([
  'mp3',
  'wav',
  'm4a',
  'aac',
  'ogg',
  'flac',
  'opus',
  'amr',
])
const MEDIA_FIELD_TYPES = new Set([8, 9, 10, 15, 19, 21, 25])
const ATTACHMENT_URL_KEYS = [
  'Url',
  'url',
  'FileUrl',
  'ViewUrl',
  'DownloadUrl',
  'Src',
  'OriginalUrl',
  'OriginUrl',
  'ImageUrl',
  'VideoUrl',
  'AudioUrl',
  'WatermarkPhotoUrl',
  'FullUrl',
  'MediaUrl',
]
const THUMBNAIL_URL_KEYS = [
  'ThumbnailUrl',
  'ThumbUrl',
  'CoverUrl',
  'PosterUrl',
  'Cover',
  'SnapshotUrl',
  'FirstFrameUrl',
  'VideoCoverUrl',
  'SmallUrl',
  'PreviewUrl',
]
const WRAPPER_KEYS = [
  'File',
  'Attachment',
  'Media',
  'Image',
  'Video',
  'Audio',
  'WatermarkPhoto',
]
const VALUE_FILE_LIST_KEYS = [
  'Files',
  'WatermarkPhotoFieldValues',
  'Images',
  'Photos',
  'Videos',
  'Audios',
  'Attachments',
  'MediaFiles',
  'ImageFiles',
  'VideoFiles',
  'AudioFiles',
  'FileList',
]
const RECORD_FILE_LIST_KEYS = [
  'Files',
  'Attachments',
  'Images',
  'Photos',
  'Videos',
  'Audios',
  'MediaFiles',
  'Medias',
  'FileList',
]
const STRUCTURED_KEYS = [
  'Scores',
  'MatrixValues',
  'FillInMatrixFieldValues',
  'CustomTableValues',
  'MatrixFormValues',
]

function safeAttachmentUrl(raw: unknown): string {
  if (typeof raw !== 'string')
    return ''
  const trimmed = raw.trim()
  if (!trimmed)
    return ''
  if (trimmed.startsWith('/') && !trimmed.startsWith('//'))
    return trimmed
  const candidate = trimmed.startsWith('//')
    ? `https:${trimmed}`
    : trimmed
  try {
    const parsed = new URL(candidate)
    return parsed.protocol === 'https:'
      ? parsed.href
      : ''
  }
  catch {
    return ''
  }
}

function cleanExtension(raw: unknown): string {
  if (typeof raw !== 'string')
    return ''
  const ext = raw.trim().replace(/^\./, '').toLowerCase()
  return /^[a-z0-9]{1,12}$/.test(ext)
    ? ext
    : ''
}

function extensionFromName(name: string): string {
  const index = name.lastIndexOf('.')
  if (index <= 0 || index === name.length - 1)
    return ''
  return cleanExtension(name.slice(index + 1))
}

function fileNameFromUrl(url: string): string {
  try {
    const pathname = url.startsWith('/')
      ? url.split('?')[0]
      : new URL(url).pathname
    const segment = pathname.split('/').filter(Boolean).pop() || ''
    return decodeURIComponent(segment)
  }
  catch {
    return ''
  }
}

function positiveNumber(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) && n > 0
    ? n
    : undefined
}

function inferMediaType(raw: JsonObject, extension: string, fieldType?: number): 1 | 2 | 3 | 4 {
  const explicit = Number(raw.MediaType ?? raw.mediaType)
  if (explicit === 1 || explicit === 2 || explicit === 4)
    return explicit
  const mime = String(raw.MimeType || raw.ContentType || raw.Mime || raw.mime || '').toLowerCase()
  if (mime.startsWith('image/'))
    return 1
  if (mime.startsWith('video/'))
    return 2
  if (mime.startsWith('audio/'))
    return 4
  if (IMAGE_EXTENSIONS.has(extension))
    return 1
  if (VIDEO_EXTENSIONS.has(extension))
    return 2
  if (AUDIO_EXTENSIONS.has(extension))
    return 4
  if (explicit === 3)
    return 3
  if (fieldType != null) {
    if ([8, 19, 21, 25].includes(fieldType))
      return 1
    if (fieldType === 9)
      return 2
    if (fieldType === 15)
      return 4
  }
  return 3
}

function defaultAttachmentName(mediaType: 1 | 2 | 3 | 4) {
  return mediaType === 1
    ? '图片'
    : mediaType === 2
      ? '视频'
      : mediaType === 4
        ? '音频'
        : '文件'
}

export function normalizeAttachment(raw: unknown, fieldType?: number, depth = 0): RecordAttachment | null {
  if (depth > 3 || raw == null)
    return null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed)
      return null
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        return normalizeAttachment(JSON.parse(trimmed), fieldType, depth + 1)
      }
      catch {
        return null
      }
    }
    const url = safeAttachmentUrl(trimmed)
    if (!url)
      return null
    const guessedName = fileNameFromUrl(url)
    const extension = extensionFromName(guessedName)
    const mediaType = inferMediaType({}, extension, fieldType)
    return {
      url,
      name: guessedName || defaultAttachmentName(mediaType),
      mediaType,
      ...(extension
        ? { extension }
        : {}),
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw))
    return null
  const obj = raw as JsonObject
  let url = ''
  for (const key of ATTACHMENT_URL_KEYS) {
    url = safeAttachmentUrl(obj[key])
    if (url)
      break
  }
  if (!url && typeof obj.Host === 'string' && typeof obj.RelativePath === 'string' && uploadHostAllowed(obj.Host)) {
    try {
      url = safeAttachmentUrl(new URL(obj.RelativePath.replace(/^\/+/, ''), `${obj.Host.replace(/\/+$/, '')}/`).href)
    }
    catch { }
  }
  if (!url) {
    for (const key of WRAPPER_KEYS) {
      if (obj[key] && typeof obj[key] === 'object') {
        const inner = normalizeAttachment(obj[key], fieldType, depth + 1)
        if (inner)
          return inner
      }
    }
    return null
  }
  let thumbnailUrl = ''
  for (const key of THUMBNAIL_URL_KEYS) {
    thumbnailUrl = safeAttachmentUrl(obj[key])
    if (thumbnailUrl && thumbnailUrl !== url)
      break
    thumbnailUrl = ''
  }
  const rawName = String(obj.Name || obj.FileName || obj.OriginalName || obj.Title || '').trim()
  const urlName = fileNameFromUrl(url)
  const extension = cleanExtension(obj.Extension ?? obj.Ext) || extensionFromName(rawName) || extensionFromName(urlName)
  const mediaType = inferMediaType(obj, extension, fieldType)
  const name = rawName || urlName || defaultAttachmentName(mediaType)
  const size = positiveNumber(obj.Size ?? obj.FileSize)
  const width = positiveNumber(obj.Width)
  const height = positiveNumber(obj.Height)
  const duration = positiveNumber(obj.Time ?? obj.Duration)
  return {
    url,
    ...(thumbnailUrl
      ? { thumbnailUrl }
      : {}),
    name,
    mediaType,
    ...(size
      ? { size }
      : {}),
    ...(width
      ? { width }
      : {}),
    ...(height
      ? { height }
      : {}),
    ...(duration
      ? { duration }
      : {}),
    ...(extension
      ? { extension }
      : {}),
  }
}

function attachmentRichness(item: RecordAttachment) {
  let score = 0
  if (item.thumbnailUrl)
    score += 2
  if (item.size)
    score += 1
  if (item.duration)
    score += 1
  if (item.width && item.height)
    score += 1
  if (item.extension)
    score += 1
  if (item.name && !['图片', '视频', '音频', '文件'].includes(item.name))
    score += 2
  return score
}

export function mergeAttachments(lists: RecordAttachment[][]): RecordAttachment[] {
  const byUrl = new Map<string, RecordAttachment>()
  for (const list of lists) {
    for (const item of list) {
      const existing = byUrl.get(item.url)
      if (!existing) {
        byUrl.set(item.url, item)
      }
      else if (attachmentRichness(item) > attachmentRichness(existing)) {
        byUrl.set(item.url, {
          ...existing,
          ...item,
        })
      }
      else {
        byUrl.set(item.url, {
          ...item,
          ...existing,
        })
      }
    }
  }
  return Array.from(byUrl.values())
}

function collectAttachments(input: unknown, fieldType?: number): RecordAttachment[] {
  if (input == null)
    return []
  const items = Array.isArray(input)
    ? input
    : [input]
  const found: RecordAttachment[] = []
  for (const item of items) {
    const normalized = normalizeAttachment(item, fieldType)
    if (normalized)
      found.push(normalized)
  }
  return mergeAttachments([found])
}

function collectNestedAttachments(input: unknown, fieldType?: number, depth = 0): RecordAttachment[] {
  if (depth > 4 || input == null)
    return []
  if (Array.isArray(input)) {
    return mergeAttachments(input.map(item => collectNestedAttachments(item, fieldType, depth + 1)))
  }
  if (typeof input !== 'object')
    return []
  const obj = input as JsonObject
  const found: RecordAttachment[][] = []
  for (const key of VALUE_FILE_LIST_KEYS) {
    if (obj[key] != null)
      found.push(collectAttachments(obj[key], fieldType))
  }
  for (const [key, value] of Object.entries(obj)) {
    if (!VALUE_FILE_LIST_KEYS.includes(key) && value && typeof value === 'object')
      found.push(collectNestedAttachments(value, fieldType, depth + 1))
  }
  return mergeAttachments(found)
}

function tryJsonAttachment(value: unknown, fieldType?: number): RecordAttachment | null {
  if (typeof value !== 'string')
    return null
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}'))
    return null
  try {
    const parsed = JSON.parse(trimmed) as JsonObject
    if (parsed && typeof parsed === 'object' && (parsed.Url || parsed.FileUrl || parsed.RelativePath || parsed.MediaType != null))
      return normalizeAttachment(parsed, fieldType)
  }
  catch { }
  return null
}

function cleanTextList(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw
    : raw != null
      ? [raw]
      : []
  return list
    .filter(item => item !== '' && item != null)
    .map(item => typeof item === 'object'
      ? JSON.stringify(item)
      : String(item))
}

function cleanValueList(raw: unknown): any[] {
  const list = Array.isArray(raw)
    ? raw
    : raw != null
      ? [raw]
      : []
  return list.filter(item => item !== '' && item != null)
}

export function normalizeRecordValue(raw: JsonObject, fieldMap?: Map<number, Field>): RecordFieldItem | null {
  if (!raw || typeof raw !== 'object')
    return null
  const fieldId = Number(raw.FieldId ?? raw.Id ?? 0)
  const schemaField = fieldId
    ? fieldMap?.get(fieldId)
    : undefined
  const fieldType = raw.FieldType != null
    ? Number(raw.FieldType)
    : schemaField?.FieldType
  const fieldName = String(raw.FieldName || raw.Name || raw.Title || schemaField?.Name || (fieldId
    ? `字段 ${fieldId}`
    : '填写内容'))
  let texts = cleanTextList(raw.Texts ?? raw.Text ?? raw.ValueText)
  let values = cleanValueList(raw.Values ?? raw.Value)
  const otherValue = String(raw.OtherValue || '').trim()

  const fileGroups: RecordAttachment[][] = []
  for (const key of VALUE_FILE_LIST_KEYS) {
    if (raw[key] != null)
      fileGroups.push(collectAttachments(raw[key], fieldType))
  }

  const structured: JsonObject = {}
  for (const key of STRUCTURED_KEYS) {
    if (Array.isArray(raw[key]) && raw[key].length > 0) {
      structured[key] = raw[key]
      fileGroups.push(collectNestedAttachments(raw[key], fieldType))
    }
    else if (raw[key] && typeof raw[key] === 'object' && !Array.isArray(raw[key]) && Object.keys(raw[key]).length > 0) {
      structured[key] = raw[key]
      fileGroups.push(collectNestedAttachments(raw[key], fieldType))
    }
  }

  const isMediaField = fieldType != null && MEDIA_FIELD_TYPES.has(fieldType)
  if (isMediaField) {
    const extractedFromValues: RecordAttachment[] = []
    const remainingValues: any[] = []
    for (const item of values) {
      const att = normalizeAttachment(item, fieldType)
      if (att)
        extractedFromValues.push(att)
      else
        remainingValues.push(item)
    }
    const extractedFromTexts: RecordAttachment[] = []
    const remainingTexts: string[] = []
    for (const item of texts) {
      const att = normalizeAttachment(item, fieldType)
      if (att)
        extractedFromTexts.push(att)
      else
        remainingTexts.push(item)
    }
    if (extractedFromValues.length || extractedFromTexts.length) {
      fileGroups.push(extractedFromValues, extractedFromTexts)
      values = remainingValues
      texts = remainingTexts
    }
  }
  else {
    const extractedJsonFiles: RecordAttachment[] = []
    for (const item of [
      ...values,
      ...texts,
    ]) {
      const att = tryJsonAttachment(item, fieldType)
      if (att)
        extractedJsonFiles.push(att)
    }
    if (extractedJsonFiles.length)
      fileGroups.push(extractedJsonFiles)
  }

  const files = mergeAttachments(fileGroups)

  if (!texts.length && values.length && schemaField?.ControlOptions?.Options) {
    const mapped = values
      .map(v => schemaField.ControlOptions.Options.find((o: JsonObject) => String(o.Value) === String(v))?.Text)
      .filter((x): x is string => typeof x === 'string' && x.length > 0)
    if (mapped.length)
      texts = mapped
  }

  if (fieldType === 16 && !texts.length && typeof raw.Address === 'string' && raw.Address.trim()) {
    texts = [
      raw.Address.trim(),
    ]
  }

  const hasStructured = Object.keys(structured).length > 0
  if (!texts.length && !values.length && !otherValue && !files.length && !hasStructured)
    return null

  // 布局说明类字段在没有任何实际填写和附件时跳过，避免干扰展示
  if (fieldType != null && [12, 13, 14].includes(fieldType) && !files.length && !otherValue && !hasStructured)
    return null

  return {
    fieldId,
    fieldName,
    ...(fieldType != null && Number.isFinite(fieldType)
      ? { fieldType }
      : {}),
    texts,
    values,
    ...(otherValue
      ? { otherValue }
      : {}),
    files,
    ...(hasStructured
      ? { structured }
      : {}),
  }
}

export function buildFieldMap(settings?: JsonObject): Map<number, Field> | undefined {
  const list = settings?.Settings
  if (!Array.isArray(list))
    return undefined
  const map = new Map<number, Field>()
  for (const field of list) {
    if (field && typeof field === 'object' && field.Id != null)
      map.set(Number(field.Id), field as Field)
  }
  return map
}

export function normalizeRecord(
  raw: JsonObject,
  fieldMap?: Map<number, Field>,
  fallback?: Partial<UserRecordSummary>,
): UserRecordSummary {
  const rawValues = raw.RecordValues ?? raw.Values ?? raw.Details ?? raw.RecordDetails ?? raw.FormValues
  const values: RecordFieldItem[] = Array.isArray(rawValues)
    ? rawValues
        .map(v => normalizeRecordValue(v, fieldMap))
        .filter((v): v is RecordFieldItem => v !== null)
    : []

  const knownFileUrls = new Set(values.flatMap(v => v.files.map(f => f.url)))
  const topFiles = mergeAttachments(
    RECORD_FILE_LIST_KEYS
      .filter(key => raw[key] != null)
      .map(key => collectAttachments(raw[key])),
  ).filter(file => !knownFileUrls.has(file.url))

  const content = String(raw.Content || raw.Remark || raw.Description || raw.Text || fallback?.content || '').trim()
  const checkInTarget = String(raw.CheckInTarget || raw.FillCheckInTarget || fallback?.checkInTarget || '').trim()
  const itemName = String(raw.FeedbackItemName || raw.ItemName || fallback?.itemName || '').trim()
  const rawNumber = raw.Number != null && String(raw.Number) !== ''
    ? String(raw.Number)
    : (fallback?.number || '')

  return {
    id: String(raw.Id ?? fallback?.id ?? ''),
    signature: String(raw.Signature || fallback?.signature || ''),
    number: rawNumber,
    date: String(raw.DateCreated || checkInTarget || fallback?.date || ''),
    ...(checkInTarget
      ? { checkInTarget }
      : {}),
    ...(itemName
      ? { itemName }
      : {}),
    editable: raw.EnabledEdit != null
      ? raw.EnabledEdit === true
      : Boolean(fallback?.editable),
    ...(content
      ? { content }
      : {}),
    values,
    files: topFiles,
    detailLoaded: Array.isArray(raw.RecordValues) || values.length > 0 || topFiles.length > 0 || !!content,
  }
}

export function countRecordAttachments(record: UserRecordSummary) {
  return record.files.length + record.values.reduce((sum, v) => sum + v.files.length, 0)
}

export function needsRecordDetail(raw: JsonObject, normalized: UserRecordSummary) {
  if (!Array.isArray(raw.RecordValues))
    return true
  if (normalized.values.length === 0 && normalized.files.length === 0 && !normalized.content)
    return true
  if (countRecordAttachments(normalized) === 0)
    return true
  return raw.RecordValues.some((v: JsonObject) =>
    v
    && v.HasValue === true
    && MEDIA_FIELD_TYPES.has(Number(v.FieldType))
    && (!Array.isArray(v.Files) || v.Files.length === 0),
  )
}

function mergeFieldItems(base: RecordFieldItem, detail: RecordFieldItem): RecordFieldItem {
  const texts = detail.texts.length >= base.texts.length
    ? detail.texts
    : base.texts
  const values = detail.values.length >= base.values.length
    ? detail.values
    : base.values
  const files = mergeAttachments([detail.files, base.files])
  const fieldName = detail.fieldName && !/^字段 \d+$/.test(detail.fieldName)
    ? detail.fieldName
    : base.fieldName
  const fieldType = detail.fieldType ?? base.fieldType
  const otherValue = detail.otherValue || base.otherValue
  const structured = detail.structured || base.structured
  return {
    fieldId: detail.fieldId || base.fieldId,
    fieldName,
    ...(fieldType != null
      ? { fieldType }
      : {}),
    texts,
    values,
    ...(otherValue
      ? { otherValue }
      : {}),
    files,
    ...(structured
      ? { structured }
      : {}),
  }
}

export function mergeUserRecords(base: UserRecordSummary, detail: UserRecordSummary): UserRecordSummary {
  const mergedValues: RecordFieldItem[] = []
  const baseById = new Map<number, RecordFieldItem>()
  const baseExtras: RecordFieldItem[] = []
  for (const item of base.values) {
    if (item.fieldId)
      baseById.set(item.fieldId, item)
    else
      baseExtras.push(item)
  }

  const usedIds = new Set<number>()
  for (const item of detail.values) {
    const match = item.fieldId
      ? baseById.get(item.fieldId)
      : undefined
    if (match) {
      usedIds.add(item.fieldId)
      mergedValues.push(mergeFieldItems(match, item))
    }
    else {
      mergedValues.push(item)
    }
  }
  for (const item of base.values) {
    if (item.fieldId && !usedIds.has(item.fieldId))
      mergedValues.push(item)
  }
  if (!detail.values.length && baseExtras.length)
    mergedValues.push(...baseExtras)

  const knownUrls = new Set(mergedValues.flatMap(v => v.files.map(f => f.url)))
  const mergedFiles = mergeAttachments([detail.files, base.files]).filter(f => !knownUrls.has(f.url))

  return {
    id: base.id || detail.id,
    signature: detail.signature || base.signature,
    number: detail.number || base.number,
    date: base.date || detail.date,
    ...(base.checkInTarget || detail.checkInTarget
      ? { checkInTarget: base.checkInTarget || detail.checkInTarget }
      : {}),
    ...(base.itemName || detail.itemName
      ? { itemName: base.itemName || detail.itemName }
      : {}),
    editable: base.editable,
    ...(detail.content || base.content
      ? { content: detail.content || base.content }
      : {}),
    values: mergedValues,
    files: mergedFiles,
    detailLoaded: true,
  }
}
