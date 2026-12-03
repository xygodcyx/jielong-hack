import type { Field, FormSchema, JsonObject, Thread, UserRecordSummary } from '../shared.ts'
import { Buffer } from 'node:buffer'
import { blankValue } from '../shared.ts'
import { AppError } from './api.ts'

export const demoThreads: Thread[] = [
  {
    id: 'demo-watermark',
    title: '校园日常签到',
    author: '校园事务中心',
    type: 90,
    status: 'open',
    date: '每日开放',
    description: '完成今日签到，填写信息并上传照片。',
  },
  {
    id: 'demo-event',
    title: '社团活动 · 现场记录',
    author: '学生社团',
    type: 0,
    status: 'open',
    date: '活动期间开放',
    description: '活动现场的图片与视频记录。',
  },
  {
    id: 'demo-checkin',
    title: '每日学习打卡',
    author: '学习小组',
    type: 5,
    status: 'open',
    date: '每天一次',
    description: '记录阅读进度和学习时长。',
  },
]
export function demoSchema(id: string, recordId: string | number = 0): FormSchema & {
  base: JsonObject
} {
  const match = demoThreads.find(x => x.id === id)
  if (!match)
    throw new Error('演示任务不存在')
  const thread = structuredClone(match)
  const fields: Field[] = id === 'demo-checkin'
    ? [
        {
          Id: 1,
          Name: '今天读了什么',
          FieldType: 5,
          IsRequired: true,
          IsTextarea: true,
          MaxLength: 500,
        },
        {
          Id: 2,
          Name: '学习时长（分钟）',
          FieldType: 6,
          IsRequired: true,
          IsLimitation: true,
          MinNum: 1,
          MaxNum: 1440,
        },
        {
          Id: 3,
          Name: '学习照片',
          FieldType: 8,
          MaxImageCount: 9,
        },
      ]
    : [
        {
          Id: 1,
          Name: '水印相机',
          Tip: '选择照片，自动生成时间、地点与经纬度水印。',
          FieldType: 25,
          MaxPhotoCount: 9,
          WatermarkPhotoSetting: {
            WatermarkType: 0,
            AntiCheating: { WatermarkPhoto: 7, TimeFormat: 0 },
          },
        },
        {
          Id: 2,
          Name: '签到类型',
          FieldType: 0,
          IsRequired: true,
          ControlOptions: {
            Options: [
              { Value: '1', Text: '日常签到' },
              { Value: '2', Text: '活动签到' },
            ],
          },
        },
        {
          Id: 3,
          Name: '现场图片',
          FieldType: 8,
          MaxImageCount: 9,
        },
        {
          Id: 4,
          Name: '现场视频',
          FieldType: 9,
          Duration: 120,
          FileCountLimit: { MaxCount: 3 },
        },
        {
          Id: 5,
          Name: '签到位置',
          FieldType: 16,
          IsRequired: true,
        },
        {
          Id: 6,
          Name: '补充说明',
          FieldType: 5,
          IsTextarea: true,
          MaxLength: 2000,
        },
        {
          Id: 7,
          Name: '参与项目',
          FieldType: 1,
          ControlOptions: {
            Options: [
              { Value: '1', Text: '校园活动' },
              { Value: '2', Text: '志愿服务' },
              { Value: '3', Text: '体育锻炼' },
            ],
          },
        },
        {
          Id: 8,
          Name: '附件',
          FieldType: 10,
          FileCountLimit: { MaxCount: 6 },
        },
      ]
  const recordKey = String(recordId)
  if (recordKey === '9001' || recordKey === '9101')
    throw new AppError('这条记录当前不可编辑。', 403)
  const values = fields.map(blankValue)
  if (recordKey === '9002' && id !== 'demo-checkin') {
    const choice = values.find(v => v.FieldId === 2)
    if (choice) {
      choice.Values = ['2']
      choice.Texts = ['活动签到']
      choice.HasValue = true
    }
    const loc = values.find(v => v.FieldId === 5)
    if (loc) {
      loc.Values = ['{"latitude":30.5521,"longitude":104.0633}']
      loc.Texts = ['示例学生活动中心']
      loc.HasValue = true
    }
    const note = values.find(v => v.FieldId === 6)
    if (note) {
      note.Texts = ['这是可编辑的演示记录，修改后可直接预览提交。']
      note.HasValue = true
    }
  }
  return {
    thread,
    fields,
    values,
    signature: '体验用户',
    number: '',
    recordId: recordKey === '0'
      ? 0
      : recordId,
    itemId: 0,
    requireSignature: true,
    requireNumber: false,
    numberLabel: '学号',
    canSubmit: true,
    unavailableReason: '',
    uploadConfig: {
      Image: { Size: 15 },
      Video: { Size: 100, Seconds: 120 },
      File: { Size: 30 },
      Audio: { Size: 20, Seconds: 120 },
    },
    endpoint: thread.type === 5
      ? '/api/CheckIn/EditRecord'
      : '/api/FeedBack/AttendFeedBack',
    needPrivacy: false,
    base: {},
  }
}

// 1 秒 160x90 纯色 H.264 Baseline MP4，仅用于本地演示空间播放验证
const DEMO_MP4_BASE64 = [
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMQbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAjt0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAKAAAABaAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAGzbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAQABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABXm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAR5zdGJsAAAAunN0c2QAAAAAAAAAAQAAAKphdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAKAAWgBIAAAASAAAAAAAAAABFExhdmM2My4xLjEwMiBsaWJ4MjY0AAAAAAAAAAAAAAAAGP//AAAAMGF2Y0MBQsAK/+EAGGdCwArZAo35MBEAAAMAAQAAAwACDxImSAEABWjLg8sgAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAFcAAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAEAAEAAAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAABAAAAAQAAABRzdHN6AAAAAAAAArgAAAABAAAAFHN0Y28AAAAAAAAAAQAAA0AAAABhdWR0YQAAAFltZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAACxpbHN0AAAAJKl0b28AAAAcZGF0YQAAAAEAAAAATGF2ZjYzLjEuMTAyAAAACGZyZWUAAALAbWRhdAAAAnAGBf//bNxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjIgYjM1NjA1YSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0wIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDE6MHgxMTEgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTAgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0zIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MCB3ZWlnaHRwPTAga2V5aW50PTI1MCBrZXlpbnRfbWluPTEgc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD00MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTIzLjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAABAZYiEBXxGKAALUccAMcAATU5OTk5OTk5OTk666666666666666666666666666666666666666666666666668A==',
].join('')

function buildDemoWav(): Uint8Array {
  const sampleRate = 8000
  const samples = 4000
  const dataSize = samples * 2
  const buffer = Buffer.alloc(44 + dataSize)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(36 + dataSize, 4)
  buffer.write('WAVE', 8)
  buffer.write('fmt ', 12)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * 2, 28)
  buffer.writeUInt16LE(2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(dataSize, 40)
  for (let i = 0; i < samples; i++) {
    const amplitude = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 4000)
    buffer.writeInt16LE(amplitude, 44 + i * 2)
  }
  return new Uint8Array(buffer)
}

function buildDemoPdf(): Uint8Array {
  const pdf = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 360 180] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
    '4 0 obj << /Length 62 >> stream',
    'BT /F1 14 Tf 28 110 Td (Jielong Studio Demo Attachment) Tj ET',
    'endstream endobj',
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    'xref',
    '0 6',
    '0000000000 65535 f ',
    '0000000009 00000 n ',
    '0000000058 00000 n ',
    '0000000115 00000 n ',
    '0000000241 00000 n ',
    '0000000353 00000 n ',
    'trailer << /Size 6 /Root 1 0 R >>',
    'startxref',
    '423',
    '%%EOF',
  ].join('\n')
  return new Uint8Array(Buffer.from(pdf, 'utf8'))
}

export function demoAsset(name: string): { body: Uint8Array, mime: string, fileName: string } | null {
  if (name === 'clip.mp4') {
    return {
      body: new Uint8Array(Buffer.from(DEMO_MP4_BASE64, 'base64')),
      mime: 'video/mp4',
      fileName: '现场活动视频.mp4',
    }
  }
  if (name === 'voice.wav') {
    return {
      body: buildDemoWav(),
      mime: 'audio/wav',
      fileName: '现场语音说明.wav',
    }
  }
  if (name === 'report.pdf') {
    return {
      body: buildDemoPdf(),
      mime: 'application/pdf',
      fileName: '签到材料汇总.pdf',
    }
  }
  return null
}

export function demoRecords(id: string): UserRecordSummary[] {
  if (!demoThreads.some(t => t.id === id))
    throw new AppError('演示任务不存在。', 404)
  if (id === 'demo-checkin') {
    return [
      {
        id: '9101',
        signature: '体验用户',
        number: '2026001',
        date: '09-29 18:05',
        checkInTarget: '2026-09-29',
        editable: false,
        values: [
          {
            fieldId: 1,
            fieldName: '今天读了什么',
            fieldType: 5,
            texts: ['阅读《深入理解计算机系统》第三章，整理了函数调用栈笔记。'],
            values: [],
            files: [],
          },
          {
            fieldId: 2,
            fieldName: '学习时长（分钟）',
            fieldType: 6,
            texts: ['65'],
            values: [],
            files: [],
          },
          {
            fieldId: 3,
            fieldName: '学习照片',
            fieldType: 8,
            texts: [],
            values: [],
            files: [
              {
                url: '/watermark-logo.webp',
                name: '学习笔记拍照.webp',
                mediaType: 1,
                size: 2450,
                extension: 'webp',
              },
            ],
          },
        ],
        files: [],
        detailLoaded: true,
      },
    ]
  }
  return [
    {
      id: '9001',
      signature: '体验用户',
      number: '2026001',
      date: '09-29 14:28',
      editable: false,
      values: [
        {
          fieldId: 1,
          fieldName: '水印相机',
          fieldType: 25,
          texts: [],
          values: [],
          files: [
            {
              url: '/watermark-logo.webp',
              name: '校园签到-水印照片.webp',
              mediaType: 1,
              size: 2450,
              width: 512,
              height: 512,
              extension: 'webp',
            },
          ],
        },
        {
          fieldId: 2,
          fieldName: '签到类型',
          fieldType: 0,
          texts: ['日常签到'],
          values: ['1'],
          files: [],
        },
        {
          fieldId: 3,
          fieldName: '现场图片',
          fieldType: 8,
          texts: [],
          values: [],
          files: [
            {
              url: '/watermark-logo.webp',
              name: '现场留影.webp',
              mediaType: 1,
              size: 2450,
              extension: 'webp',
            },
          ],
        },
        {
          fieldId: 4,
          fieldName: '现场视频',
          fieldType: 9,
          texts: [],
          values: [],
          files: [
            {
              url: '/api/demo-assets/clip.mp4',
              thumbnailUrl: '/watermark-logo.webp',
              name: '现场活动视频.mp4',
              mediaType: 2,
              size: 1490,
              duration: 1,
              extension: 'mp4',
            },
          ],
        },
        {
          fieldId: 5,
          fieldName: '签到位置',
          fieldType: 16,
          texts: ['示例教学楼 A 座'],
          values: ['{"latitude":30.5521,"longitude":104.0633}'],
          files: [],
        },
        {
          fieldId: 6,
          fieldName: '补充说明',
          fieldType: 5,
          texts: ['已完成现场签到与材料提交，当前记录仅供只读查看。'],
          values: [],
          files: [],
        },
        {
          fieldId: 7,
          fieldName: '参与项目',
          fieldType: 1,
          texts: ['校园活动', '志愿服务'],
          values: ['1', '2'],
          files: [],
        },
        {
          fieldId: 8,
          fieldName: '附件',
          fieldType: 10,
          texts: [],
          values: [],
          files: [
            {
              url: '/api/demo-assets/report.pdf',
              name: '签到材料汇总.pdf',
              mediaType: 3,
              size: 460,
              extension: 'pdf',
            },
            {
              url: '/api/demo-assets/voice.wav',
              name: '现场语音说明.wav',
              mediaType: 4,
              size: 8044,
              duration: 1,
              extension: 'wav',
            },
          ],
        },
      ],
      files: [],
      detailLoaded: true,
    },
    {
      id: '9002',
      signature: '体验用户',
      number: '',
      date: '09-30 09:15',
      editable: true,
      values: [
        {
          fieldId: 2,
          fieldName: '签到类型',
          fieldType: 0,
          texts: ['活动签到'],
          values: ['2'],
          files: [],
        },
        {
          fieldId: 5,
          fieldName: '签到位置',
          fieldType: 16,
          texts: ['示例学生活动中心'],
          values: ['{"latitude":30.5521,"longitude":104.0633}'],
          files: [],
        },
        {
          fieldId: 6,
          fieldName: '补充说明',
          fieldType: 5,
          texts: ['这是可编辑的演示记录，修改后可直接预览提交。'],
          values: [],
          files: [],
        },
      ],
      files: [],
      detailLoaded: true,
    },
  ]
}

export function demoRecordDetail(id: string, recordId: string): UserRecordSummary {
  const found = demoRecords(id).find(r => r.id === String(recordId))
  if (!found)
    throw new AppError('未找到这条演示记录。', 404)
  return found
}
