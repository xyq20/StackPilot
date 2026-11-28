import { readInventoryTasks } from './inventory-monitor.mjs'
import { readReminderTasks } from './taobao-reminder-monitor.mjs'
import { deviceOnline } from './devices.mjs'

const day = 86400000
const beijingOffset = 8 * 3600000
const localTaskCollectors = [readInventoryTasks, readReminderTasks]

// The workspace is polled by every open view. Share short-lived source reads
// across tabs, but never carry yesterday's result across Beijing midnight.
const cachedSources = new Map()
export function invalidateDailyTasks() {
  cachedSources.clear()
}
function sourceTasks(apps, now, dayStart, includeLogs) {
  const key = JSON.stringify([
    dayStart,
    apps.map(({ id, name, folder }) => [id, name, folder]),
  ])
  const cached = cachedSources.get(includeLogs)
  if (cached?.key === key && now >= cached.at && now - cached.at < 5000)
    return cached.rows

  const rows = Promise.all(
    apps.flatMap((app) => localTaskCollectors.map((collect) => collect(app, now, { includeLogs }))),
  ).then((groups) => groups.flat())
  cachedSources.set(includeLogs, { key, at: now, rows })
  return rows
}

const deviceTaskKey = (deviceId, appId, taskKey) =>
  JSON.stringify([deviceId, appId, taskKey])

function deviceTasks(devices, runs, activeIds, start, now, receiverRunning) {
  const latest = new Map()
  for (const run of runs) {
    if (!run.deviceId || run.time > now) continue
    const key = deviceTaskKey(run.deviceId, run.appId, run.taskKey)
    if (!latest.has(key) || run.time > latest.get(key).time) latest.set(key, run)
  }

  const rows = []
  for (const device of devices.filter((entry) => !entry.revoked)) {
    const online = deviceOnline(device, receiverRunning, now)
    for (const link of device.links) {
      if (!activeIds.has(link.appId)) continue
      for (const task of link.tasks) {
        const key = deviceTaskKey(device.id, link.appId, task.key)
        const last = latest.get(key)
        const today = last && last.time >= start ? last : null
        const [hours, minutes] = task.dueTime.split(':').map(Number)
        const due = task.dueTime ? start + (hours * 60 + minutes) * 60000 : null
        let status = 'unknown'
        let detail = '今天尚未收到运行结果。'
        if (today) {
          status = today.status
          detail = today.message
        } else if (due != null && now < due) {
          status = 'upcoming'
          detail = ''
        } else if (due != null) {
          status = 'missing'
          detail = '已过预计完成时间，尚未收到结果。'
        }
        rows.push({
          id: 'device:' + key,
          appId: link.appId,
          title: task.title,
          status,
          schedule: task.dueTime ? '每日 ' + task.dueTime : '执行时间未登记',
          latestAt: last?.time ?? null,
          detail,
          source: device.name + (online ? '' : ' · 设备离线'),
          ...(last && { runId: last.id }),
        })
      }
    }
  }
  return rows
}

export async function dailyTasks({
  apps,
  runs,
  now,
  devices = [],
  receiverRunning = true,
}, { includeLogs = false } = {}) {
  const active = apps.filter((app) => !app.demo && app.lifecycle === 'active')
  const start = Math.floor((now + beijingOffset) / day) * day - beijingOffset
  const rows = [...(await sourceTasks(active, now, start, includeLogs))]
  const activeIds = new Set(active.map((app) => app.id))
  const key = (appId, title) => JSON.stringify([appId, title])
  const nativeTitles = new Set(rows.map((row) => key(row.appId, row.title)))
  rows.push(...deviceTasks(devices, runs, activeIds, start, now, receiverRunning))
  const withTasks = new Set(rows.map((row) => row.appId))
  const latest = new Map()
  const today = new Map()
  for (const run of runs) {
    if (run.deviceId || !activeIds.has(run.appId) || run.time > now) continue
    if (!latest.has(run.appId) || run.time > latest.get(run.appId).time)
      latest.set(run.appId, run)
    if (run.time < start) continue
    const id = key(run.appId, run.title)
    if (nativeTitles.has(id)) continue
    const group = today.get(id)
    if (group) {
      group.count++
      if (run.time > group.last.time) group.last = run
    } else today.set(id, { last: run, count: 1 })
  }
  for (const [id, { last, count }] of today) {
    withTasks.add(last.appId)
    rows.push({
      id: 'reported:' + id,
      appId: last.appId,
      title: last.title,
      status: last.status,
      schedule: '按程序上报',
      latestAt: last.time,
      detail: [
        count > 1 ? '今天执行 ' + count + ' 次，展示最近一次结果。' : '',
        last.message,
      ]
        .filter(Boolean)
        .join(' '),
      source: '程序上报',
      runId: last.id,
    })
  }
  for (const app of active) {
    if (app.mode !== 'scheduled' || withTasks.has(app.id)) continue
    const previous = latest.get(app.id)
    rows.push({
      id: 'scheduled:' + app.id,
      appId: app.id,
      title: '定时任务',
      status: 'unknown',
      schedule: '执行时间未登记',
      latestAt: previous?.time ?? null,
      detail: '今天尚未收到运行结果。',
      source: '程序上报',
      ...(previous && { runId: previous.id }),
    })
  }
  return rows
}
