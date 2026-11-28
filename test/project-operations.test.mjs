import test from 'node:test'
import assert from 'node:assert/strict'
import { projectOperations } from '../server/project-operations.mjs'

test('运行看板按项目 ID 汇总任务和日志，保留同名项目及各设备的来源', () => {
  const now = 1_000_000
  const task = (appId, id, status) => ({ appId, id, title: '同步库存', status, latestAt: now - 90 })
  const log = { receivedAt: now - 50, modifiedAt: now - 80, error: '找不到日志' }
  const data = {
    now,
    receiverRunning: true,
    apps: ['east', 'west', 'logs-only', 'empty', 'demo', 'archived'].map((id) => ({
      id,
      name: '库存项目',
      lifecycle: id === 'archived' ? 'archived' : 'active',
      demo: id === 'demo',
    })),
    dailyTasks: [
      task('east', 'first', 'success'),
      { ...task('west', 'first', 'success'), latestAt: now - 10, recoveredAt: now - 10 },
      task('demo', 'first', 'failed'),
      task('archived', 'first', 'failed'),
    ],
    runs: [
      { appId: 'east', id: 'earlier', time: now - 100, title: '导出', status: 'failed' },
      { appId: 'east', id: 'later', time: now - 90, title: '导出', status: 'success', deviceName: '值班机' },
      { appId: 'west', id: 'future', time: now + 1, title: '导出', status: 'success' },
    ],
    alerts: [{ appId: 'east', state: 'resolved', level: 'error' }],
    devices: [
      { id: 'on', name: '值班机', lastSeen: now, links: [{ appId: 'east', log }, { appId: 'logs-only' }] },
      { id: 'off', name: '备用机', lastSeen: now - 200_000, links: [{ appId: 'west' }] },
      { id: 'revoked', name: '已移除', revoked: true, links: [{ appId: 'east' }] },
    ],
    serviceStatus: [{ appId: 'west', status: 'online' }],
  }
  const [west, east, logOnly] = projectOperations(data)
  assert.deepEqual([west.appId, east.appId, logOnly.appId], ['west', 'east', 'logs-only'])
  assert.equal(west.attention, 'warning')
  assert.equal(west.latestAt, now - 10)
  assert.equal(west.runCount, 0)
  assert.equal(west.services.length, 1)
  assert.equal(west.logSources[0].online, false)
  assert.equal(east.attention, 'warning')
  assert.equal(east.runCount, 2)
  assert.equal(east.latestRun.id, 'later')
  assert.deepEqual(east.tasks.map(({ appId }) => appId), ['east'])
  assert.deepEqual(east.logSources, [{ deviceId: 'on', name: '值班机', online: true, log }])
  assert.equal(logOnly.logSources[0].log, null)
  assert.equal(projectOperations({ ...data, receiverRunning: false }).find(({ appId }) => appId === 'logs-only').attention, 'warning')
})
