import type { JsonObject, RecordValue } from '../src/shared.ts'
import { writeFile } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, assertApi } from '../src/lib/api.ts'
import { demoSchema } from '../src/lib/demo.ts'
import { createPayload, listThreads, loadSchema, recordDetail, records, validateDraft } from '../src/lib/forms.ts'
import { uploadHostAllowed, uploadToCos, validateMedia } from '../src/lib/media.ts'

let fetchSpy: { mockRestore: () => void } | undefined
afterEach(() => fetchSpy?.mockRestore())
const success = (Data: unknown) => Response.json({ Type: '000001', Data })
function mockFetch(implementation: (url: RequestInfo | URL) => Promise<Response>) {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(implementation)
}
describe('接龙和打卡协议', () => {
  it('默认仅使用官方支持的参与列表枚举，并保留原始分页', async () => {
    const calls: string[] = []
    mockFetch(async (url) => {
      calls.push(String(url))
      return Response.json({
        Type: '000001',
        Data: [
          { Id: 1, ThreadType: 90, Subject: '签到' },
          { Id: 2, ThreadType: 3, Subject: '投票' },
        ],
        Page: { PageIndex: 1, PageSize: 50, TotalRecords: 101 },
      })
    })
    const result = await listThreads('Bearer fixture')
    expect(new URL(calls[0]).searchParams.get('listType')).toBe('1')
    expect(result.threads).toHaveLength(1)
    expect(result.page.TotalRecords).toBe(101)
    await expect(listThreads('Bearer fixture', 1, 0)).rejects.toThrow('任务来源')
  })
  it('按水印修改抓包使用 FieldType=25、Files 和已有记录 ID', () => {
    const schema = demoSchema('demo-watermark', 123)
    schema.thread.id = '123456'
    const attachment = {
      RelativePath: 'fixture/photo.jpg',
      Url: 'https://jielong-file-cos.jielong.com/fixture.jpg',
      MediaType: 1,
      TenantTypeId: '300216',
    }
    const draft = {
      signature: '测试用户',
      number: '',
      values: schema.values.map(v => ({ ...v })),
    }
    draft.values[0].Files = [attachment]
    const payload = createPayload({
      ...schema,
      base: { EditToken: 'fresh-fixture-edit-token' },
    }, draft)
    expect(payload.Id).toBe(123)
    expect(payload.RecordValues[0].Files).toEqual([attachment])
    expect(payload.EditToken).toBe('fresh-fixture-edit-token')
    expect(payload.RecordValues[0].WatermarkPhotoFieldValues).toBeUndefined()
    expect(schema.endpoint).toBe('/api/FeedBack/AttendFeedBack')
  })
  it('打卡读取独立表单，保留超出安全整数范围的字符串 ID', async () => {
    const id = '9007199254740993123'
    const calls: URL[] = []
    const value: RecordValue = {
      FieldId: 1,
      Values: ['{"latitude":1.2,"longitude":3.4}'],
      Texts: ['测试地点'],
      Files: [],
      OtherValue: '',
      HasValue: true,
    }
    mockFetch(async (url) => {
      const parsed = new URL(String(url))
      calls.push(parsed)
      if (parsed.pathname.endsWith('/SimpleDetail'))
        return success({ ThreadType: 5 })
      if (parsed.pathname.endsWith('/Detail')) {
        return success({
          Thread: {
            ThreadId: 123,
            Subject: '周期打卡',
            ThreadType: 5,
            AllowAttend: true,
          },
          CheckIn: {
            CheckInStatus: { AllowCheckIn: false },
          },
        })
      }
      return success({
        Subject: '周期打卡',
        IsEnabledNumber: true,
        NumberName: '学号',
        CheckInSetting: {
          Signature: { IsRequired: true },
          Settings: [
            { Id: 1, Name: '位置', FieldType: 16 },
          ],
        },
        CheckInRecord: {
          Id: id,
          IsCurrentUser: true,
          EnabledEdit: true,
          EditToken: 'new-edit-token',
          Signature: '测试用户',
          Number: 10,
          RecordValues: [value],
        },
      })
    })
    const schema = await loadSchema('Bearer fixture', '123', id)
    expect(schema.recordId).toBe(id)
    expect(calls[2].pathname).toBe('/api/CheckIn/EditRecordDetail')
    expect(calls[2].searchParams.get('recordId')).toBe(id)
    const payload = createPayload(schema, { signature: schema.signature, number: schema.number, values: schema.values })
    expect(payload.Id).toBe(id)
    expect(payload.DateTarget).toBe('')
    expect(payload.MinuteTarget).toBe(-1)
    expect(payload.IsNameNumberComfirm).toBe(false)
    expect(payload.FeedbackItemId).toBeUndefined()
    expect(schema.endpoint).toBe('/api/CheckIn/EditRecord')
    expect(payload.EditToken).toBe('new-edit-token')
  })
  it('不把 HTTP 200 的业务拒绝识别为成功', () => {
    expect(() => assertApi({ Type: '200005', Description: '已结束' })).toThrow('已结束')
    expect(() => assertApi({ Type: '100000' })).toThrow('登录已失效')
    expect(() => assertApi(null as unknown as JsonObject)).toThrow()
  })
  it('拒绝将账号凭证发往接口域名以外', async () => {
    await expect(api('https://example.com', 'Bearer fixture')).rejects.toThrow('无效的接口地址')
  })
  it('不可编辑的接龙记录也能完整展示字段内容与图片、视频、音频和文件附件，并剥离敏感字段', async () => {
    mockFetch(async (url) => {
      const parsed = new URL(String(url))
      if (parsed.pathname.endsWith('/SimpleDetail'))
        return success({ ThreadType: 0 })
      if (parsed.pathname.endsWith('/GetPagingFeedBackRecords')) {
        return success([
          {
            Id: '9007199254740993111',
            IsCurrentUser: true,
            EnabledEdit: false,
            EditToken: 'secret-edit-token-must-not-leak',
            Signature: '曹英翔',
            Number: '2026001',
            DateCreated: '09-29 14:28',
            RecordValues: [
              {
                FieldId: 1,
                FieldName: '水印相机',
                FieldType: 25,
                Texts: [],
                Values: [],
                Files: [
                  {
                    Url: 'https://jielong-file-cos.jielong.com/watermark.jpg',
                    Name: '签到水印.jpg',
                    MediaType: 1,
                    Size: 120000,
                    Width: 1080,
                    Height: 1440,
                  },
                  {
                    Url: 'javascript:alert(1)',
                    Name: 'bad.jpg',
                    MediaType: 1,
                  },
                ],
                HasValue: true,
              },
              {
                FieldId: 2,
                FieldName: '现场视频',
                FieldType: 9,
                Texts: [],
                Values: [],
                Files: [
                  {
                    Url: 'https://jielong-file-cos.jielong.com/clip.mp4',
                    CoverUrl: 'https://jielong-file-cos.jielong.com/clip-cover.jpg',
                    Name: '现场视频.mp4',
                    MediaType: 2,
                    Size: 4500000,
                    Time: 35,
                  },
                ],
                HasValue: true,
              },
              {
                FieldId: 3,
                FieldName: '附件材料',
                FieldType: 10,
                Texts: [],
                Values: [],
                Files: [
                  {
                    Url: 'https://jielong-file-cos.jielong.com/report.pdf',
                    FileName: '实验报告.pdf',
                    MediaType: 3,
                    FileSize: 512000,
                  },
                  {
                    Url: 'https://jielong-file-cos.jielong.com/memo.mp3',
                    FileName: '语音补充.mp3',
                    MediaType: 3,
                    Duration: 12,
                  },
                ],
                HasValue: true,
              },
              {
                FieldId: 4,
                FieldName: '位置',
                FieldType: 16,
                Texts: ['测试楼 A 座'],
                Values: ['{"latitude":30.55,"longitude":104.06}'],
                Files: [],
                HasValue: true,
              },
            ],
          },
          {
            Id: '9007199254740993222',
            IsCurrentUser: false,
            EnabledEdit: false,
            Signature: '其他用户',
            DateCreated: '09-29 14:30',
            RecordValues: [],
          },
        ])
      }
      throw new Error(`Unexpected URL: ${parsed.pathname}`)
    })
    const list = await records('Bearer fixture', '12345')
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe('9007199254740993111')
    expect(list[0].editable).toBe(false)
    expect(list[0].signature).toBe('曹英翔')
    expect(list[0].number).toBe('2026001')
    expect(JSON.stringify(list[0])).not.toContain('secret-edit-token')
    expect(list[0].values).toHaveLength(4)
    expect(list[0].values[0].files).toHaveLength(1)
    expect(list[0].values[0].files[0]).toMatchObject({
      url: 'https://jielong-file-cos.jielong.com/watermark.jpg',
      mediaType: 1,
      width: 1080,
      height: 1440,
    })
    expect(list[0].values[1].files[0]).toMatchObject({
      url: 'https://jielong-file-cos.jielong.com/clip.mp4',
      thumbnailUrl: 'https://jielong-file-cos.jielong.com/clip-cover.jpg',
      mediaType: 2,
      duration: 35,
    })
    expect(list[0].values[2].files).toEqual([
      expect.objectContaining({
        url: 'https://jielong-file-cos.jielong.com/report.pdf',
        name: '实验报告.pdf',
        mediaType: 3,
        extension: 'pdf',
        size: 512000,
      }),
      expect.objectContaining({
        url: 'https://jielong-file-cos.jielong.com/memo.mp3',
        name: '语音补充.mp3',
        mediaType: 4,
        extension: 'mp3',
        duration: 12,
      }),
    ])
  })
  it('列表缺少 RecordValues 时自动从详情接口补齐不可编辑记录，且拒绝读取他人记录', async () => {
    const id = '9007199254740993333'
    mockFetch(async (url) => {
      const parsed = new URL(String(url))
      if (parsed.pathname.endsWith('/SimpleDetail'))
        return success({ ThreadType: 5 })
      if (parsed.pathname.endsWith('/CheckIn/Records')) {
        return success([
          {
            Id: id,
            IsCurrentUser: true,
            EnabledEdit: false,
            Signature: '打卡用户',
            DateCreated: '09-29 18:00',
            CheckInTarget: '2026-09-29',
          },
        ])
      }
      if (parsed.pathname.endsWith('/CheckIn/RecordDetail')) {
        if (parsed.searchParams.get('recordId') === '99999') {
          return success({
            CheckInRecord: {
              Id: '99999',
              IsCurrentUser: false,
              RecordValues: [],
            },
          })
        }
        return success({
          CheckInSetting: {
            Settings: [
              { Id: 10, Name: '打卡照片', FieldType: 8 },
              { Id: 11, Name: '打卡心得', FieldType: 5 },
            ],
          },
          CheckInRecord: {
            Id: id,
            IsCurrentUser: true,
            EnabledEdit: false,
            EditToken: 'do-not-expose',
            Signature: '打卡用户',
            RecordValues: [
              {
                FieldId: 10,
                Texts: [],
                Values: [],
                Files: [
                  { Url: 'https://jielong-file-cos.jielong.com/checkin.png', Name: '打卡.png' },
                ],
              },
              {
                FieldId: 11,
                Texts: ['已完成今日打卡'],
                Values: [],
                Files: [],
              },
            ],
          },
        })
      }
      return success({})
    })
    const list = await records('Bearer fixture', '555')
    expect(list).toHaveLength(1)
    expect(list[0].editable).toBe(false)
    expect(list[0].detailLoaded).toBe(true)
    expect(list[0].values[0]).toMatchObject({
      fieldName: '打卡照片',
      fieldType: 8,
    })
    expect(list[0].values[0].files[0].mediaType).toBe(1)
    expect(list[0].values[1].texts).toEqual(['已完成今日打卡'])
    expect(JSON.stringify(list[0])).not.toContain('do-not-expose')
    await expect(recordDetail('Bearer fixture', '555', '99999')).rejects.toMatchObject({ status: 403 })
  })
  it('不可编辑接龙记录在编辑接口拒绝访问时仍保留列表返回内容，且 loadSchema 仍禁止编辑', async () => {
    const id = '88001'
    mockFetch(async (url) => {
      const parsed = new URL(String(url))
      if (parsed.pathname.endsWith('/SimpleDetail'))
        return success({ ThreadType: 0 })
      if (parsed.pathname.endsWith('/FeedBack/ThreadDetail')) {
        return success({
          Thread: { ThreadId: 777, Subject: '不可编辑任务', ThreadType: 0 },
        })
      }
      if (parsed.pathname.endsWith('/GetPagingFeedBackRecords')) {
        return success([
          {
            Id: id,
            IsCurrentUser: true,
            EnabledEdit: false,
            Signature: '曹英翔',
            DateCreated: '09-29 14:28',
            RecordValues: [
              {
                FieldId: 1,
                FieldName: '说明',
                FieldType: 5,
                Texts: ['已提交的只读说明'],
                Values: [],
                Files: [],
              },
            ],
          },
        ])
      }
      if (parsed.pathname.endsWith('/GetEditFeedBackRecord')) {
        return Response.json({
          Type: '200001',
          Description: '该记录不可编辑',
        })
      }
      throw new Error(`Unexpected URL: ${parsed.pathname}`)
    })
    const list = await records('Bearer fixture', '777')
    expect(list).toHaveLength(1)
    expect(list[0].editable).toBe(false)
    expect(list[0].values[0].texts).toEqual(['已提交的只读说明'])
    const single = await recordDetail('Bearer fixture', '777', id)
    expect(single.values[0].texts).toEqual(['已提交的只读说明'])
    await expect(loadSchema('Bearer fixture', '777', id)).rejects.toThrow()
  })
  it('接龙列表未返回 RecordValues 时从 GetEditFeedBackRecord 只读补齐不可编辑记录及嵌套附件', async () => {
    const id = '88002'
    mockFetch(async (url) => {
      const parsed = new URL(String(url))
      if (parsed.pathname.endsWith('/SimpleDetail'))
        return success({ ThreadType: 90 })
      if (parsed.pathname.endsWith('/GetPagingFeedBackRecords')) {
        return success([
          {
            Id: id,
            IsCurrentUser: true,
            EnabledEdit: false,
            Signature: '曹英翔',
            DateCreated: '09-29 14:28',
            Files: [
              { Url: 'https://jielong-file-cos.jielong.com/extra.docx', Name: '补充文档.docx' },
            ],
          },
        ])
      }
      if (parsed.pathname.endsWith('/GetEditFeedBackRecord')) {
        return success({
          EnabledEdit: false,
          FeedBackSetting: {
            Settings: [
              { Id: 1, Name: '水印打卡', FieldType: 25 },
              {
                Id: 2,
                Name: '类型',
                FieldType: 0,
                ControlOptions: {
                  Options: [
                    { Value: '1', Text: '日常' },
                  ],
                },
              },
            ],
          },
          FeedBackRecord: {
            Id: id,
            IsCurrentUser: true,
            EnabledEdit: false,
            EditToken: 'hidden-token',
            Signature: '曹英翔',
            RecordValues: [
              {
                FieldId: 1,
                Texts: [],
                Values: [],
                Files: [],
                WatermarkPhotoFieldValues: [
                  {
                    File: { Url: 'https://jielong-file-cos.jielong.com/wm.webp', Name: '水印.webp' },
                  },
                ],
              },
              {
                FieldId: 2,
                Texts: [],
                Values: ['1'],
                Files: [],
              },
            ],
          },
        })
      }
      throw new Error(`Unexpected URL: ${parsed.pathname}`)
    })
    const list = await records('Bearer fixture', '778')
    expect(list).toHaveLength(1)
    expect(list[0].editable).toBe(false)
    expect(list[0].values[0]).toMatchObject({
      fieldName: '水印打卡',
      fieldType: 25,
    })
    expect(list[0].values[0].files).toEqual([
      expect.objectContaining({
        url: 'https://jielong-file-cos.jielong.com/wm.webp',
        mediaType: 1,
      }),
    ])
    expect(list[0].values[1].texts).toEqual(['日常'])
    expect(list[0].files).toEqual([
      expect.objectContaining({
        url: 'https://jielong-file-cos.jielong.com/extra.docx',
        mediaType: 3,
        extension: 'docx',
      }),
    ])
    expect(JSON.stringify(list[0])).not.toContain('hidden-token')
  })
})
describe('表单验证与媒体上传', () => {
  function filled() {
    const schema = demoSchema('demo-watermark')
    const draft = {
      signature: '测试用户',
      number: '',
      values: structuredClone(schema.values),
    }
    draft.values.find(x => x.FieldId === 2)!.Values = ['1']
    const location = draft.values.find(x => x.FieldId === 5)!
    location.Values = ['{"latitude":1.2,"longitude":3.4}']
    location.Texts = ['测试地点']
    return { schema, draft }
  }
  it('拒绝缺失必填字段、伪造选项、无效坐标与过多图片', () => {
    const { schema, draft } = filled()
    expect(validateDraft(schema, draft).values[1].Texts).toEqual(['日常签到'])
    draft.values[1].Values = ['does-not-exist']
    expect(() => validateDraft(schema, draft)).toThrow('无效选项')
    draft.values[1].Values = ['1']
    draft.values[4].Values = ['{"latitude":100,"longitude":0}']
    expect(() => validateDraft(schema, draft)).toThrow('有效地址和经纬度')
    draft.values[4].Values = ['{"latitude":1,"longitude":0}']
    draft.values[0].Files = Array.from({ length: 10 }, () => ({ LocalId: 'fixture' }))
    expect(() => validateDraft(schema, draft)).toThrow('0–9')
  })
  it('禁止覆盖只读字段', () => {
    const { schema, draft } = filled()
    schema.fields[5].IsDisabled = true
    draft.values[5].Texts = ['覆盖']
    expect(() => validateDraft(schema, draft)).toThrow('不可修改')
  })
  it('拒绝视频超时长、类型错误以及存储地址重定向', () => {
    const schema = demoSchema('demo-watermark')
    expect(() => validateMedia({ mediaType: 2, size: 100, duration: 121 }, schema.fields[3], schema)).toThrow('时长')
    expect(() => validateMedia({ mediaType: 3, size: 100 }, schema.fields[0], schema)).toThrow('类型')
    expect(uploadHostAllowed('https://jielong-file-cos.jielong.com')).toBe(true)
    expect(uploadHostAllowed('https://jielong.com.evil.test')).toBe(false)
    expect(uploadHostAllowed('http://127.0.0.1:3210')).toBe(false)
  })
  it('使用新 COS 凭证，存储上传不携带登录 Authorization', async () => {
    const { localRoot } = await import('../src/lib/store.ts')
    const path = `${localRoot}/fixture.jpg`
    await writeFile(path, 'fixture-bytes')
    const calls: {
      url: string
      options: RequestInit
    }[] = []
    const fetcher = (async (url: URL | string, options: RequestInit) => {
      calls.push({
        url: String(url),
        options,
      })
      if (calls.length === 1) {
        return success({
          Host: 'https://jielong-file-cos.jielong.com',
          Key: 'fixture',
          Policy: 'policy',
          ContentType: 'image/jpeg',
          Algorithm: 'sha1',
          Ak: 'ak',
          KeyTime: 'time',
          Signature: 'signature',
          Callback: 'callback',
        })
      }
      return success({
        RelativePath: 'fixture.jpg',
        Url: 'https://jielong-file-cos.jielong.com/fixture.jpg',
        MediaType: 1,
        Name: 'fixture.jpg',
        TenantTypeId: '300221',
      })
    }) as typeof fetch
    const file = await uploadToCos('Bearer fixture', {
      path,
      name: 'fixture.jpg',
      mime: 'image/jpeg',
      mediaType: 1,
      size: 13,
      width: 2,
      height: 2,
    }, '123', true, fetcher)
    expect(JSON.parse(calls[0].options.body as string).tenantTypeId).toBe('300221')
    expect(new Headers(calls[0].options.headers).get('authorization')).toBe('Bearer fixture')
    expect(new Headers(calls[1].options.headers).get('authorization')).toBeNull()
    expect((calls[1].options.body as FormData).get('file')).toBeInstanceOf(File)
    expect(file.IsNewUpload).toBe(true)
  })
})
