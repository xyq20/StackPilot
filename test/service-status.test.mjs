import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { serviceStatus } from '../server/service-status.mjs'

test('服务在线只归属响应状态和登记目录一致的库存实例', async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), 'stackpilot-service-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const local = { checkedAt: '2026-11-20T06:00:00.000Z', retentionDays: 7 }
  await mkdir(path.join(folder, '.local'))
  await writeFile(
    path.join(folder, '.local', 'data-retention-status.json'),
    JSON.stringify(local),
  )
  let response = local
  const server = createServer((req, res) => {
    assert.equal(req.method, 'GET')
    assert.equal(req.url, '/api/data-retention-status')
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(response))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const app = {
    id: 'inventory',
    lifecycle: 'active',
    folder,
    url: 'http://127.0.0.1:' + server.address().port,
  }
  const self = await serviceStatus([app], [], folder + path.sep)
  assert.equal(self[0].status, 'online')
  const tasks = [{ appId: app.id, id: 'inventory-patrol' }]
  const read = () =>
    serviceStatus([app], tasks, path.join(folder, 'StackPilot'))
  assert.equal((await read())[0].status, 'online')
  response = { ...local, checkedAt: '2026-11-19T06:00:00.000Z' }
  assert.equal((await read())[0].status, 'unknown')
})
