import assert from 'node:assert/strict'
import test from 'node:test'
import {
  readReminderTasks,
  reminderTask,
} from '../server/taobao-reminder-monitor.mjs'

const now = Date.parse('2026-11-20T11:00:00+08:00')
const previous = [
  '本地巡检程序已启动，每天北京时间 09:05 检查千牛商品',
  '2026-11-19 09:05:00 开始巡检',
  '下次计划巡检 2026-11-20 09:05',
].join('\n')

test('独立提醒调度器按北京时间区分停用、未到点和过点未见记录', () => {
  const row = reminderTask('app', now, 'disabled', previous)
  assert.equal(row.status, 'disabled')
  assert.equal(row.latestAt, Date.parse('2026-11-19T09:05:00+08:00'))
  assert.equal(row.schedule, '每天 09:05')
  assert.equal(reminderTask('app', now, 'active', previous).status, 'missing')
  assert.equal(
    reminderTask('app', now - 3 * 3600000, 'active', previous).status,
    'upcoming',
  )
  assert.equal(reminderTask('app', now, 'unknown', previous).status, 'unknown')
  assert.equal(reminderTask('app', now, 'active', null).status, 'unknown')
})

test('巡检仅以本日最后一次执行的完成或失败记录为准', () => {
  const start = previous + '\n2026-11-20 09:05:00 开始巡检'
  const failure = start + '\n巡检未完成（退出码 1），15 分钟后重试'
  const retry = failure + '\n2026-11-20 09:20:01 开始巡检'
  assert.equal(reminderTask('app', now, 'active', start).status, 'unknown')
  assert.equal(reminderTask('app', now, 'active', failure).status, 'failed')
  assert.equal(reminderTask('app', now, 'active', retry).status, 'unknown')
  const row = reminderTask(
    'app',
    now,
    'active',
    retry + '\n下次计划巡检 2026-11-21 09:05\n巡检时间为每天北京时间 15:14',
  )
  assert.equal(row.status, 'success')
  assert.equal(row.latestAt, Date.parse('2026-11-20T09:20:01+08:00'))
  assert.equal(row.schedule, '每天 15:14')
})

test('同名项目或未绑定本机的参考档案不接入独立提醒运行记录', async () => {
  assert.deepEqual(
    await readReminderTasks(
      { id: 'other', folder: '/tmp', name: '淘宝商品提醒' },
      now,
    ),
    [],
  )
  assert.deepEqual(
    await readReminderTasks({ id: 'ZSZ-REMINDER', folder: '' }, now),
    [],
  )
})
