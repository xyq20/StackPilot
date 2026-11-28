import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { readInventoryTasks } from '../server/inventory-monitor.mjs'

const at = (hhmm) => '2026-11-20T' + hhmm + ':00+08:00'
const now = Date.parse(at('13:30'))
const plan = {
  enabled: true,
  startAt: at('04:00'),
  intervalMinutes: 360,
  nextRun: Date.parse(at('16:00')),
}
function fixture(t) {
  const folder = mkdtempSync(path.join(tmpdir(), 'inventory-source-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const app = { id: 'local-test', name: '6.库存监控台', folder }
  mkdirSync(path.join(folder, '.local'))
  writeFileSync(
    path.join(folder, 'package.json'),
    JSON.stringify({ name: 'inventory-workbench' }),
  )
  writeFileSync(path.join(folder, 'patrol.cjs'), '')
  const write = (file, row) =>
    writeFileSync(
      path.join(folder, '.local', file),
      typeof row === 'string' ? row : JSON.stringify(row),
    )
  return { app, write }
}

test('随后手动巡查尚未结束时保留定时结果；业务预警与月度任务错误不归作定时失败', async (t) => {
  const { app, write } = fixture(t)
  write('patrol-state.json', {
    ...plan,
    lastStartedAt: at('11:10'),
    lastRun: at('11:05'),
    lastScheduledAt: at('10:00'),
    lastResult: {
      trigger: 'manual',
      outcome: 'complete',
      finishedAt: at('11:05'),
    },
    events: [
      {
        type: 'run',
        trigger: 'manual',
        level: 'info',
        time: at('11:05'),
        text: '手动执行完成',
      },
      {
        type: 'run',
        trigger: 'monthly',
        level: 'error',
        time: at('10:15'),
        text: '失败',
      },
      {
        type: 'run',
        trigger: 'scheduled',
        level: 'info',
        time: at('10:04'),
        text: '定时巡查完成',
      },
      { level: 'warning', time: at('10:03'), text: '待核对库存', issues: [] },
    ],
  })
  const [row] = await readInventoryTasks(app, now)
  assert.equal(row.status, 'success')
  assert.equal(row.latestAt, Date.parse(at('10:04')))
  assert.equal(row.detail, '定时巡查完成')
  assert.match(row.schedule, /6 小时.*16:00/)
  const [late] = await readInventoryTasks(app, Date.parse(at('16:03')))
  assert.equal(late.status, 'missing')
  assert.match(late.detail, /16:00/)
  const [tomorrow] = await readInventoryTasks(
    app,
    Date.parse('2026-11-20T16:15:00Z'),
  )
  assert.equal(tomorrow.status, 'upcoming')
})

test('月度补货只有同批次补跑完成后才计入成功，使用补跑完成时间', async (t) => {
  const { app, write } = fixture(t)
  write('replenishment-schedule.json', {
    ...plan,
    lastStartedAt: at('10:46'),
    lastFinishedAt: at('10:48'),
    lastOutcome: 'failed',
    lastError: '定时采集失败',
  })
  const audit = (month, time) =>
    JSON.stringify({ month, at: at(time), type: 'cycle.completed' })
  const unrelated = audit('2026-11-20T10-00', '11:15')
  write('replenishment-audit.jsonl', unrelated)
  const [, failed] = await readInventoryTasks(app, now)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.latestAt, Date.parse(at('10:48')))
  assert.equal(failed.detail, '定时采集失败')
  write(
    'replenishment-audit.jsonl',
    [unrelated, audit('2026-11-20T10-46', '11:29')].join('\n'),
  )
  const [, row] = await readInventoryTasks(app, now)
  assert.equal(row.status, 'success')
  assert.equal(row.latestAt, Date.parse(at('11:29')))
  assert.equal(row.recoveredAt, Date.parse(at('11:29')))
  assert.equal(row.detail, '同批次补货巡查已完成')
})

test('库存补跑必须是本班次定时异常之后无缺项的完整手动巡查', async (t) => {
  const { app, write } = fixture(t)
  const events = [
    { type: 'run', trigger: 'scheduled', level: 'info', time: at('10:04'), text: '定时巡查完成' },
    { level: 'warning', time: at('10:03'), issues: ['销售同步失败'] },
  ]
  const success = {
    trigger: 'manual', outcome: 'complete', issues: [],
    startedAt: at('12:10'), finishedAt: at('12:15'), notification: 'sent',
  }
  const writeRun = (run) =>
    write('patrol-state.json', { ...plan, lastScheduledAt: at('10:00'), events, lastResult: run })
  for (const run of [
    { ...success, issues: ['销售同步失败'] },
    { ...success, trigger: 'monthly' },
    { ...success, notification: 'failed' },
    { ...success, startedAt: at('09:50'), finishedAt: at('09:55') },
  ]) {
    writeRun(run)
    const [stock] = await readInventoryTasks(app, now)
    assert.equal(stock.status, 'partial')
    assert.equal(stock.detail, '销售同步失败')
  }
  writeRun(success)
  const [stock] = await readInventoryTasks(app, now)
  assert.equal(stock.status, 'success')
  assert.equal(stock.latestAt, Date.parse(at('12:15')))
  assert.equal(stock.recoveredAt, Date.parse(at('12:15')))
  assert.equal(stock.detail, '库存巡查已完成')
  const [next] = await readInventoryTasks(app, Date.parse(at('16:15')))
  assert.equal(next.status, 'missing')
})

test('读取降级同步、停用计划、无数据与尚未到期', async (t) => {
  const { app, write } = fixture(t)
  write('patrol-state.json', {
    ...plan,
    lastRun: at('10:04'),
    lastResult: {
      trigger: 'scheduled',
      outcome: 'complete',
      issues: ['销售同步失败'],
      startedAt: at('10:00'),
      finishedAt: at('10:04'),
    },
  })
  write('replenishment-schedule.json', { ...plan, enabled: false })
  const [stock, monthly] = await readInventoryTasks(app, now)
  assert.equal(stock.status, 'partial')
  assert.match(stock.detail, /销售同步失败/)
  assert.equal(monthly.status, 'disabled')
  write('patrol-state.json', { ...plan, events: [] })
  write('replenishment-schedule.json', 'invalid')
  const [notYet, unknown] = await readInventoryTasks(
    app,
    Date.parse(at('03:30')),
  )
  assert.equal(notYet.status, 'upcoming')
  assert.equal(unknown.status, 'unknown')
  const [notFound] = await readInventoryTasks({ ...app, folder: '' }, now)
  assert.equal(notFound.status, 'unknown')
  assert.deepEqual(
    await readInventoryTasks({ ...app, folder: '', name: '库存统计' }, now),
    [],
  )
})

test('缓存未含定时事件可回读巡查日志；发送失败标记为部分完成', async (t) => {
  const { app, write } = fixture(t)
  write('patrol-state.json', {
    ...plan,
    lastScheduledAt: at('10:00'),
    events: [],
  })
  write(
    'patrol.jsonl',
    JSON.stringify({
      type: 'run',
      level: 'info',
      trigger: 'scheduled',
      time: at('10:02'),
      text: '定时巡查完成 · 飞书发送失败',
    }) + '\n',
  )
  const [stock] = await readInventoryTasks(app, now)
  assert.equal(stock.status, 'partial')
  assert.match(stock.detail, /飞书发送失败/)
})

test('未完成的定时补货需要运行中证据，进程中断或无法确认时避免误报', async (t) => {
  const { app, write } = fixture(t)
  const state = {
    ...plan,
    lastStartedAt: at('10:00'),
    lastFinishedAt: at('04:08'),
    lastOutcome: 'complete',
  }
  write('replenishment-schedule.json', state)
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => ({ schedule: { ...state, running: true } }),
  }))
  assert.equal((await readInventoryTasks(app, now))[1].status, 'running')
  globalThis.fetch.mock.mockImplementation(async () => ({ ok: false }))
  assert.equal((await readInventoryTasks(app, now))[1].status, 'unknown')
})

test('等待人工确认的补货批次独立于部分失败', async (t) => {
  const { app, write } = fixture(t)
  write('replenishment-schedule.json', {
    ...plan,
    lastStartedAt: at('10:01'),
    lastFinishedAt: at('10:16'),
    lastOutcome: 'awaiting_production',
  })
  const [, monthly] = await readInventoryTasks(app, now)
  assert.equal(monthly.status, 'waiting')
  assert.match(monthly.detail, /等待确认在产数量/)
})
