import test from 'node:test'
import assert from 'node:assert/strict'
import { dailyTasks } from '../server/daily-tasks.mjs'

const app = {
  id: 'LOCAL',
  name: '数据整理',
  folder: '',
  mode: 'scheduled',
  lifecycle: 'active',
  demo: 0,
}
const midnight = Date.parse('2026-11-20T00:00:00+08:00')
const run = (id, time, status, appId = app.id) => ({
  id,
  time,
  status,
  appId,
  title: '同步订单',
  message: id + ' 的执行结果',
})

test('今日按北京时间取最新一次上报，重试和多个同名项目不会合并或重复计数', async () => {
  const apps = [
    app,
    { ...app, id: 'WEB', mode: 'web' },
    { ...app, id: 'DEMO', demo: 1 },
    { ...app, id: 'OLD', lifecycle: 'archived' },
  ]
  const runs = [
    run('yesterday', midnight - 1, 'success'),
    run('retry', midnight + 200, 'success'),
    run('first', midnight, 'failed'),
    run('another-app', midnight + 50, 'failed', 'WEB'),
    run('demo', midnight, 'success', 'DEMO'),
    run('old', midnight, 'success', 'OLD'),
    run('future', midnight + 2000, 'failed'),
  ]
  const tasks = await dailyTasks({ apps, runs, now: midnight + 1000 })
  assert.equal(tasks.length, 2)
  const retry = tasks.find((t) => t.appId === app.id)
  assert.equal(retry.status, 'success')
  assert.equal(retry.runId, 'retry')
  assert.match(retry.detail, /2 次/)
  assert.equal(tasks.find((t) => t.appId === 'WEB').runId, 'another-app')
})

test('昨日成功和正常心跳都不能当作今日任务成功', async () => {
  const tasks = await dailyTasks({
    apps: [
      { ...app, health: 'healthy' },
      { ...app, id: 'DESKTOP', mode: 'desktop' },
    ],
    runs: [run('yesterday', midnight - 1, 'success')],
    now: midnight,
  })
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].status, 'unknown')
  assert.equal(tasks[0].latestAt, midnight - 1)
})

test('设备任务按电脑与任务编号取结果，跨日补报仍归到实际完成日', async () => {
  const now = midnight + 8 * 3600000
  const key = 'order-sync'
  const devices = [
    { id: 'east', name: '东区电脑', lastSeen: now, dueTime: '07:00' },
    { id: 'west', name: '西区电脑', lastSeen: now - 300000, dueTime: '07:00' },
    { id: 'night', name: '夜班电脑', lastSeen: now, dueTime: '21:00' },
    { id: 'revoked', name: '停用电脑', revoked: true, dueTime: '07:00' },
  ].map((device) => ({
    ...device,
    links: [{ appId: app.id, tasks: [{ key, title: '同步订单', dueTime: device.dueTime }] }],
  }))
  const runs = [
    { ...run('today', midnight + 1000, 'success'), deviceId: 'east', taskKey: key },
    { ...run('late', midnight - 1000, 'failed'), receivedAt: now, deviceId: 'west', taskKey: key },
  ]
  const tasks = await dailyTasks({ apps: [app], runs, devices, now })
  assert.deepEqual(tasks.map(({ status, source, runId }) => [status, source, runId]), [
    ['success', '东区电脑', 'today'],
    ['missing', '西区电脑 · 设备离线', 'late'],
    ['upcoming', '夜班电脑', undefined],
  ])
})
