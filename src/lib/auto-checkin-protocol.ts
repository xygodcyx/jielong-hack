import type { Draft, Field, FormSchema, JsonObject, RecordValue, Thread } from '../shared.ts'
import { blankValue } from '../shared.ts'
import { api, AppError, query } from './api.ts'
import { uploadToCos } from './media.ts'
import { getMedia } from './store.ts'
import { resolveThreadId } from './thread-reference.ts'

export interface CheckinAvailability {
  status: 'open' | 'waiting' | 'closed'
  reason: string
}

function normalizeCheckinThread(raw: JsonObject, threadId: string): Thread {
  const ended = raw?.IsEnded === true || raw?.IsEnd === true || Number(raw?.DeleteStatus) > 0
  return {
    id: threadId,
    title: String(raw?.Subject || raw?.Title || '未命名打卡'),
    type: 5,
    author: String(raw?.Author || raw?.Nickname || ''),
    date: String(raw?.SpecialTime || raw?.DateCreated || ''),
    status: ended ? 'closed' : 'open',
    description: String(raw?.ThreadBody?.filter?.((x: JsonObject) => x.Text?.Content).map((x: JsonObject) => x.Text.Content).join('\n') || ''),
  }
}

function mediaCategory(field: Field) {
  return [8, 19, 25].includes(field.FieldType)
    ? 'Image'
    : field.FieldType === 9
      ? 'Video'
      : field.FieldType === 15
        ? 'Audio'
        : 'File'
}

function presetCountLimit(field: Field, config: JsonObject = {}) {
  const type = mediaCategory(field)
  const c = config[type] || {}
  const max = field.FieldType === 25
    ? field.MaxPhotoCount || 9
    : type === 'Image'
      ? field.MaxImageCount || c.Limit || 9
      : field.FileCountLimit?.MaxCount || c.Limit || 9
  const min = field.IsRequired
    ? (type === 'Image' && field.FieldType !== 25
        ? field.MinImageCount || 1
        : 1)
    : 0
  return {
    min,
    max: Math.min(100, Math.max(1, Number(max))),
  }
}

/**
 * 仅在首次创建自动签到计划或用户主动点击“同步任务字段”时调用。
 * 与普通接龙/签到/非循环打卡的表单读取完全隔离，不附加隐私同意阻塞。
 */
export async function loadCheckinTemplate(token: string, threadId: string): Promise<FormSchema> {
  threadId = await resolveThreadId(token, threadId)
  const simple = await api(query('/api/Thread/SimpleDetail', { threadId }), token)
  const type = Number(simple.Data?.ThreadType ?? simple.Data?.Thread?.ThreadType ?? 0)
  if (type !== 5)
    throw new AppError('循环自动签到仅适用于周期打卡任务。', 422)
  const detail = await api(query('/api/CheckIn/Detail', { threadId }), token)
  const rawThread = detail.Data?.Thread || detail.Data || {}
  const body = await api(query('/api/CheckIn/EditRecordDetail', {
    threadId,
    recordId: 0,
    fillNumber: 0,
  }), token)
  const form = body.Data
  const settings = form?.CheckInSetting || form?.Setting || form?.RecordSetting || form?.FeedBackSetting
  if (!Array.isArray(settings?.Settings))
    throw new AppError('此打卡任务的字段结构暂未识别，请使用官网查看。', 422, 'UNSUPPORTED_SCHEMA')
  const fields: Field[] = settings.Settings
  const base = form.CheckInRecord || {}
  return {
    thread: normalizeCheckinThread(rawThread, threadId),
    fields,
    values: fields.map(blankValue),
    signature: String(base.Signature || form.Signature || ''),
    number: String(base.Number || form.Number || ''),
    recordId: 0,
    itemId: 0,
    requireSignature: settings.Signature?.IsRequired !== false,
    requireNumber: !!form.IsEnabledNumber,
    numberLabel: form.NumberName || '编号 / 学号',
    uploadConfig: form.UploadConfig || rawThread.UploadConfig || {},
    canSubmit: true,
    unavailableReason: '',
    endpoint: '/api/CheckIn/EditRecord',
    needPrivacy: false,
  }
}

/**
 * 自动签到执行前的轻量开放状态核对：仅查 /api/CheckIn/Detail。
 * 不拉取 EditRecordDetail，不做表单哈希对比，不校验个人信息使用说明。
 */
export async function checkCheckinAvailability(token: string, threadId: string): Promise<CheckinAvailability> {
  const detail = await api(query('/api/CheckIn/Detail', { threadId }), token)
  const rawThread = detail.Data?.Thread || detail.Data || {}
  const state = detail.Data?.CheckIn || detail.Data?.CheckInInfo || {}
  if (rawThread.IsEnded === true || rawThread.IsEnd === true || Number(rawThread.DeleteStatus) > 0 || state.IsEnd === true || state.IsEnded === true) {
    return {
      status: 'closed',
      reason: '任务已结束，自动签到已停止。',
    }
  }
  if (rawThread.AllowAttend === false || state.AllowAttend === false || state.CheckInStatus?.AllowCheckIn === false) {
    return {
      status: 'waiting',
      reason: String(state.CheckInStatus?.CheckInMsg || state.Reason || '任务暂未开放，稍后重试。'),
    }
  }
  return {
    status: 'open',
    reason: '',
  }
}

/**
 * 保存或启动自动签到计划时，仅按本机保存的计划字段校验预设数据，
 * 不依赖实时开放状态，也不校验隐私弹窗或实时表单哈希。
 */
export function validateAutoPreset(schema: FormSchema, draft: Draft): Draft {
  if (!draft || !Array.isArray(draft.values))
    throw new AppError('预设数据不完整。')
  if (schema.requireSignature && !draft.signature?.trim())
    throw new AppError('请填写署名。')
  if (schema.requireNumber && !draft.number?.trim())
    throw new AppError(`请填写${schema.numberLabel}。`)
  if ((draft.signature || '').length > 200 || (draft.number || '').length > 200)
    throw new AppError('署名或编号过长。')
  if (new Set(draft.values.map(v => v.FieldId)).size !== draft.values.length)
    throw new AppError('预设表单存在重复字段。')
  if (draft.values.some(v => !schema.fields.some(f => f.Id === v.FieldId)))
    throw new AppError('预设字段与当前计划不匹配，请重新打开编辑。')
  const normalized: RecordValue[] = []
  for (const field of schema.fields) {
    const old = schema.values.find(v => v.FieldId === field.Id) || blankValue(field)
    const v = structuredClone(draft.values.find(v => v.FieldId === field.Id) || old)
    if (field.IsDisabled || field.IsFixed) {
      normalized.push(structuredClone({
        ...old,
        FieldId: field.Id,
        FieldType: field.FieldType,
        FieldName: field.Name,
      }))
      continue
    }
    if (![v.Values, v.Texts, v.Files].every(Array.isArray))
      throw new AppError(`「${field.Name}」数据格式错误。`)
    const hasValue = v.Files.length > 0 || v.Values.some(x => x !== '' && x != null) || v.Texts.some(x => x !== '' && x != null) || !!v.OtherValue || !!v.FillInMatrixFieldValues?.length || !!v.MatrixValues?.length || !!v.CustomTableValues?.length || !!v.MatrixFormValues?.length
    if (field.IsRequired && !field.IsHidden && ![12, 13, 14].includes(field.FieldType) && !hasValue)
      throw new AppError(`请填写「${field.Name}」。`)
    if ([0, 1, 2, 3, 4].includes(field.FieldType)) {
      const options = field.ControlOptions?.Options || []
      if (v.Values.some(x => !options.some((o: JsonObject) => String(o.Value) === String(x))))
        throw new AppError(`「${field.Name}」包含无效选项。`)
      if ([0, 2, 4].includes(field.FieldType) && v.Values.length > 1)
        throw new AppError(`「${field.Name}」只能选择一项。`)
      const min = Number(field.ControlOptions?.MinSelectCount) || 0
      const max = Number(field.ControlOptions?.MaxSelectCount) || 0
      if (hasValue && (v.Values.length < min || (max > 0 && v.Values.length > max)))
        throw new AppError(`「${field.Name}」选项数量不符合要求。`)
      v.Texts = v.Values.map(x => options.find((o: JsonObject) => String(o.Value) === String(x)).Text)
    }
    if (field.FieldType === 6 && hasValue) {
      const n = Number(v.Texts[0])
      if (v.Texts[0] === '' || !Number.isFinite(n) || (field.IsLimitation && (n < Number(field.MinNum) || n > Number(field.MaxNum))))
        throw new AppError(`「${field.Name}」数字超出范围。`)
      v.Texts = [n]
    }
    if (field.FieldType === 5 && hasValue) {
      const len = String(v.Texts[0] || '').length
      if (len < Number(field.MinLength || 0) || (field.MaxLength > 0 && len > field.MaxLength))
        throw new AppError(`「${field.Name}」文字长度不符合要求。`)
    }
    if (field.FieldType === 16 && hasValue) {
      let loc: JsonObject
      try {
        loc = JSON.parse(v.Values[0])
      }
      catch {
        throw new AppError(`「${field.Name}」经纬度格式错误。`)
      }
      if (typeof loc.latitude !== 'number' || typeof loc.longitude !== 'number' || !Number.isFinite(loc.latitude) || !Number.isFinite(loc.longitude) || Math.abs(loc.latitude) > 90 || Math.abs(loc.longitude) > 180 || !String(v.Texts[0] || '').trim())
        throw new AppError(`「${field.Name}」请填写有效地址和经纬度。`)
    }
    if ([8, 9, 10, 15, 19, 25].includes(field.FieldType)) {
      const { min, max } = presetCountLimit(field, schema.uploadConfig)
      if (v.Files.length < min || v.Files.length > max)
        throw new AppError(`「${field.Name}」需要 ${min}–${max} 个文件。`)
    }
    v.FieldId = field.Id
    v.FieldType = field.FieldType
    v.FieldName = field.Name
    v.HasValue = hasValue
    normalized.push(v)
  }
  return {
    signature: draft.signature.trim(),
    number: draft.number.trim(),
    values: normalized,
  }
}

export function buildAutoCheckinPayload(threadId: string, draft: Draft): JsonObject {
  return {
    Id: 0,
    ThreadId: /^\d+$/.test(threadId)
      ? Number(threadId)
      : threadId,
    Number: draft.number,
    Signature: draft.signature,
    RecordValues: draft.values,
    IsNeedManualAudit: false,
    IsCurrentUser: true,
    DateTarget: '',
    MinuteTarget: -1,
    IsNameNumberComfirm: false,
  }
}

export function submitAutoCheckin(token: string, threadId: string, draft: Draft) {
  return api('/api/CheckIn/EditRecord', token, buildAutoCheckinPayload(threadId, draft))
}

export async function resolveAutoCheckinFiles(owner: string, token: string, threadId: string, allowedPreset: Draft, draft: Draft, demo = false) {
  const jobs: {
    value: RecordValue
    index: number
    media: JsonObject
  }[] = []
  for (const value of draft.values) {
    const allowed = allowedPreset.values.find(v => v.FieldId === value.FieldId)?.Files || []
    for (const [index, file] of value.Files.entries()) {
      if (file.LocalId) {
        const media = getMedia(owner, String(file.LocalId))
        if (!media)
          throw new AppError('预设附件已失效，请重新上传。')
        jobs.push({ value, index, media })
      }
      else {
        const original = allowed.find(f => !f.LocalId && f.RelativePath && f.RelativePath === file.RelativePath && String(f.TenantTypeId ?? '') === String(file.TenantTypeId ?? ''))
        if (!original)
          throw new AppError('预设附件记录不匹配，请在预设中重新上传。')
        value.Files[index] = structuredClone(original)
      }
    }
  }
  for (const job of jobs) {
    const f = job.media
    job.value.Files[job.index] = demo
      ? {
          RelativePath: `demo/${f.id}`,
          Url: f.url,
          Name: f.name,
          FileName: f.name,
          Size: f.size,
          MediaType: f.mediaType,
          Width: f.width,
          Height: f.height,
          Time: f.duration,
          TenantTypeId: 'demo',
          IsNewUpload: true,
        }
      : await uploadToCos(token, f, threadId, true)
  }
  return draft
}
