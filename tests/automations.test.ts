import type { AutomationDependencies } from '../src/lib/automations.ts'
import type { Session } from '../src/lib/store.ts'
import type { JsonObject } from '../src/shared.ts'
import process from 'node:process'
import { afterEach, expect, it, vi } from 'vitest'
import { AppError } from '../src/lib/api.ts'
import { buildAutoCheckinPayload, checkCheckinAvailability, loadCheckinTemplate, validateAutoPreset } from '../src/lib/auto-checkin-protocol.ts'
import { automationAccount, dailyCheckin, getPlan, insertDailyCheckin, plans, recoverInterruptedCheckins, saveAutomationAccount, savePlan, updateDailyCheckin } from '../src/lib/automation-store.ts'
import { automationMediaOwner, AutomationService } from '../src/lib/automations.ts'
import { beijingDate, closingAt, offsetDate, recordDate, scheduledAt, validTime } from '../src/lib/checkin-calendar.ts'
import { demoSchema } from '../src/lib/demo.ts'
import { flushNotices, mailHistory } from '../src/lib/mail.ts'
import { db, getMedia, saveMedia } from '../src/lib/store.ts'

const stamp = (time: string) => Date.parse(`2026-11-24T${time}:00+08:00`)

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const plan of plans())
    savePlan({ ...plan, enabled: false })
  db.prepare('DELETE FROM mail_outbox WHERE owner LIKE \'test-automation:%\'').run()
})

async function fixture(overrides: Partial<AutomationDependencies> = {}) {
  let now = stamp('17:00')
  let submissions = 0
  let templateLoads = 0
  let submittedDrafts: JsonObject[] = []
  const owner = `test-automation:${crypto.randomUUID()}`
  const session: Session = {
    id: crypto.randomUUID(),
    token: `Bearer fixture-${owner}`,
    expire: now + 72 * 3600000,
    accountKey: owner,
    user: { name: '测试用户' },
  }
  const schema = demoSchema('demo-checkin')
  schema.thread.id = '123456'
  schema.needPrivacy = true
  const record: JsonObject = {
    Id: '9007199254740993123',
    IsCurrentUser: true,
    CheckInTarget: '2026-11-23',
    Signature: '初始署名',
    Number: '',
    RecordValues: structuredClone(schema.values),
  }
  record.RecordValues[0].Texts = ['初始预填内容']
  record.RecordValues[1].Texts = [45]
  const dependencies: AutomationDependencies = {
    now: () => now,
    loadTemplate: async () => {
      templateLoads++
      return structuredClone(schema)
    },
    checkOpen: async () => ({ status: 'open', reason: '' }),
    find: async (_token, _thread, date) => date === '2026-11-23'
      ? structuredClone(record)
      : null,
    files: async (_owner, _token, _threadId, _allowed, draft) => draft,
    submit: async (_token, threadId, draft) => {
      submissions++
      submittedDrafts.push(buildAutoCheckinPayload(threadId, draft))
      return { Description: 'fixture success' }
    },
    ...overrides,
  }
  const service = new AutomationService(dependencies)
  const plan = await service.create(owner, session, schema.thread.id)
  const enable = (customDraft?: typeof plan.preset) => {
    const current = getPlan(plan.id, owner)
    return service.savePreset(owner, session, plan.id, {
      revision: current.revision,
      draft: structuredClone(customDraft || current.preset),
      enabled: true,
      time: '18:00',
      recipient: '',
    })
  }
  return {
    service,
    dependencies,
    owner,
    session,
    schema,
    record,
    plan,
    enable,
    clock: (time: number) => { now = time },
    submissions: () => submissions,
    templateLoads: () => templateLoads,
    submittedDrafts: () => submittedDrafts,
    resetSubmitted: () => { submittedDrafts = [] },
  }
}

it('自动签到独立协议：拒绝非周期打卡，不附加隐私阻塞，仅通过 CheckIn/Detail 检查开放状态', async () => {
  const calls: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    calls.push(url.pathname)
    if (url.pathname === '/api/Thread/SimpleDetail') {
      return Response.json({
        Type: '000001',
        Data: { ThreadType: 5 },
      })
    }
    if (url.pathname === '/api/CheckIn/Detail') {
      return Response.json({
        Type: '000001',
        Data: {
          Thread: {
            ThreadId: 999,
            Subject: '夜间打卡',
            ThreadType: 5,
            AllowAttend: true,
          },
          CheckIn: {
            CheckInStatus: { AllowCheckIn: true },
          },
        },
      })
    }
    if (url.pathname === '/api/CheckIn/EditRecordDetail') {
      return Response.json({
        Type: '000001',
        Data: {
          NeedAgreePrivacyPolicy: true,
          CheckInSetting: {
            Signature: { IsRequired: true },
            Settings: [
              {
                Id: 1,
                Name: '备注',
                FieldType: 5,
                IsRequired: true,
              },
            ],
          },
        },
      })
    }
    throw new Error(`unexpected ${url.pathname}`)
  })
  const tpl = await loadCheckinTemplate('Bearer fixture', '999')
  expect(tpl.needPrivacy).toBe(false)
  expect(tpl.canSubmit).toBe(true)
  expect(tpl.endpoint).toBe('/api/CheckIn/EditRecord')
  calls.length = 0
  const open = await checkCheckinAvailability('Bearer fixture', '999')
  expect(open.status).toBe('open')
  expect(calls).toEqual(['/api/CheckIn/Detail'])
  const validated = validateAutoPreset({ ...tpl, needPrivacy: true, canSubmit: false }, {
    signature: '张三',
    number: '',
    values: [
      {
        FieldId: 1,
        Values: [],
        Texts: ['已归寝'],
        Files: [],
        OtherValue: '',
        HasValue: true,
      },
    ],
  })
  expect(validated.signature).toBe('张三')
  const payload = buildAutoCheckinPayload('999', validated)
  expect(payload.Id).toBe(0)
  expect(payload.ThreadId).toBe(999)
  expect(payload.DateTarget).toBe('')
  expect(payload.MinuteTarget).toBe(-1)
  expect(payload.IsNameNumberComfirm).toBe(false)
  expect(payload.FeedbackItemId).toBeUndefined()
})

it('手动发送当前签到状态，使用计划邮箱、隔离账号且不触发签到', async () => {
  vi.stubEnv('SMTP_HOST', 'fixture.invalid')
  vi.stubEnv('SMTP_USER', 'sender@example.com')
  vi.stubEnv('SMTP_PASS', 'fixture-password')
  const f = await fixture()
  savePlan({
    ...getPlan(f.plan.id, f.owner),
    recipient: 'status@example.com',
  })
  expect(() => f.service.notify('other-account', f.plan.id)).toThrow('不存在')
  f.service.notify(f.owner, f.plan.id)
  expect(() => f.service.notify(f.owner, f.plan.id)).toThrow('一分钟')
  let body = ''
  await flushNotices(stamp('17:00'), async (recipient, notice) => {
    expect(recipient).toBe('status@example.com')
    body = notice.lines.join('\n')
  })
  expect(body).toContain('2026-11-24')
  expect(body).toContain('微信登录有效')
  expect(f.submissions()).toBe(0)
  expect(mailHistory(f.owner)[0]?.state).toBe('sent')
})

it('北京时间日期、午夜换日、昨日与补交截止不受服务器时区影响', () => {
  expect(beijingDate(Date.parse('2026-11-24T16:00:00Z'))).toBe('2026-11-25')
  expect(offsetDate('2026-03-01', -1)).toBe('2026-02-28')
  expect(scheduledAt('2026-11-24', '18:00')).toBe(stamp('18:00'))
  expect(closingAt('2026-11-24')).toBe(stamp('23:00'))
  expect(recordDate({ CheckInTarget: '2026-11-24T00:00:00' })).toBe('2026-11-24')
  expect(recordDate({ DateCreated: '2026-11-23T17:00:00Z' })).toBe('2026-11-24')
  expect(() => validTime('23:00')).toThrow()
  expect(() => validTime('8:00')).toThrow()
})

it('自动签到始终直接使用用户预设数据，不因原表单变化或隐私说明阻塞，跨日即使昨天失败也正常提交', async () => {
  const f = await fixture()
  expect(f.templateLoads()).toBe(1)
  const custom = structuredClone(f.plan.preset)
  custom.signature = '我的固定署名'
  custom.values[0].Texts = ['我的固定预设内容']
  custom.values[1].Texts = [60]
  await f.enable(custom)
  // 原任务表单发生变化且要求隐私同意，但自动签到执行阶段不读取 EditRecordDetail 也不拦截
  f.schema.needPrivacy = true
  f.schema.fields.push({
    Id: 99,
    Name: '新增动态字段',
    FieldType: 5,
    IsRequired: true,
  })
  f.clock(stamp('18:00'))
  await Promise.all([
    f.service.tick(),
    f.service.tick(),
  ])
  expect(f.submissions()).toBe(1)
  expect(f.templateLoads()).toBe(1)
  expect(f.submittedDrafts()[0].Signature).toBe('我的固定署名')
  expect(f.submittedDrafts()[0].RecordValues[0].Texts).toEqual(['我的固定预设内容'])
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.status).toBe('success')

  // 修改预设不影响今日已完成的记录，第二天直接按新预设提交
  const updatedPreset = structuredClone(custom)
  updatedPreset.values[0].Texts = ['更新后的固定预设']
  await f.service.savePreset(f.owner, f.session, f.plan.id, {
    revision: getPlan(f.plan.id, f.owner).revision,
    draft: updatedPreset,
    enabled: true,
    time: '18:00',
  })
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.draft.values[0].Texts).toEqual(['我的固定预设内容'])
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.status).toBe('success')

  // 第二天（上游没有昨日记录），仍直接使用用户预设数据成功提交
  f.clock(Date.parse('2026-11-25T18:00:00+08:00'))
  await f.service.tick()
  expect(f.submissions()).toBe(2)
  expect(f.templateLoads()).toBe(1)
  expect(f.submittedDrafts()[1].RecordValues[0].Texts).toEqual(['更新后的固定预设'])
  expect(dailyCheckin(f.plan.id, '2026-11-25')?.status).toBe('success')

  // 重建调度器不重复提交
  await new AutomationService(f.dependencies).tick()
  expect(f.submissions()).toBe(2)
})

it('兼容旧库中无 preset 字段的计划：自动从最近有效待办恢复预设并正常执行', async () => {
  const f = await fixture()
  const legacyId = crypto.randomUUID()
  const legacySchema = demoSchema('demo-checkin')
  legacySchema.thread.id = '777888'
  const legacyDraft = {
    signature: '旧版署名',
    number: '',
    values: structuredClone(legacySchema.values),
  }
  legacyDraft.values[0].Texts = ['旧版保存好的夜间打卡内容']
  legacyDraft.values[1].Texts = [30]
  const legacyPlan = {
    id: legacyId,
    owner: f.owner,
    thread: legacySchema.thread,
    schema: legacySchema,
    time: '18:00',
    recipient: '',
    enabled: true,
    demo: false,
    privacyHash: 'outdated-hash',
    createdAt: stamp('10:00'),
    updatedAt: stamp('10:00'),
  }
  db.prepare('INSERT INTO checkin_plans VALUES (?,?,?,?)').run(legacyId, f.owner, '777888', JSON.stringify(legacyPlan))
  insertDailyCheckin({
    planId: legacyId,
    date: '2026-11-22',
    schema: legacySchema,
    draft: legacyDraft,
    source: 'edited',
    sourceDate: '',
    status: 'success',
    message: '已完成',
    revision: 2,
  })
  insertDailyCheckin({
    planId: legacyId,
    date: '2026-11-23',
    schema: legacySchema,
    draft: { signature: '', number: '', values: legacySchema.values },
    source: 'empty',
    sourceDate: '',
    status: 'failed',
    message: '原任务需要确认个人信息使用说明，请编辑待办。',
    revision: 2,
  })
  const hydrated = getPlan(legacyId, f.owner)
  expect(hydrated.presetConfigured).toBe(true)
  expect(hydrated.preset.signature).toBe('旧版署名')
  expect(hydrated.preset.values[0].Texts).toEqual(['旧版保存好的夜间打卡内容'])
  f.clock(stamp('18:00'))
  await f.service.tick()
  expect(dailyCheckin(legacyId, '2026-11-24')?.status).toBe('success')
  expect(f.submittedDrafts().some(p => p.Signature === '旧版署名' && p.RecordValues[0].Texts[0] === '旧版保存好的夜间打卡内容')).toBe(true)
})

it('必填预设未完成不能保存或启动', async () => {
  const f = await fixture({
    find: async () => null,
  })
  expect(f.plan.presetConfigured).toBe(false)
  await expect(f.enable()).rejects.toThrow('请填写')
  await expect(f.service.toggle(f.owner, f.plan.id, true)).rejects.toThrow('请填写')
  expect(getPlan(f.plan.id).enabled).toBe(false)
})

it('未填写邮箱或邮箱配置不完整仍可启动，站内保留结果', async () => {
  const f = await fixture()
  await f.service.savePreset(f.owner, f.session, f.plan.id, {
    revision: f.plan.revision,
    draft: f.plan.preset,
    enabled: true,
    recipient: '未填写完整@',
  })
  expect(getPlan(f.plan.id).enabled).toBe(true)
  expect(getPlan(f.plan.id).recipient).toBe('')
  f.clock(stamp('18:05'))
  await f.service.tick()
  expect(f.submissions()).toBe(1)
  expect(mailHistory(f.owner)).toHaveLength(0)
})

it('今日已签到则仅记录已完成，不重复提交', async () => {
  const f = await fixture()
  f.dependencies.find = async (_token, _id, date) => date === '2026-11-24'
    ? { Id: 'today' }
    : f.record
  const service = new AutomationService(f.dependencies)
  await f.enable()
  f.clock(stamp('18:00'))
  await service.tick()
  expect(f.submissions()).toBe(0)
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.message).toContain('无需重复提交')
})

it('token 过期后重新登录：立即清除等待扫码状态并更新有效状态，未过 23:00 时补交当天，过 23:00 不补交', async () => {
  const f = await fixture()
  await f.enable()
  // 先生成今日待办并模拟 Token 过期
  f.clock(stamp('17:00'))
  await f.service.tick()
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.status).toBe('ready')
  saveAutomationAccount(f.owner, {
    ...f.session,
    expire: stamp('17:30'),
  }, true)
  f.clock(stamp('17:45'))
  await f.service.tick()
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.status).toBe('needs_login')
  expect(f.service.list(f.owner)[0]?.loginExpired).toBe(true)
  expect(f.service.authStatus(f.owner, f.session).authenticated).toBe(false)
  expect(f.service.authStatus(f.owner, f.session).expired).toBe(true)

  // 在未到 18:00 时重新登录：即使尚未触发提交，等待扫码状态和 Token 有效状态也必须立即更新
  f.clock(stamp('17:50'))
  await f.service.registerLogin(f.owner, {
    ...f.session,
    token: 'Bearer renewed-early',
    expire: stamp('22:59'),
  })
  expect(f.service.list(f.owner)[0]?.loginExpired).toBe(false)
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.status).toBe('ready')
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.message).toContain('微信登录已恢复')
  expect(f.service.authStatus(f.owner, f.session).authenticated).toBe(true)
  expect(f.service.authStatus(f.owner, f.session).expired).toBe(false)
  expect(f.service.authStatus(f.owner, f.session).expiresAt).toBe(stamp('22:59'))

  // 再次过期到 18:00 后重新登录并补交当天
  saveAutomationAccount(f.owner, { ...f.session, token: 'Bearer expired-again', expire: 0 }, true)
  f.clock(stamp('18:00'))
  await f.service.tick()
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.status).toBe('needs_login')
  expect(f.submissions()).toBe(0)
  f.clock(stamp('19:00'))
  await f.service.registerLogin(f.owner, {
    ...f.session,
    token: 'Bearer renewed',
    expire: stamp('22:59'),
  })
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.status).toBe('ready')
  await f.service.tick()
  expect(f.submissions()).toBe(1)
  expect(automationAccount(f.owner)?.token).toBe('Bearer renewed')

  const late = await fixture()
  await late.enable()
  late.clock(stamp('17:00'))
  await late.service.tick()
  late.clock(stamp('23:00'))
  await late.service.registerLogin(late.owner, late.session)
  await late.service.tick()
  expect(late.submissions()).toBe(0)
  expect(dailyCheckin(late.plan.id, '2026-11-24')?.status).toBe('missed')
  late.clock(Date.parse('2026-11-25T17:00:00+08:00'))
  await late.service.tick()
  expect(late.submissions()).toBe(0)
})

it('网络结果不明和服务提交中重启都不自动重发', async () => {
  let calls = 0
  const f = await fixture({
    submit: async () => {
      calls++
      throw new AppError('fixture network error', 502, 'NETWORK_ERROR')
    },
  })
  await f.enable()
  f.clock(stamp('18:00'))
  await f.service.tick()
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.status).toBe('unknown')
  await new AutomationService(f.dependencies).tick()
  expect(calls).toBe(1)
  const interrupted = await fixture()
  await interrupted.enable()
  interrupted.clock(stamp('17:00'))
  await interrupted.service.tick()
  updateDailyCheckin({
    ...dailyCheckin(interrupted.plan.id, '2026-11-24')!,
    status: 'submitting',
    submittedAt: stamp('18:00'),
  })
  recoverInterruptedCheckins()
  expect(dailyCheckin(interrupted.plan.id, '2026-11-24')?.status).toBe('unknown')
  interrupted.clock(stamp('18:30'))
  await interrupted.service.tick()
  expect(interrupted.submissions()).toBe(0)
})

it('并发编辑预设使用版本校验，账号隔离，保存新预设不改写已完成的当日记录', async () => {
  const f = await fixture()
  await f.enable()
  await expect(f.service.savePreset(f.owner, f.session, f.plan.id, { revision: 1, draft: f.plan.preset })).rejects.toThrow('已被更新')
  await expect(f.service.toggle('other-account', f.plan.id, true)).rejects.toThrow('不存在')
  f.clock(stamp('18:00'))
  await f.service.tick()
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.status).toBe('success')
  // 已完成后仍可更新未来预设，且不改写今日记录或 submittedAt
  const submittedAt = dailyCheckin(f.plan.id, '2026-11-24')?.submittedAt
  const nextDraft = structuredClone(f.plan.preset)
  nextDraft.values[0].Texts = ['明天生效的新预设']
  await f.service.savePreset(f.owner, f.session, f.plan.id, {
    revision: getPlan(f.plan.id, f.owner).revision,
    draft: nextDraft,
  })
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.status).toBe('success')
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.submittedAt).toBe(submittedAt)
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.draft.values[0].Texts).toEqual(['初始预填内容'])
})

it('上传期间暂停不发送最终表单；原任务暂未开放时等待而不提交；任务结束时自动暂停', async () => {
  const f = await fixture()
  await f.enable()
  f.dependencies.files = async (_owner, _token, _threadId, _allowed, draft) => {
    savePlan({
      ...getPlan(f.plan.id),
      enabled: false,
    })
    return draft
  }
  f.clock(stamp('18:00'))
  await new AutomationService(f.dependencies).tick()
  expect(f.submissions()).toBe(0)
  expect(dailyCheckin(f.plan.id, '2026-11-24')?.status).toBe('ready')

  const waiting = await fixture({
    checkOpen: async () => ({ status: 'waiting', reason: '尚未开放' }),
  })
  await waiting.enable()
  waiting.clock(stamp('18:00'))
  await waiting.service.tick()
  expect(waiting.submissions()).toBe(0)
  expect(dailyCheckin(waiting.plan.id, '2026-11-24')?.status).toBe('waiting')

  const ended = await fixture({
    checkOpen: async () => ({ status: 'closed', reason: '任务已结束' }),
  })
  await ended.enable()
  ended.clock(stamp('18:00'))
  await ended.service.tick()
  expect(ended.submissions()).toBe(0)
  expect(getPlan(ended.plan.id).enabled).toBe(false)
  expect(dailyCheckin(ended.plan.id, '2026-11-24')?.status).toBe('failed')
})

it('预设附件绑定账号持久化，换登录会话仍可使用；拒绝借用其他账号附件', async () => {
  const f = await fixture()
  const id = crypto.randomUUID()
  saveMedia(f.session.id, id, {
    id,
    name: 'photo.jpg',
    path: '/tmp/fixture',
    size: 100,
    mediaType: 1,
    width: 10,
    height: 10,
    mime: 'image/jpeg',
  })
  const withPhoto = structuredClone(f.plan.preset)
  withPhoto.values[2].Files = [
    { LocalId: id },
  ]
  await f.enable(withPhoto)
  const retained = getPlan(f.plan.id, f.owner).preset.values[2].Files[0]
  expect(retained.LocalId).not.toBe(id)
  expect(getMedia(automationMediaOwner(f.owner), retained.LocalId)).not.toBeNull()
  await f.service.savePreset(f.owner, {
    ...f.session,
    id: crypto.randomUUID(),
  }, f.plan.id, {
    revision: getPlan(f.plan.id, f.owner).revision,
    draft: getPlan(f.plan.id, f.owner).preset,
  })
  const other = await fixture()
  const stolen = structuredClone(other.plan.preset)
  stolen.values[2].Files = [retained]
  await expect(other.enable(stolen)).rejects.toThrow('附件已失效')
})

it('登录失效邮件按凭证去重，重新登录通知与结果通知各一次', async () => {
  const previous = { host: process.env.SMTP_HOST, user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  process.env.SMTP_HOST = 'fixture.invalid'
  process.env.SMTP_USER = 'fixture@example.com'
  process.env.SMTP_PASS = 'fixture-not-a-secret'
  try {
    const f = await fixture()
    await f.enable()
    savePlan({
      ...getPlan(f.plan.id),
      recipient: 'fixture@example.com',
    })
    saveAutomationAccount(f.owner, {
      ...f.session,
      expire: stamp('17:30'),
    }, true)
    f.clock(stamp('18:00'))
    await f.service.tick()
    await f.service.tick()
    expect(mailHistory(f.owner)).toHaveLength(1)
    await f.service.registerLogin(f.owner, {
      ...f.session,
      token: 'Bearer renewed',
      expire: stamp('22:00'),
    })
    await f.service.tick()
    await f.service.tick()
    expect(mailHistory(f.owner).map(x => x.subject).sort()).toEqual(['【接龙工作台】今日签到已完成', '【接龙工作台】微信登录已恢复', '【接龙工作台】微信登录已过期'].sort())
  }
  finally {
    for (const [name, value] of Object.entries({ SMTP_HOST: previous.host, SMTP_USER: previous.user, SMTP_PASS: previous.pass })) {
      if (value === undefined)
        delete process.env[name]
      else
        process.env[name] = value
    }
  }
})

it('token 过期后即使今日已完成或已过 23:00，也会立即提醒且不改写终态', async () => {
  vi.stubEnv('SMTP_HOST', 'fixture.invalid')
  vi.stubEnv('SMTP_USER', 'fixture@example.com')
  vi.stubEnv('SMTP_PASS', 'fixture-not-a-secret')

  const completed = await fixture()
  await completed.enable()
  completed.clock(stamp('18:00'))
  await completed.service.tick()
  expect(dailyCheckin(completed.plan.id, '2026-11-24')?.status).toBe('success')
  savePlan({
    ...getPlan(completed.plan.id),
    recipient: 'completed@example.com',
  })
  saveAutomationAccount(completed.owner, {
    ...completed.session,
    expire: stamp('19:00'),
  }, true)
  completed.clock(stamp('19:30'))
  await completed.service.tick()
  await completed.service.tick()
  expect(dailyCheckin(completed.plan.id, '2026-11-24')?.status).toBe('success')
  const completedMail = mailHistory(completed.owner)
  expect(completedMail.filter(mail => mail.subject === '【接龙工作台】微信登录已过期')).toHaveLength(1)

  const late = await fixture()
  await late.enable()
  late.clock(stamp('17:00'))
  await late.service.tick()
  savePlan({
    ...getPlan(late.plan.id),
    recipient: 'late@example.com',
  })
  saveAutomationAccount(late.owner, {
    ...late.session,
    expire: stamp('22:59'),
  }, true)
  late.clock(stamp('23:30'))
  await late.service.tick()
  expect(dailyCheckin(late.plan.id, '2026-11-24')?.status).toBe('missed')
  expect(mailHistory(late.owner).map(mail => mail.subject)).toContain('【接龙工作台】微信登录已过期')
})
