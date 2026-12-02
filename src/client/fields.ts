import type { Field, FormSchema, JsonObject, RecordValue } from '../shared.ts'
import type { WatermarkOptions } from './watermark.ts'
import { fieldLabels } from '../shared.ts'
import { esc, icon, safeUrl } from './helpers.ts'

export interface LocalFile {
  id: string
  fieldId: number
  file: File
  url?: string
  stagedId?: string
  stagedFingerprint?: string
}

export function typeLabel(n: number) {
  return n === 5
    ? '打卡'
    : n === 90
      ? '签到'
      : '接龙'
}

export const button = (label: string, action: string, cls = 'button', extra = '') => `<button type="button" class="${cls}" data-action="${action}" ${extra}>${label}</button>`
export const input = (label: string, value: unknown, attrs: string) => `<label class="input-label">${label}<input value="${esc(value)}" ${attrs}></label>`

export function fileUrl(f: JsonObject, locals: LocalFile[]): string {
  if (f.ClientId) {
    const local = locals.find(x => x.id === f.ClientId)
    if (!local)
      return ''
    return local.url ||= URL.createObjectURL(local.file)
  }
  return safeUrl(f.Url)
}

export function fieldLimits(f: Field, schema: FormSchema | null) {
  const t = [8, 19, 25].includes(f.FieldType)
    ? 'Image'
    : f.FieldType === 9
      ? 'Video'
      : f.FieldType === 15
        ? 'Audio'
        : 'File'
  const config = schema?.uploadConfig[t] || {}
  return {
    max: f.FieldType === 25
      ? f.MaxPhotoCount || 9
      : t === 'Image'
        ? f.MaxImageCount || config.Limit || 9
        : f.FileCountLimit?.MaxCount || config.Limit || 9,
    mb: config.Size || (t === 'Image'
      ? 15
      : 100),
  }
}

export function renderFieldHtml(f: Field, v: RecordValue, context: {
  schema: FormSchema
  locals: LocalFile[]
  watermark: WatermarkOptions
}) {
  const id = f.Id
  const t = f.FieldType
  const disabled = !!(f.IsDisabled || f.IsFixed)
  const dis = disabled ? 'disabled' : ''
  if (f.IsHidden)
    return ''
  if (t === 12)
    return `<div class="form-description">${esc(f.Description || f.Name)}</div>`
  if (t === 13) {
    return `<div class="form-description">${esc(f.Name)}${f.ImageDescription?.Url
      ? `<img src="${esc(safeUrl(f.ImageDescription.Url))}" alt="${esc(f.Name)}">`
      : ''}</div>`
  }
  if (t === 14)
    return '<hr class="form-divider">'
  let content = ''
  const attrs = `data-field="${id}" ${dis}`
  if (t < 5 && t >= 0) {
    const options = f.ControlOptions?.Options || []
    content = t === 4
      ? `<select ${attrs}><option value="">请选择</option>${options.map((o: JsonObject) => `<option value="${esc(o.Value)}" ${v.Values.map(String).includes(String(o.Value))
        ? 'selected'
        : ''}>${esc(o.Text)}</option>`).join('')}</select>`
      : `<div class="choice-group">${options.map((o: JsonObject) => `<label class="choice"><input type="${[1, 3].includes(t)
        ? 'checkbox'
        : 'radio'}" name="field-${id}" value="${esc(o.Value)}" ${attrs} ${v.Values.map(String).includes(String(o.Value))
        ? 'checked'
        : ''}>${o.Image?.Url
        ? `<img src="${esc(safeUrl(o.Image.Url))}" alt="">`
        : ''}<span>${esc(o.Text)}</span></label>`).join('')}</div>`
  }
  else if ([8, 9, 10, 15, 19, 25].includes(t)) {
    const l = fieldLimits(f, context.schema)
    const accept = [8, 19, 25].includes(t)
      ? 'image/jpeg,image/png,image/webp'
      : t === 9
        ? 'video/*'
        : t === 15
          ? 'audio/*'
          : Array.isArray(f.Extensions)
            ? f.Extensions.map((x: string) => `.${x.replace(/^\./, '')}`).join(',')
            : ''
    content = `${t === 25
      ? `<div class="watermark-inline"><span>${icon('layers')} ${context.watermark.enabled ? '已开启自动水印' : '保留原图'}</span>${button('编辑水印', 'watermark-settings', 'text-button')}</div>`
      : ''}<div class="media-grid">${v.Files.map((file, i) => `<div class="media-item">${[8, 19, 25].includes(t)
      ? `<button type="button" class="thumbnail-button" data-action="preview-file" data-field="${id}" data-index="${i}" aria-label="预览图片"><img src="${esc(fileUrl(file, context.locals))}" alt="${esc(file.Name || file.FileName || '已选图片')}"></button>`
      : t === 9
        ? `<video src="${esc(fileUrl(file, context.locals))}" controls preload="metadata"></video>`
        : t === 15
          ? `<audio src="${esc(fileUrl(file, context.locals))}" controls preload="metadata"></audio>`
          : `<a class="file-tile" href="${esc(fileUrl(file, context.locals))}" target="_blank" rel="noreferrer">${icon('file')}<span>${esc(file.Name || file.FileName || '文件')}</span></a>`}${!disabled
      ? button(icon('close'), 'remove-file', 'remove-file', `data-field="${id}" data-index="${i}" aria-label="移除附件"`)
      : ''}<small>${esc(file.Name || file.FileName || '已上传附件')}</small></div>`).join('')}</div>
      ${!disabled && v.Files.length < l.max
        ? `<label class="upload-area" data-drop="${id}" tabindex="0">${icon(t === 25
          ? 'layers'
          : 'upload')}<span><strong>${t === 25
          ? '选择照片，自动添加水印'
          : t === 9
            ? '选择视频'
            : t === 15
              ? '选择音频'
              : t === 19
                ? '上传签名图片'
                : '点击上传，或拖拽文件到这里'}</strong><small>最多 ${l.max} 个 · 单个不超过 ${l.mb} MB</small></span><input type="file" data-upload="${id}" accept="${accept}" ${t === 19
          ? ''
          : 'multiple'} aria-label="${esc(f.Name)}上传"></label>`
        : ''}${t === 19 && !disabled
        ? button(`${icon('edit')} 手写签名`, 'signature', 'button small', `data-field="${id}"`)
        : ''}`
  }
  else if (t === 16) {
    let loc: any = {}
    try {
      loc = JSON.parse(v.Values[0] || '{}')
    }
    catch { }
    content = `<div class="location-box">${input('地点名称 / 详细地址', v.Texts[0] || '', `data-location="address" data-field="${id}" placeholder="输入要提交的地点" ${dis}`)}<div class="two-columns">${input('纬度', loc.latitude ?? '', `type="number" step="any" min="-90" max="90" data-location="latitude" data-field="${id}" placeholder="-90 至 90" ${dis}`)}${input('经度', loc.longitude ?? '', `type="number" step="any" min="-180" max="180" data-location="longitude" data-field="${id}" placeholder="-180 至 180" ${dis}`)}</div><div class="location-actions">${!disabled
      ? button(`${icon('location')} 获取当前位置`, 'geolocate', 'text-button', `data-field="${id}"`)
      : ''}<small>坐标按表单值提交，地址可直接修改。</small></div></div>`
  }
  else if ([5, 6, 7, 11, 20, 22, 23, 27].includes(t)) {
    const type = t === 6 || t === 11
      ? 'number'
      : t === 7
        ? (f.DateType === 0
            ? 'date'
            : f.DateType === 1
              ? 'time'
              : 'datetime-local')
        : 'text'
    content = f.IsTextarea
      ? `<textarea ${attrs} rows="3" placeholder="${esc(f.Tip || '请输入')}" ${f.MaxLength
        ? `maxlength="${f.MaxLength}"`
        : ''}>${esc(v.Texts[0] || '')}</textarea>`
      : `<input ${attrs} type="${type}" value="${esc(v.Texts[0] ?? '')}" placeholder="${esc(f.Tip || '请输入')}" ${t === 6
        ? `step="any" ${f.IsLimitation
          ? `min="${Number(f.MinNum)}" max="${Number(f.MaxNum)}"`
          : ''}`
        : ''}>`
  }
  else {
    content = `<details class="advanced-field"><summary>编辑${esc(fieldLabels[t] || '结构化字段')}内容</summary><p class="muted">保留字段的数据结构，仅修改其中的值。</p><textarea ${attrs} data-structured="true" rows="7" spellcheck="false">${esc(JSON.stringify(v, null, 2))}</textarea></details>`
  }
  return `<fieldset class="form-field" id="field-${id}" ${dis}><legend>${esc(f.Name || fieldLabels[t])}${f.IsRequired ? '<span class="required">*</span>' : ''}<span class="field-type">${esc(fieldLabels[t] || '其他字段')}${disabled ? ' · 只读' : ''}</span></legend>${f.Tip && t !== 25
    ? `<p class="field-tip">${esc(f.Tip)}</p>`
    : ''}${content}</fieldset>`
}

export function renderWatermarkControls(watermark: WatermarkOptions, showSyncLocation: boolean) {
  return `<div class="wm-control-heading"><h3>水印设置</h3><label class="switch"><input id="wm-enabled" type="checkbox" ${watermark.enabled ? 'checked' : ''} aria-label="自动添加水印"><span></span></label></div><p class="field-tip">先生成水印图片，再按图片附件上传。</p>
    <div class="wm-controls ${watermark.enabled ? '' : 'dimmed'}">${input('时间（北京时间）', watermark.time, 'type="datetime-local" data-watermark="time"')}${input('地点', watermark.address, 'data-watermark="address" placeholder="输入照片上的地点"')}
    <div class="two-columns">${input('纬度', watermark.latitude, 'type="number" min="-90" max="90" step="any" data-watermark="latitude" placeholder="纬度"')}${input('经度', watermark.longitude, 'type="number" min="-180" max="180" step="any" data-watermark="longitude" placeholder="经度"')}</div>${input('自定义标题（可选）', watermark.title, 'data-watermark="title" placeholder="添加一行标题"')}
    <div class="wm-checks">${[
      ['showTime', '时间'],
      ['showAddress', '地点'],
      ['showCoordinates', '经纬度'],
    ].map(([k, label]) => `<label><input type="checkbox" data-watermark="${k}" ${(watermark as any)[k] ? 'checked' : ''}>${label}</label>`).join('')}</div>${showSyncLocation
      ? button('使用表单中的位置', 'sync-location', 'text-button')
      : ''}</div>`
}
