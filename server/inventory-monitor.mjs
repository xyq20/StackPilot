import { open, stat } from 'node:fs/promises'
import { constants, watch } from 'node:fs'
import path from 'node:path'

const day = 86400000
const shanghai = 8 * 3600000
const dayStart = (time) => Math.floor((time + shanghai) / day) * day - shanghai
const minuteStamp = (time) =>
  new Date(time + shanghai).toISOString().slice(0, 16)
const clock = (time) => minuteStamp(time).slice(11)
const tasks = [
  { id: 'inventory-patrol', title: '库存定时巡查', file: 'patrol-state.json' },
  {
    id: 'inventory-replenishment',
    title: '月度补货巡查',
    file: 'replenishment-schedule.json',
  },
]
const stockLog = 'patrol.jsonl'
const monthlyLog = 'replenishment-audit.jsonl'
const watchedFiles = new Set([stockLog, monthlyLog, ...tasks.map(({ file }) => file)])
const monthlyLabels = {
  'recipient.bound': '绑定补货负责人',
  'schedule.configured': '更新补货巡查计划',
  'schedule.started': '定时启动',
  'cycle.started': '创建补货批次',
  'cycle.resumed': '继续处理补货批次',
  'collection.started': '开始采集',
  'collection.progress': '采集进度',
  'collection.completed': '采集完成',
  'production.source.checked': '检查金山表格授权',
  'production.source.started': '读取金山在线表格',
  'production.source.read': '已读取金山在线表格',
  'production.imported': '在产量匹配完成',
  'production.saved': '保存本期在产量',
  'production.submitted': '负责人确认在产量',
  'production.applied': '在产量已同步',
  'production.source.expiry': '金山授权到期提醒',
  'production.source.expiry.sent': '金山授权提醒已发送',
  'production.source.expiry.failed': '金山授权提醒发送失败',
  'calculation.started': '开始计算补货',
  'calculation.completed': '补货计算完成',
  'bitable.started': '同步飞书补货表',
  'bitable.synced': '已同步飞书补货表',
  'bitable.failed': '飞书补货表同步失败',
  'delivery.started': '开始发送补货结果',
  'delivery.attempt': '准备发送飞书通知',
  'delivery.sent': '飞书通知已发送',
  'delivery.failed': '飞书通知发送失败',
  'cycle.failed': '补货巡查失败',
  'cycle.delivery-retry.failed': '补货结果补发失败',
  'cycle.completed': '补货巡查完成',
}

export function inventoryLogWatcher(onChange) {
  const watchers = new Map()
  let pending
  function changed() {
    if (pending) return
    pending = setTimeout(() => {
      pending = undefined
      onChange()
    }, 450)
    pending.unref()
  }
  return {
    update(directories) {
      const current = new Set(directories)
      for (const [dir, watcher] of watchers) {
        if (!current.has(dir)) {
          watcher.close()
          watchers.delete(dir)
        }
      }
      for (const dir of current) {
        if (watchers.has(dir)) continue
        try {
          const watcher = watch(dir, { persistent: false }, (_event, file) => {
            if (!file || watchedFiles.has(file)) changed()
          })
          watchers.set(dir, watcher)
          watcher.on('error', () => {
            if (watchers.get(dir) === watcher) watchers.delete(dir)
            watcher.close()
          })
          changed()
        } catch {
          // An inventory workspace can be registered before its data directory exists.
        }
      }
    },
  }
}

function timestamp(value) {
  const time = typeof value === 'number' ? value : Date.parse(value)
  return Number.isFinite(time) && time > 0 && time < 8e15 ? time : null
}

// Never load the full audit trail or business exports into a dashboard request.
async function readFile(file, maxBytes, tail = false) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw Error('记录文件无效')
    const { size } = info
    if (!Number.isSafeInteger(size) || (!tail && size > maxBytes))
      throw Error('记录文件过大')
    const offset = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - offset)
    const { bytesRead } = await handle.read(buf, 0, buf.length, offset)
    const text = buf.toString('utf8', 0, bytesRead)
    return offset ? text.slice(text.indexOf('\n') + 1) : text
  } finally {
    await handle.close()
  }
}
async function recentEvents(dir, file, limit = 512 * 1024) {
  try {
    const text = await readFile(path.join(dir, file), limit, true)
    return text
      .trim()
      .split('\n')
      .flatMap((line) => {
        try {
          return [JSON.parse(line)]
        } catch {
          return []
        }
      })
  } catch {
    return []
  }
}
function intervalLabel(minutes) {
  if (minutes % 1440 === 0)
    return minutes === 1440 ? '每天' : '每 ' + minutes / 1440 + ' 天'
  return minutes % 60 === 0
    ? '每 ' + minutes / 60 + ' 小时'
    : '每 ' + minutes + ' 分钟'
}
function plan(state, now) {
  const start = timestamp(state.startAt)
  const minutes = state.intervalMinutes
  if (
    typeof state.enabled !== 'boolean' ||
    !start ||
    !Number.isSafeInteger(minutes) ||
    minutes < 1 ||
    minutes > 365 * 1440
  )
    throw Error('计划信息不完整')
  const step = minutes * 60000
  const slot =
    now < start ? null : start + Math.floor((now - start) / step) * step
  const next = timestamp(state.nextRun) ?? (slot === null ? start : slot + step)
  const when =
    dayStart(next) === dayStart(now)
      ? clock(next)
      : minuteStamp(next).replace('T', ' ')
  return {
    slot,
    schedule:
      intervalLabel(minutes) +
      (state.enabled
        ? (next <= now ? ' · 计划 ' : ' · 下次 ') + when
        : ' · 已停用'),
  }
}

const summary = (text) =>
  String(text || '')
    .split(/[\r\n]/)[0]
    .slice(0, 220)

function logEntries(events, monthly) {
  return events.flatMap((e) => {
    const at = timestamp(monthly ? e?.at : e?.time)
    if (!at) return []
    const issues = Array.isArray(e.issues) ? e.issues.filter((issue) => typeof issue === 'string' && issue) : []
    const message = monthly && Object.hasOwn(monthlyLabels, e.type) ? monthlyLabels[e.type] : summary(e.text)
    if (!message) return []
    const failed = monthly
      ? typeof e.type === 'string' && e.type.endsWith('.failed')
      : e.level === 'error' || e.delivery === 'failed'
    const detail = monthly
      ? summary(e.error || e.progress?.label)
      : issues.map(summary).join(' · ').slice(0, 440)
    return [{
      id: String(e.id || [at, e.type, message].join(':')),
      at, message, detail, failed: Boolean(failed || issues.length),
    }]
  }).sort((a, b) => b.at - a.at).slice(0, 12)
}

async function stockResult(dir, state, now) {
  let events = Array.isArray(state.events) ? state.events : []
  const isScheduledRun = (e) =>
    e?.type === 'run' &&
    e.trigger === 'scheduled' &&
    timestamp(e.time) > 0 &&
    timestamp(e.time) <= now
  if (
    !events.some((e) => isScheduledRun(e) && timestamp(e.time) >= dayStart(now))
  )
    events = [...events, ...(await recentEvents(dir, stockLog))]
  const recorded = events
    .filter(isScheduledRun)
    .sort((a, b) => timestamp(b.time) - timestamp(a.time))[0]
  const last = state.lastResult
  const finished =
    last?.trigger === 'scheduled' ? timestamp(last.finishedAt) : null
  if (
    finished &&
    finished <= now &&
    finished >= (timestamp(recorded?.time) ?? 0)
  ) {
    const problems = [...(Array.isArray(last.issues) ? last.issues : [])]
    if (last.notification === 'failed') problems.push('飞书通知发送失败')
    if (last.bitable?.status === 'failed') problems.push('飞书商品库存同步失败')
    const failed = last.outcome === 'failed'
    return {
      started: timestamp(last.startedAt),
      latestAt: finished,
      status: failed
        ? 'failed'
        : last.outcome !== 'complete'
          ? 'unknown'
          : problems.length
            ? 'partial'
            : 'success',
      detail: failed
        ? summary(last.error) || '定时巡查失败'
        : summary(problems[0]) ||
          (last.outcome === 'complete' ? '定时巡查完成' : '尚未确认巡查结果'),
    }
  }
  if (!recorded) return null
  const latestAt = timestamp(recorded.time)
  const started = timestamp(state.lastScheduledAt)
  // Business alerts (e.g. low stock or pending reviews) alone do not mean a run failed.
  const issue =
    started &&
    started <= latestAt &&
    events.find(
      (e) =>
        timestamp(e?.time) >= started &&
        timestamp(e.time) <= latestAt &&
        ((Array.isArray(e.issues) && e.issues.length) ||
          e.delivery === 'failed'),
    )
  const degraded = issue || recorded.text?.includes('飞书发送失败')
  return {
    started: started && started <= latestAt ? started : latestAt,
    latestAt,
    status:
      recorded.level === 'error'
        ? 'failed'
        : degraded
          ? 'partial'
          : recorded.level === 'info'
            ? 'success'
            : 'unknown',
    detail: summary(
      recorded.level === 'error'
        ? recorded.text
        : issue?.issues?.[0] || issue?.text || recorded.text,
    ),
  }
}

function stockRecovery(state, scheduled, now) {
  if (scheduled.status !== 'failed' && scheduled.status !== 'partial') return null
  const run = state.lastResult?.trigger === 'manual' ? state.lastResult : state.lastSuccessfulResult
  const started = timestamp(run?.startedAt)
  const finished = timestamp(run?.finishedAt)
  if (
    run?.trigger !== 'manual' || run.outcome !== 'complete' ||
    !started || started < scheduled.latestAt ||
    !finished || finished < started || finished <= scheduled.latestAt || finished > now ||
    !Array.isArray(run.issues) || run.issues.length ||
    run.notification === 'failed' || run.bitable?.status === 'failed'
  ) return null
  return finished
}

async function replenishmentResult(dir, state, now) {
  const started = timestamp(state.lastStartedAt)
  const latestAt = timestamp(state.lastFinishedAt)
  if (!latestAt || latestAt > now) return null
  const outcome = state.lastOutcome
  let recoveredAt
  let detail = '没有可识别的定时任务结果'
  let status = 'unknown'
  if (outcome === 'complete') {
    status = 'success'
    detail = '补货巡查流程完成'
  }
  if (
    ['awaiting_production', 'ready_to_calculate', 'calculated'].includes(
      outcome,
    )
  ) {
    status = 'waiting'
    detail = {
      awaiting_production: '已采集，等待确认在产数量',
      ready_to_calculate: '已采集，等待计算',
      calculated: '已计算，等待完成分发',
    }[outcome]
  }
  if (outcome === 'failed') {
    status = 'failed'
    detail = summary(state.lastError) || '定时补货巡查失败'
    if (started && started <= latestAt && latestAt >= dayStart(now)) {
      const batch = minuteStamp(started).replace(':', '-')
      const retry = (await recentEvents(dir, monthlyLog)).find(
        (e) =>
          e?.month === batch &&
          e.type === 'cycle.completed' &&
          timestamp(e.at) > latestAt &&
          timestamp(e.at) <= now,
      )
      if (retry) {
        recoveredAt = timestamp(retry.at)
        status = 'success'
        detail = '同批次补货巡查已完成'
      }
    }
  }
  return {
    status,
    detail,
    recoveredAt,
    started: started && started <= latestAt ? started : latestAt,
    latestAt: recoveredAt ?? latestAt,
  }
}

// An unmatched on-disk start survives process termination. Only the monthly
// scheduler exports a live flag scoped to that particular scheduled attempt.
async function confirmMonthlyRun(state) {
  try {
    const response = await fetch(
      'http://127.0.0.1:8788/api/replenishment-monthly',
      {
        signal: AbortSignal.timeout(650),
        redirect: 'error',
      },
    )
    if (!response.ok) return false
    const live = (await response.json()).schedule
    return (
      live?.running === true &&
      live.lastStartedAt === state.lastStartedAt &&
      live.startAt === state.startAt
    )
  } catch {
    return false
  }
}

async function readTask(dir, spec, appId, now) {
  const task = {
    id: spec.id,
    appId,
    title: spec.title,
    status: 'unknown',
    schedule: '计划未知',
    latestAt: null,
    detail: '未读取到本机巡查记录',
    source: '库存监控台本机记录',
  }
  try {
    const state = JSON.parse(
      await readFile(path.join(dir, spec.file), 16 * 1024 * 1024),
    )
    const { slot, schedule } = plan(state, now)
    task.schedule = schedule
    if (!state.enabled)
      return { ...task, status: 'disabled', detail: '此计划已停用' }
    const monthly = spec.id === tasks[1].id
    const result = monthly
      ? await replenishmentResult(dir, state, now)
      : await stockResult(dir, state, now)
    task.latestAt = result?.latestAt ?? null
    const start = timestamp(state.lastStartedAt)
    const end = timestamp(monthly ? state.lastFinishedAt : state.lastRun)
    const today = dayStart(now)
    const currentResult =
      result &&
      slot !== null &&
      slot >= today &&
      result.started >= slot &&
      result.latestAt >= today
    if (currentResult && !monthly) {
      const recoveredAt = stockRecovery(state, result, now)
      return recoveredAt
        ? { ...task, status: 'success', detail: '库存巡查已完成', latestAt: recoveredAt, recoveredAt }
        : { ...task, status: result.status, detail: result.detail }
    }
    if (
      slot !== null &&
      slot >= today &&
      start &&
      start >= slot &&
      start <= now &&
      start > (end || 0)
    ) {
      if (monthly && (await confirmMonthlyRun(state)))
        return {
          ...task,
          status: 'running',
          latestAt: start,
          detail: '定时补货巡查执行中',
        }
      if (!monthly && state.interruptedNoted === state.lastStartedAt)
        return { ...task, detail: '巡查曾中断，本班定时结果待确认' }
      return { ...task, detail: '记录中有已开始的巡查，本班定时结果待确认' }
    }
    if (currentResult)
      return {
        ...task,
        status: result.status,
        detail: result.detail,
        recoveredAt: result.recoveredAt,
      }
    if (slot === null || slot < dayStart(now))
      return { ...task, status: 'upcoming', detail: '尚未到下一次计划时间' }
    return {
      ...task,
      status: 'missing',
      detail: clock(slot) + ' 班次尚无定时执行结果',
    }
  } catch {
    return task
  }
}

export async function readInventoryTasks(app, now = Date.now(), { includeLogs = false } = {}) {
  if (app.demo) return []
  const known = /^(?:\d+\s*[.．、-]\s*)?库存监控台$/.test(app.name || '')
  try {
    if (!path.isAbsolute(app.folder || '')) throw Error('目录缺失')
    const pkg = JSON.parse(
      await readFile(path.join(app.folder, 'package.json'), 128 * 1024),
    )
    if (
      pkg.name !== 'inventory-workbench' ||
      !(await stat(path.join(app.folder, 'patrol.cjs'))).isFile()
    )
      throw Error('项目类型不符')
  } catch {
    if (!known) return []
    return tasks.map((t) => ({
      id: t.id,
      appId: app.id,
      title: t.title,
      status: 'unknown',
      schedule: '计划未知',
      latestAt: null,
      source: '库存监控台本机记录',
      detail: '无法识别库存监控台目录，请核对项目路径',
    }))
  }
  const dir = path.join(app.folder, '.local')
  return Promise.all(tasks.map(async (spec) => {
    if (!includeLogs) return readTask(dir, spec, app.id, now)
    const monthly = spec === tasks[1]
    const [task, events] = await Promise.all([
      readTask(dir, spec, app.id, now),
      recentEvents(dir, monthly ? monthlyLog : stockLog, 96 * 1024),
    ])
    return { ...task, logs: logEntries(events, monthly) }
  }))
}
