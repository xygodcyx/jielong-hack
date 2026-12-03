import type { UserRecordSummary } from '../src/shared.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { renderLightbox, renderRecordCard, renderRecordsModalBody } from '../src/client/records.ts'
import { demoRecords, demoSchema } from '../src/lib/demo.ts'

const originalLocation = globalThis.location

beforeEach(() => {
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin: 'http://127.0.0.1:3210' },
  })
})

afterEach(() => {
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: originalLocation,
  })
})

describe('我的已有记录只读渲染', () => {
  it('不可编辑记录展示完整字段内容以及图片、视频、音频和文件附件，并转义危险内容', () => {
    const schema = demoSchema('demo-watermark')
    const readonlyRecord = structuredClone(demoRecords('demo-watermark')[0])
    readonlyRecord.values[5].texts = ['包含 <script>alert(1)</script> 的说明']
    readonlyRecord.files = [
      {
        url: 'https://jielong-file-cos.jielong.com/extra.docx',
        name: '附件材料.docx',
        mediaType: 3,
        size: 20480,
        extension: 'docx',
      },
      {
        url: 'javascript:alert(1)',
        name: '恶意链接.pdf',
        mediaType: 3,
        extension: 'pdf',
      },
    ]

    const html = renderRecordCard(readonlyRecord, {
      expanded: true,
      schemaFields: schema.fields,
    })

    expect(html).toContain('当前不可编辑')
    expect(html).not.toContain('data-action="edit-record"')
    expect(html).not.toContain('disabled')
    expect(html).toContain('校园签到-水印照片.webp')
    expect(html).toContain('data-action="lightbox-image"')
    expect(html).toContain('<video src="http://127.0.0.1:3210/api/demo-assets/clip.mp4"')
    expect(html).toContain('poster="http://127.0.0.1:3210/watermark-logo.webp"')
    expect(html).toContain('<audio src="http://127.0.0.1:3210/api/demo-assets/voice.wav"')
    expect(html).toContain('签到材料汇总.pdf')
    expect(html).toContain('>PDF<')
    expect(html).toContain('附件材料.docx')
    expect(html).toContain('>DOCX<')
    expect(html).toContain('示例教学楼 A 座')
    expect(html).toContain('30.5521, 104.0633')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('javascript:alert(1)')
  })

  it('可编辑记录保留编辑入口，未加载详情的记录提供按需加载按钮，字段名可按表单定义补齐', () => {
    const schema = demoSchema('demo-watermark')
    const editableRecord = demoRecords('demo-watermark')[1]
    const lazyRecord: UserRecordSummary = {
      id: '9901',
      signature: '体验用户',
      number: '',
      date: '09-28 08:00',
      editable: false,
      values: [],
      files: [],
      detailLoaded: false,
    }
    const unlabeledRecord: UserRecordSummary = {
      id: '9902',
      signature: '体验用户',
      number: '',
      date: '09-27 08:00',
      editable: false,
      values: [
        {
          fieldId: 2,
          fieldName: '字段 2',
          texts: [],
          values: ['1'],
          files: [],
        },
      ],
      files: [],
      detailLoaded: true,
    }

    const html = renderRecordsModalBody([editableRecord, lazyRecord, unlabeledRecord], {
      loadingIds: new Set<string>(),
      expandedIds: new Set(['9002', '9902']),
      schemaFields: schema.fields,
    })

    expect(html).toContain('data-action="edit-record" data-id="9002"')
    expect(html).toContain('data-action="load-record-detail" data-id="9901"')
    expect(html).toContain('签到类型')
    expect(html).toContain('日常签到')
  })

  it('图片灯箱将背景关闭按钮与内容区分离，并拦截不安全地址', () => {
    const ok = renderLightbox('https://jielong-file-cos.jielong.com/photo.jpg', '现场图.jpg')
    expect(ok).toContain('class="lightbox-backdrop" data-action="close-lightbox"')
    expect(ok).toContain('href="https://jielong-file-cos.jielong.com/photo.jpg"')
    expect(ok).not.toContain('class="lightbox-overlay" data-action="close-lightbox"')
    expect(renderLightbox('javascript:alert(1)', 'bad')).toBe('')
  })
})
