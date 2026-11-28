import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const serverFile = fileURLToPath(new URL('../server/index.mjs', import.meta.url))
const openssl = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0

async function launch(directory) {
  const child = spawn(process.execPath, [serverFile], {
    env: { ...process.env, PORT: '0', STACKPILOT_DEMO: '0', STACKPILOT_DATA: directory, STACKPILOT_TOOLBOX_SYNC: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
  const stopped = once(child, 'close')
  let base
  try {
    base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('StackPilot did not start: ' + stderr)), 10000)
      child.once('close', (code) => {
        clearTimeout(timer)
        reject(Error('StackPilot exited: ' + code + ' ' + stderr))
      })
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        const match = chunk.match(/StackPilot is running at (http:\/\/127\.0\.0\.1:\d+)/)
        if (match) {
          clearTimeout(timer)
          resolve(match[1])
        }
      })
    })
  } catch (error) {
    child.kill()
    throw error
  }
  return {
    async fetch(route, data, origin) {
      const options = data === undefined ? undefined : {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(origin ? { Origin: origin } : {}),
        },
        body: JSON.stringify(data),
      }
      const response = await fetch(base + route, options)
      return { status: response.status, data: await response.json() }
    },
    async stop() {
      child.kill()
      await stopped
    },
  }
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  await once(server, 'close')
  return port
}

function postDevice(pairing, route, data, credential) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(data)
    const req = request(pairing.url + route, {
      method: 'POST',
      agent: false,
      rejectUnauthorized: false,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...(credential ? { Authorization: 'Bearer ' + credential } : {}),
      },
    }, async (response) => {
      try {
        const cert = response.socket.getPeerCertificate().raw
        assert.equal(createHash('sha256').update(cert).digest('hex'), pairing.fingerprint)
        const chunks = []
        for await (const chunk of response) chunks.push(chunk)
        resolve({ status: response.statusCode, data: JSON.parse(Buffer.concat(chunks)) })
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
    req.end(body)
  })
}

test('独立 HTTPS 接收端处理设备配对、任务授权、日志和撤销', {
  skip: openssl ? false : 'TLS 接收端生成证书需要 openssl',
  timeout: 25000,
}, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'stackpilot-device-'))
  let service = await launch(directory)
  t.after(async () => {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  })

  assert.equal((await service.fetch('/api/devices')).data.receiver.running, false)
  assert.equal((await service.fetch('/api/devices/invites', {})).status, 409)

  const registration = await service.fetch('/api/apps', {
    name: '设备运行试验', kind: 'tool', timeout: 15,
  })
  assert.equal(registration.status, 201)
  const { id: appId } = registration.data
  const port = await freePort()
  assert.equal((await service.fetch('/api/devices/receiver', { host: '0.0.0.0', port })).status, 400)
  assert.equal((await service.fetch('/api/devices/receiver', { host: '127.0.0.1', port }, 'http://example.invalid')).status, 403)
  const enabled = await service.fetch('/api/devices/receiver', { host: '127.0.0.1', port })
  assert.equal(enabled.status, 200, JSON.stringify(enabled.data))
  assert.equal(enabled.data.receiver.running, true)

  async function newPairing(name) {
    const invitation = await service.fetch('/api/devices/invites', {})
    assert.equal(invitation.status, 201)
    const { code, inviteId, expiresAt } = invitation.data
    assert.match(code, /^SP1\./)
    const inviteState = () => service.fetch(`/api/devices/invites/${inviteId}`)
    assert.deepEqual((await inviteState()).data, { expiresAt, deviceId: null })
    const pairing = JSON.parse(Buffer.from(code.slice(4), 'base64url'))
    const payload = { token: pairing.token, name, platform: 'macOS', version: '1.0.0' }
    const paired = await postDevice(pairing, '/v1/pair', payload)
    assert.equal(paired.status, 201)
    assert.deepEqual((await inviteState()).data, { expiresAt, deviceId: paired.data.deviceId })
    assert.equal((await postDevice(pairing, '/v1/pair', payload)).status, 409)
    return { pairing, ...paired.data }
  }
  const first = await newPairing('巡查电脑')
  const second = await newPairing('第二台电脑')
  const submit = (device, payload) => postDevice(device.pairing, '/v1/runs', payload, device.credential)
  const uploadLogs = (device, payload) => postDevice(device.pairing, '/v1/logs', payload, device.credential)
  const readLogs = (device) => service.fetch(`/api/devices/${device.deviceId}/logs?app=${appId}`)
  const sync = (device) => postDevice(device.pairing, '/v1/sync', { version: '1.0.1' }, device.credential)
  assert.equal((await postDevice(first.pairing, '/api/workspace', {})).status, 404)
  assert.equal((await postDevice(first.pairing, '/v1/sync', { version: '1.0.1' }, 'wrong')).status, 401)
  assert.deepEqual((await sync(first)).data.links, [])
  const logs = { appId, source: '最新运行/run.log', modifiedAt: Date.now(), lines: ['远程任务执行记录'] }
  assert.equal((await uploadLogs(first, logs)).status, 403)
  assert.equal((await readLogs(first)).status, 403)
  assert.equal((await service.fetch(`/api/devices/${first.deviceId}/links`, { appId, tasks: [] })).status, 200)
  assert.deepEqual((await readLogs(first)).data, { snapshot: null })
  assert.deepEqual(await uploadLogs(first, logs), { status: 200, data: { ok: true } })
  assert.equal((await uploadLogs(second, logs)).status, 403)
  assert.equal((await uploadLogs(first, { ...logs, source: '../run.log' })).status, 400)
  assert.equal((await uploadLogs(first, { ...logs, lines: Array(161).fill('1') })).status, 400)
  const oversizedLogs = { ...logs, lines: Array(160).fill('铺'.repeat(1000)) }
  assert.equal((await uploadLogs(first, oversizedLogs)).status, 413)
  assert.equal((await postDevice(first.pairing, '/v1/logs', oversizedLogs, 'invalid')).status, 401)
  assert.equal((await uploadLogs(first, { ...logs, lines: ['1'.repeat(1001)] })).status, 400)
  const { snapshot: currentLogs } = (await readLogs(first)).data
  assert.deepEqual(currentLogs.lines, logs.lines)
  assert.equal(currentLogs.source, logs.source)
  assert.equal(currentLogs.modifiedAt, logs.modifiedAt)
  assert.ok(currentLogs.receivedAt >= logs.modifiedAt)
  const run = {
    appId, taskKey: 'patrol', status: 'success', duration: 2400, eventId: 'same-execution-id',
    finishedAt: Date.now() - 25 * 60 * 60 * 1000, message: '检查完成',
  }
  assert.equal((await submit(first, run)).status, 403)
  const link = { appId, tasks: [{ key: 'patrol', title: '库存巡查', dueTime: '10:00' }] }
  assert.equal((await service.fetch(`/api/devices/${first.deviceId}/links`, {
    ...link, tasks: [{ ...link.tasks[0], dueTime: '29:00' }],
  })).status, 400)
  assert.equal((await service.fetch(`/api/devices/${first.deviceId}/links`, link)).status, 200)
  assert.deepEqual((await sync(first)).data.links, [{ ...link, name: '设备运行试验' }])
  assert.equal((await submit(first, { ...run, finishedAt: Date.now() + 3600000 })).status, 400)

  const accepted = await submit(first, run)
  assert.equal(accepted.status, 200)
  assert.equal(accepted.data.duplicate, false)
  assert.deepEqual((await submit(first, run)).data, { id: accepted.data.id, duplicate: true })
  assert.equal((await service.fetch(`/api/devices/${second.deviceId}/links`, link)).status, 200)
  const secondRun = await submit(second, run)
  assert.equal(secondRun.data.duplicate, false)
  assert.notEqual(secondRun.data.id, accepted.data.id)
  const snapshot = (await service.fetch('/api/workspace')).data
  const record = snapshot.runs.find(({ id }) => id === accepted.data.id)
  assert.equal(record.deviceName, '巡查电脑')
  assert.equal(record.title, '库存巡查')
  assert.equal(record.time, run.finishedAt)
  assert.ok(record.receivedAt > record.time)
  assert.deepEqual(snapshot.devices.find(({ id }) => id === first.deviceId).links, [{
    ...link,
    log: { receivedAt: currentLogs.receivedAt, modifiedAt: currentLogs.modifiedAt, error: currentLogs.error },
  }])
  assert.equal(JSON.stringify(snapshot).includes(first.credential), false)
  assert.equal(JSON.stringify(snapshot).includes(logs.lines[0]), false)
  const overview = (await service.fetch('/api/workspace?services=1')).data
  const monitored = overview.projectOperations.find((project) => project.appId === appId)
  assert.equal(monitored.runCount, 2)
  assert.equal(monitored.tasks.length, 2)
  assert.equal(monitored.logSources.find(({ deviceId }) => deviceId === first.deviceId).log.receivedAt, currentLogs.receivedAt)
  assert.equal(monitored.logSources.find(({ deviceId }) => deviceId === second.deviceId).log, null)
  assert.equal(JSON.stringify(overview).includes(logs.lines[0]), false)
  const revision = (await sync(first)).data.logsRevision

  await service.stop()
  service = await launch(directory)
  assert.equal((await service.fetch('/api/devices')).data.receiver.running, true)
  const restored = await sync(first)
  assert.equal(restored.status, 200)
  assert.notEqual(restored.data.logsRevision, revision)
  assert.deepEqual((await readLogs(first)).data, { snapshot: null })
  assert.equal((await uploadLogs(first, logs)).status, 200)
  assert.equal((await service.fetch(`/api/devices/${first.deviceId}/unlink`, { appId })).status, 200)
  assert.deepEqual((await sync(first)).data.links, [])
  assert.equal((await submit(first, run)).status, 403)
  assert.equal((await uploadLogs(first, logs)).status, 403)
  assert.equal((await readLogs(first)).status, 403)
  assert.equal((await service.fetch(`/api/devices/${first.deviceId}/links`, link)).status, 200)
  assert.deepEqual((await readLogs(first)).data, { snapshot: null })
  assert.equal((await service.fetch(`/api/devices/${first.deviceId}/revoke`, {})).status, 200)
  assert.equal((await sync(first)).status, 401)
  assert.equal((await uploadLogs(first, logs)).status, 401)
  assert.equal((await readLogs(first)).status, 403)
  assert.equal((await service.fetch('/api/devices/receiver', { host: null })).data.receiver.running, false)
  await assert.rejects(postDevice(first.pairing, '/v1/sync', { version: '1.0.1' }, first.credential))
})
