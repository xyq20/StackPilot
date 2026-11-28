import { execFile } from 'node:child_process'
import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const label = 'com.linchaoyang.taobao-product-reminders'
const wallTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

async function nativeState() {
  try {
    const opts = { timeout: 1200, maxBuffer: 512 * 1024 }
    const [services, overrides] = await Promise.all([
      run('/bin/launchctl', ['list'], opts),
      run(
        '/bin/launchctl',
        ['print-disabled', 'gui/' + process.getuid()],
        opts,
      ),
    ])
    const service = services.stdout
      .split('\n')
      .find((line) => line.split(/\s+/).at(-1) === label)
    if (service && /^\s*\d+\s/.test(service)) return 'active'
    if (overrides.stdout.includes('"' + label + '" => disabled'))
      return 'disabled'
  } catch {
    // launchctl can be unavailable outside a GUI login.
  }
  return 'unknown'
}

async function logTail(file) {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, 64 * 1024)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, size - length)
    const text = buffer.toString('utf8', 0, bytesRead)
    return size > length ? text.slice(text.indexOf('\n') + 1) : text
  } finally {
    await handle.close()
  }
}

// Read only the scheduler's status markers; reminder content never enters the board.
export function reminderTask(appId, now, state, log) {
  let clock = '',
    started = '',
    outcome = ''
  for (const line of (log ?? '').split(/\r?\n/)) {
    const schedule = line.match(
      /^(?:巡检时间为每天北京时间 |本地巡检程序已启动，每天北京时间 )((?:[01]\d|2[0-3]):[0-5]\d)(?: 检查千牛商品)?$/,
    )
    if (schedule) clock = schedule[1]
    const attempt = line.match(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) 开始巡检$/)
    if (attempt) {
      started = attempt[1]
      outcome = ''
    }
    const next = line.match(
      /^下次计划巡检 \d{4}-\d\d-\d\d ((?:[01]\d|2[0-3]):[0-5]\d)$/,
    )
    if (next) {
      clock = next[1]
      if (started) outcome = 'success'
    }
    if (
      started &&
      /^巡检(?:未完成（退出码 -?\d+）|无法完成（\w+）)，15 分钟后重试$/.test(
        line,
      )
    )
      outcome = 'failed'
  }

  const [today, localTime] = wallTime.format(now).split(' ')
  const latestAt = started
    ? Date.parse(started.replace(' ', 'T') + '+08:00')
    : NaN
  const todayAttempt = started.startsWith(today + ' ') && latestAt <= now
  let status = 'unknown'
  let detail = '未取得今天的巡检结果。'
  if (todayAttempt && outcome) {
    status = outcome
    detail =
      outcome === 'success'
        ? '定时巡检已完成。'
        : '本次巡检失败，调度器记录了 15 分钟后重试。'
    if (state === 'disabled') detail += '当前定时已停用。'
  } else if (state === 'disabled') {
    status = 'disabled'
    detail = '本机定时已停用。'
  } else if (todayAttempt) {
    detail = '今天已开始巡检，尚未记录结束结果。'
  } else if (state === 'active' && clock && log != null) {
    status = localTime < clock ? 'upcoming' : 'missing'
    detail =
      status === 'upcoming'
        ? '等待今日计划时间。'
        : '已过计划时间，日志中尚无今日巡检。'
  }
  return {
    id: 'taobao-reminders:native-daily',
    appId,
    title: '商品到期巡检',
    status,
    schedule: clock ? '每天 ' + clock : '每日，时间待确认',
    latestAt: Number.isFinite(latestAt) && latestAt <= now ? latestAt : null,
    detail,
    source: '本机提醒调度器',
  }
}

export async function readReminderTasks(app, now) {
  if (
    app.id !== 'ZSZ-REMINDER' ||
    !app.folder ||
    app.demo ||
    process.platform !== 'darwin'
  )
    return []
  const home = homedir()
  const base = path.join(
    home,
    'Library',
    'Application Support',
    'TaobaoProductReminders',
  )
  const plist = path.join(home, 'Library', 'LaunchAgents', label + '.plist')
  // These are the same two native installation markers used by the toolbox.
  const markers = await Promise.all(
    [plist, path.join(base, 'state', 'reminders.sqlite3')].map((file) =>
      stat(file)
        .then((info) => info.isFile())
        .catch(() => false),
    ),
  )
  if (!markers.every(Boolean)) return []
  const [state, log] = await Promise.all([
    nativeState(),
    logTail(path.join(base, 'scheduler.log')).catch(() => null),
  ])
  return [reminderTask(app.id, now, state, log)]
}
