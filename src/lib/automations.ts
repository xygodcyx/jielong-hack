import type { CheckinPlan, DailyCheckin } from '../automation-shared.ts'
import type { Draft, FormSchema, JsonObject } from '../shared.ts'
import type { CheckinAvailability } from './auto-checkin-protocol.ts'
import type { Session } from './store.ts'
import { createHash } from 'node:crypto'
import { runLabels } from '../automation-shared.ts'
import { blankValue } from '../shared.ts'
import { AppError } from './api.ts'
import { checkCheckinAvailability, loadCheckinTemplate, resolveAutoCheckinFiles, submitAutoCheckin, validateAutoPreset } from './auto-checkin-protocol.ts'
import { automationAccount, dailyCheckin, editableRun, getPlan, insertDailyCheckin, invalidateAutomationAccount, plans, recentCheckins, saveAutomationAccount, savePlan, updateDailyCheckin } from './automation-store.ts'
import { beijingDate, closingAt, offsetDate, scheduledAt, validTime } from './checkin-calendar.ts'
import { ownCheckin } from './checkin-records.ts'
import { demoSchema } from './demo.ts'
import { mailSettings, queueManualNotice, queueNotice, siteUrl, validEmail } from './mail.ts'
import { validateMedia } from './media.ts'
import { addHistory, getMedia, saveMedia } from './store.ts'

const terminal = new Set([
  'success',
  'failed',
  'unknown',
  'missed',
])

function publicForm(schema: FormSchema & { base?: JsonObject }): FormSchema {
  const { base: _, ...form } = schema
  return {
    ...form,
    canSubmit: true,
    needPrivacy: false,
  }
}

function publicPlan(plan: CheckinPlan) {
  const { owner: _, schema: __, preset: ___, ...data } = plan
  return data
}

export const automationMediaOwner = (owner: string) => `automation:${owner}`

function optionalRecipient(value: unknown) {
  try {
    return validEmail(value)
  }
  catch {
    return ''
  }
}

export interface AutomationDependencies {
  now: () => number
  loadTemplate: (token: string, threadId: string) => Promise<FormSchema>
  checkOpen: (token: string, threadId: string) => Promise<CheckinAvailability>
  find: typeof ownCheckin
  files: typeof resolveAutoCheckinFiles
  submit: (token: string, threadId: string, draft: Draft) => Promise<JsonObject>
}

const defaults: AutomationDependencies = {
  now: Date.now,
  loadTemplate: loadCheckinTemplate,
  checkOpen: checkCheckinAvailability,
  find: ownCheckin,
  files: resolveAutoCheckinFiles,
  submit: submitAutoCheckin,
}

export class AutomationService {
  private busy = false
  private dependencies: AutomationDependencies

  constructor(dependencies: Partial<AutomationDependencies> = {}) {
    this.dependencies = {
      ...defaults,
      ...dependencies,
    }
  }

  private loadTemplate(account: Session, id: string) {
    return account.demo
      ? Promise.resolve(publicForm(demoSchema(id)))
      : this.dependencies.loadTemplate(account.token!, id).then(publicForm)
  }

  private notice(plan: CheckinPlan, key: string, title: string, lines: string[]) {
    // 邮箱及 SMTP 均为可选；配置不完整时只保留站内状态。
    if (!plan.demo && plan.recipient && mailSettings().configured) {
      queueNotice(key, plan.owner, plan.recipient, {
        subject: `【接龙工作台】${title}`,
        title,
        lines,
        actionLabel: title.includes('登录')
          ? '扫码恢复登录'
          : '查看自动签到',
        actionUrl: `${siteUrl()}/?automation=1`,
      }, this.dependencies.now())
    }
  }

  async registerLogin(owner: string, session: Session) {
    const old = automationAccount(owner)
    const now = this.dependencies.now()
    saveAutomationAccount(owner, session, true)
    // 重新登录后立即清除当天所有计划的“等待扫码续期”状态，让站内显示与通知状态同步更新。
    if (session.token && session.expire > now) {
      const today = beijingDate(now)
      for (const plan of plans(owner)) {
        const run = dailyCheckin(plan.id, today)
        if (run && run.status === 'needs_login' && !run.submittedAt) {
          updateDailyCheckin({
            ...run,
            status: 'ready',
            message: plan.enabled && now >= scheduledAt(today, plan.time) && now < closingAt(today)
              ? '微信登录已恢复，即将核对并补交今日签到。'
              : '微信登录已恢复，等待按计划执行。',
            nextCheckAt: 0,
          })
        }
      }
    }
    if (old?.token !== session.token || old?.expire !== session.expire) {
      for (const plan of plans(owner).filter(p => p.enabled)) {
        this.notice(plan, `login:${owner}:${session.expire}:${plan.recipient}`, '微信登录已恢复', [
          '已保存此次扫码返回的登录凭证，自动签到继续运行。',
          `本次登录有效期至：${new Date(session.expire).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}（北京时间）。`,
          '若今天已到签到时间且尚未到 23:00，会核对今日记录后补交；不会补交往日记录。',
        ])
      }
    }
  }

  async create(owner: string, session: Session, threadId: string) {
    const existing = plans(owner).find(plan => plan.thread.id === threadId)
    if (existing)
      return existing
    if (plans(owner).length >= 50)
      throw new AppError('最多保存 50 个自动签到计划。')
    const form = await this.loadTemplate(session, threadId)
    if (form.thread.type !== 5)
      throw new AppError('循环自动签到仅适用于周期打卡任务。', 422)
    saveAutomationAccount(owner, session)
    const now = this.dependencies.now()
    const yesterday = offsetDate(beijingDate(now), -1)
    let initialRecord: JsonObject | null = null
    if (!session.demo && session.token) {
      try {
        initialRecord = await this.dependencies.find(session.token, form.thread.id, yesterday)
      }
      catch (error) {
        if (error instanceof AppError && error.code === 'AUTH_REQUIRED')
          throw error
      }
    }
    const values = form.fields.map((field) => {
      const original = initialRecord?.RecordValues?.find((value: JsonObject) => value.FieldId === field.Id)
      return structuredClone(!field.IsDisabled && !field.IsFixed && original && (original.FieldType == null || original.FieldType === field.FieldType)
        ? original
        : form.values.find(value => value.FieldId === field.Id) || blankValue(field))
    })
    form.values = structuredClone(values)
    const preset: Draft = {
      signature: String(initialRecord?.Signature || form.signature || session.user?.name || ''),
      number: String(initialRecord?.Number || form.number || ''),
      values,
    }
    const plan: CheckinPlan = {
      id: crypto.randomUUID(),
      owner,
      thread: form.thread,
      schema: form,
      preset,
      presetConfigured: false,
      revision: 1,
      time: '18:00',
      recipient: optionalRecipient(mailSettings().defaultRecipient),
      enabled: false,
      demo: !!session.demo,
      createdAt: now,
      updatedAt: now,
    }
    savePlan(plan)
    return plan
  }

  getPreset(owner: string, planId: string) {
    const plan = getPlan(planId, owner)
    const today = beijingDate(this.dependencies.now())
    return {
      plan: publicPlan(plan),
      schema: plan.schema,
      preset: plan.preset,
      today: dailyCheckin(plan.id, today),
      mail: mailSettings(),
    }
  }

  private retainPresetFiles(owner: string, sessionId: string, plan: CheckinPlan, draft: Draft) {
    const mediaOwner = automationMediaOwner(owner)
    const recent = recentCheckins(plan.id)
    for (const value of draft.values) {
      const field = plan.schema.fields.find(field => field.Id === value.FieldId)!
      const originals = [
        ...(plan.schema.values.find(v => v.FieldId === field.Id)?.Files || []),
        ...(plan.preset.values.find(v => v.FieldId === field.Id)?.Files || []),
        ...recent.flatMap(run => run.draft.values.find(v => v.FieldId === field.Id)?.Files || []),
      ]
      for (const [index, file] of value.Files.entries()) {
        if (file.LocalId) {
          const media = getMedia(mediaOwner, String(file.LocalId)) || getMedia(sessionId, String(file.LocalId))
          if (!media)
            throw new AppError('预设附件已失效，请重新上传。')
          validateMedia(media, field, plan.schema)
          if (getMedia(mediaOwner, String(file.LocalId))) {
            value.Files[index] = { ...file, LocalId: media.id, Url: `/api/automation-media/${media.id}` }
          }
          else {
            const id = crypto.randomUUID()
            const stable = { ...media, id, url: `/api/automation-media/${id}` }
            saveMedia(mediaOwner, id, stable)
            value.Files[index] = {
              LocalId: id,
              Url: stable.url,
              Name: media.name,
              FileName: media.name,
              MediaType: media.mediaType,
              Size: media.size,
            }
          }
        }
        else {
          const original = originals.find(original => !original.LocalId && original.RelativePath && original.RelativePath === file.RelativePath && String(original.TenantTypeId ?? '') === String(file.TenantTypeId ?? ''))
          if (!original)
            throw new AppError('附件不属于这份预设记录，请重新上传。')
          value.Files[index] = structuredClone(original)
        }
      }
    }
    return draft
  }

  async savePreset(owner: string, session: Session, planId: string, body: JsonObject) {
    const plan = getPlan(planId, owner)
    if (body.revision != null && body.revision !== plan.revision)
      throw new AppError('预设配置已被更新，请刷新后重试。', 409)
    const time = validTime(body.time ?? plan.time)
    const draft = validateAutoPreset(plan.schema, body.draft)
    this.retainPresetFiles(owner, session.id, plan, draft)
    const enabled = body.enabled === undefined
      ? plan.enabled
      : body.enabled === true
    const now = this.dependencies.now()
    const nextSchema: FormSchema = {
      ...plan.schema,
      values: structuredClone(draft.values),
      canSubmit: true,
      needPrivacy: false,
    }
    const updated: CheckinPlan = {
      ...plan,
      time,
      recipient: optionalRecipient(body.recipient ?? plan.recipient),
      enabled,
      schema: nextSchema,
      preset: draft,
      presetConfigured: true,
      revision: plan.revision + 1,
      updatedAt: now,
    }
    savePlan(updated)
    saveAutomationAccount(owner, session)
    // 同步今日尚未提交的执行记录；已完成、已发起或结果待核实的记录绝不覆盖。
    const today = beijingDate(now)
    const existingToday = dailyCheckin(plan.id, today)
    if (existingToday && editableRun(existingToday) && now < closingAt(today)) {
      updateDailyCheckin({
        ...existingToday,
        draft: structuredClone(draft),
        source: 'preset',
        status: 'ready',
        message: enabled ? '已更新预设内容，等待按计划执行。' : '已保存预设内容，自动签到已暂停。',
        nextCheckAt: 0,
      })
    }
    return {
      plan: publicPlan(updated),
      schema: updated.schema,
      preset: updated.preset,
      today: dailyCheckin(plan.id, today),
    }
  }

  async toggle(owner: string, id: string, enabled: boolean) {
    const plan = getPlan(id, owner)
    if (enabled)
      validateAutoPreset(plan.schema, plan.preset)
    const now = this.dependencies.now()
    savePlan({
      ...plan,
      enabled,
      revision: plan.revision + 1,
      updatedAt: now,
    })
    return getPlan(id, owner)
  }

  async syncFields(owner: string, session: Session, id: string, revision?: number) {
    const plan = getPlan(id, owner)
    if (revision != null && revision !== plan.revision)
      throw new AppError('预设配置已被更新，请刷新后重试。', 409)
    const fresh = await this.loadTemplate(session, plan.thread.id)
    const current = getPlan(id, owner)
    if (revision != null && revision !== current.revision)
      throw new AppError('预设配置已被更新，请刷新后重试。', 409)
    const values = fresh.fields.map((field) => {
      const value = current.preset.values.find(v => v.FieldId === field.Id)
      const oldField = current.schema.fields.find(old => old.Id === field.Id)
      return structuredClone(!field.IsDisabled && !field.IsFixed && oldField?.FieldType === field.FieldType && value
        ? value
        : fresh.values.find(v => v.FieldId === field.Id) || blankValue(field))
    })
    fresh.values = structuredClone(values)
    const updated: CheckinPlan = {
      ...current,
      thread: fresh.thread,
      schema: fresh,
      preset: {
        signature: current.preset.signature || fresh.signature,
        number: current.preset.number || fresh.number,
        values,
      },
      revision: current.revision + 1,
      updatedAt: this.dependencies.now(),
    }
    savePlan(updated)
    return {
      plan: publicPlan(updated),
      schema: updated.schema,
      preset: updated.preset,
      today: dailyCheckin(updated.id, beijingDate(this.dependencies.now())),
    }
  }

  authStatus(owner: string, session: Session) {
    const now = this.dependencies.now()
    if (session.demo) {
      return {
        authenticated: true,
        expired: false,
        demo: true,
        user: session.user || null,
        expiresAt: null,
      }
    }
    const account = automationAccount(owner)
    const expire = account?.token
      ? account.expire
      : (session.token ? session.expire : 0)
    const hasToken = !!(account?.token || session.token)
    const valid = hasToken && expire > now
    return {
      authenticated: valid,
      expired: !valid && !!session.accountKey,
      demo: false,
      user: account?.user || session.user || null,
      expiresAt: hasToken && expire > 0
        ? expire
        : null,
    }
  }

  list(owner: string) {
    const now = this.dependencies.now()
    const today = beijingDate(now)
    const account = automationAccount(owner)
    const accountValid = !!(account?.token && account.expire > now)
    return plans(owner).map(({ schema, owner: _, preset, ...plan }) => ({
      ...plan,
      presetSummary: {
        signature: preset.signature,
        fieldCount: preset.values.filter(v => v.HasValue || v.Files.length || v.Values.length || v.Texts.some(x => x !== '' && x != null)).length,
        totalFields: schema.fields.filter(f => ![12, 13, 14].includes(f.FieldType) && !f.IsHidden).length,
        files: preset.values.reduce((n, v) => n + v.Files.length, 0),
      },
      today: dailyCheckin(plan.id, today),
      recent: recentCheckins(plan.id).map(({ draft: _d, schema: _s, ...run }) => run),
      loginExpired: !plan.demo && !accountValid,
      emailEnabled: !plan.demo && !!plan.recipient && mailSettings().configured,
    }))
  }

  notify(owner: string, planId: string) {
    const plan = getPlan(planId, owner)
    if (plan.demo)
      throw new AppError('演示计划不发送真实邮件。')
    const recipient = validEmail(plan.recipient)
    const now = this.dependencies.now()
    const date = beijingDate(now)
    const run = dailyCheckin(plan.id, date)
    const account = automationAccount(owner)
    const valid = !!(account?.token && account.expire > now)
    return queueManualNotice(`status:${plan.id}`, owner, recipient, {
      subject: `【接龙工作台】签到状态 · ${plan.thread.title}`,
      title: '手动签到状态通知',
      lines: [
        plan.thread.title,
        `签到日期：${date}（北京时间）`,
        `自动签到计划：${plan.enabled ? '已启用' : '已暂停'}；每日 ${plan.time}（北京时间），使用预设数据提交。`,
        `今日状态：${run ? runLabels[run.status] : '等待到点执行'}。${run?.message || ''}`,
        valid
          ? `微信登录有效（Token 到期：${new Date(account!.expire).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })} 北京时间）。`
          : '微信登录已过期，请使用原微信账号重新扫码。',
      ],
      actionUrl: `${siteUrl()}/?automation=1`,
      actionLabel: '查看自动签到',
    }, now)
  }

  private finish(plan: CheckinPlan, run: DailyCheckin, status: DailyCheckin['status'], message: string) {
    const done = updateDailyCheckin({
      ...run,
      status,
      message,
      finishedAt: this.dependencies.now(),
    })
    addHistory(automationMediaOwner(plan.owner), {
      threadId: plan.thread.id,
      title: plan.thread.title,
      signature: run.draft.signature,
      status,
      message,
      demo: plan.demo,
      date: run.date,
      automatic: true,
    })
    this.notice(plan, `result:${plan.id}:${run.date}`, status === 'success'
      ? '今日签到已完成'
      : '今日签到需要处理', [plan.thread.title, `签到日期：${run.date}（北京时间）`, message])
    return done
  }

  private expiredNotice(plan: CheckinPlan) {
    const account = automationAccount(plan.owner)
    const now = this.dependencies.now()
    const canSubmitToday = now < closingAt(beijingDate(now))
    this.notice(plan, `expired:${plan.owner}:${account?.token
      ? createHash('sha256').update(account.token).digest('hex').slice(0, 20)
      : 'missing'}:${plan.recipient}`, '微信登录已过期', [
      plan.thread.title,
      '微信登录已过期，已启用的自动签到需要重新扫码后才能继续。请打开工作台，使用原微信账号扫码。',
      canSubmitToday
        ? '恢复登录后，仅在签到时间至当天 23:00 之间核对并补交今日记录；不会补交往日记录。'
        : '今天已超过 23:00，不会补交今日签到；请在下次签到前重新扫码，不补交往日记录。',
    ])
  }

  private needsLogin(plan: CheckinPlan, run?: DailyCheckin) {
    if (run && run.status !== 'needs_login')
      updateDailyCheckin({ ...run, status: 'needs_login', message: '登录已失效，请在工作台重新微信扫码；23:00 前恢复可补交当天。' })
    this.expiredNotice(plan)
  }

  private async execute(plan: CheckinPlan, now: number) {
    const date = beijingDate(now)
    let run = dailyCheckin(plan.id, date)
    const account = automationAccount(plan.owner)
    const expired = !account || (!plan.demo && (!account.token || account.expire <= now))
    if (run && terminal.has(run.status)) {
      // 今天的签到已经结束，但 Token 过期仍需提醒，否则要到第二天才会发现。
      if (expired)
        this.expiredNotice(plan)
      return
    }
    if (now >= closingAt(date)) {
      if (expired)
        this.expiredNotice(plan)
      if (run && !run.submittedAt)
        this.finish(plan, run, 'missed', '已超过当天 23:00，保留记录，不自动补交往日签到。')
      return
    }
    if (expired) {
      this.needsLogin(plan, run || undefined)
      return
    }
    try {
      // 直接使用用户预设数据生成今日执行记录，不再拉取昨日记录、不核对表单哈希、不校验隐私弹窗。
      run ||= insertDailyCheckin({
        planId: plan.id,
        date,
        draft: structuredClone(plan.preset),
        source: 'preset',
        status: 'ready',
        message: '已准备预设内容，等待按计划执行。',
        revision: 1,
      })
      if (now < scheduledAt(date, plan.time) || (run.nextCheckAt || 0) > now)
        return
      if (!['ready', 'waiting', 'needs_login'].includes(run.status))
        return
      const latestPlan = getPlan(plan.id)
      const presetDraft = structuredClone(latestPlan.preset)
      run = updateDailyCheckin({
        ...run,
        draft: presetDraft,
        source: 'preset',
        status: 'checking',
        message: '正在核对今日签到状态。',
      })
      const existing = plan.demo
        ? null
        : await this.dependencies.find(account.token!, plan.thread.id, date)
      if (existing) {
        this.finish(plan, run, 'success', '接龙管家已有本人今日记录，本次无需重复提交。')
        return
      }
      const availability = plan.demo
        ? { status: 'open' as const, reason: '' }
        : await this.dependencies.checkOpen(account.token!, plan.thread.id)
      if (availability.status === 'closed') {
        savePlan({
          ...getPlan(plan.id),
          enabled: false,
          updatedAt: this.dependencies.now(),
        })
        this.finish(plan, run, 'failed', '任务已结束，自动签到已停止。')
        return
      }
      if (availability.status === 'waiting') {
        updateDailyCheckin({
          ...run,
          status: 'waiting',
          message: availability.reason,
          nextCheckAt: now + 300000,
        })
        return
      }
      const outgoing = structuredClone(presetDraft)
      await this.dependencies.files(automationMediaOwner(plan.owner), account.token || '', plan.thread.id, latestPlan.preset, outgoing, plan.demo)
      // 附件处理期间可能暂停、跨日或超过补交时段；在真正提交之前再次检查。
      if (!getPlan(plan.id).enabled) {
        updateDailyCheckin({ ...run, status: 'ready', message: '自动签到已暂停。' })
        return
      }
      const current = this.dependencies.now()
      if (beijingDate(current) !== date || current >= closingAt(date)) {
        this.finish(plan, run, 'missed', '已超过当天补交时间，本次未提交。')
        return
      }
      const latest = plan.demo
        ? null
        : await this.dependencies.find(account.token!, plan.thread.id, date)
      if (latest) {
        this.finish(plan, run, 'success', '附件处理期间已完成今日签到，本次无需重复提交。')
        return
      }
      if (!getPlan(plan.id).enabled || beijingDate(this.dependencies.now()) !== date || this.dependencies.now() >= closingAt(date)) {
        updateDailyCheckin({ ...run, status: 'ready', message: '提交前已暂停或超过当天时段，本次未提交。' })
        return
      }
      // 先持久化“已发起”标记。服务中断或网络结果不明时，绝不盲目重发。
      run = updateDailyCheckin({
        ...run,
        draft: outgoing,
        submittedAt: current,
        status: 'submitting',
        message: '正在使用预设内容提交今日签到。',
      })
      const result = plan.demo
        ? { Description: '演示自动签到已完成，未发送真实表单或邮件。' }
        : await this.dependencies.submit(account.token!, plan.thread.id, outgoing)
      this.finish(plan, run, 'success', String(result.Description || '接龙管家已确认提交成功。'))
    }
    catch (error) {
      if (error instanceof AppError && error.code === 'AUTH_REQUIRED') {
        invalidateAutomationAccount(plan.owner, account.token)
        if (run?.submittedAt)
          this.finish(plan, run, 'failed', '接龙管家拒绝了已失效的登录，请重新扫码并核对今日记录。')
        this.needsLogin(plan, run?.submittedAt
          ? undefined
          : run || undefined)
      }
      else if (run) {
        const uncertain = !!run.submittedAt && !(error instanceof AppError && error.code === 'UPSTREAM_ERROR')
        this.finish(plan, run, uncertain ? 'unknown' : 'failed', uncertain ? '提交结果未确认，请先在官网核对，系统不会自动重复提交。' : (error as Error).message)
      }
      else {
        const failed = insertDailyCheckin({
          planId: plan.id,
          date,
          draft: structuredClone(plan.preset),
          source: 'preset',
          status: 'ready',
          revision: 1,
          message: '',
        })
        this.finish(plan, failed, 'failed', (error as Error).message)
      }
    }
  }

  async tick() {
    if (this.busy)
      return
    this.busy = true
    try {
      for (const plan of plans().filter(plan => plan.enabled)) {
        try {
          for (const old of recentCheckins(plan.id).filter(run => run.date < beijingDate(this.dependencies.now()) && !terminal.has(run.status))) {
            updateDailyCheckin({
              ...old,
              status: old.submittedAt ? 'unknown' : 'missed',
              message: old.submittedAt ? '往日提交结果待核实，不自动重发。' : '已错过当天签到，不补交往日记录。',
              finishedAt: this.dependencies.now(),
            })
          }
          await this.execute(plan, this.dependencies.now())
        }
        catch {
          // 单个计划的意外异常不阻塞其他计划调度。
        }
      }
    }
    finally {
      this.busy = false
    }
  }
}

export const automations = new AutomationService()
