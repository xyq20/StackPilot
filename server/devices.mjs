import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { chmod, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { createServer } from 'node:https'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const configKey = 'device-receiver'
const inviteLife = 15 * 60 * 1000
const futureTolerance = 5 * 60 * 1000
const logPayloadLimit = 256 * 1024
const logSnapshotLimit = 64
const helperPath = new URL('./device-helper.py', import.meta.url)
const digest = (value) => createHash('sha256').update(value).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
const fail = (status, message) => Object.assign(new Error(message), { status })

export function deviceOnline(device, receiverRunning, now) {
  return !device.revoked && receiverRunning &&
    device.lastSeen != null && now - device.lastSeen < 180_000
}

function localIPv4(address) {
  if (!isIPv4(address)) return false
  const [first, second] = address.split('.').map(Number)
  return (
    first === 10 ||
    first === 127 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254)
  )
}

function interfaces() {
  const physical = []
  const virtual = []
  const virtualName = /^(?:br-|bridge|docker|tap|tun|utun|vboxnet|veth|virbr|vmnet|wg)/i
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    const addresses = virtualName.test(name) ? virtual : physical
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal && localIPv4(entry.address)) {
        addresses.push(entry.address)
      }
    }
  }
  return [...new Set([...physical, ...virtual])]
}

function text(data, key, max, required = true) {
  const value = data[key] ?? ''
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw fail(400, '字段格式有误：' + key)
  }
  return value.trim()
}

function integer(data, key, min, max) {
  const value = data[key]
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw fail(400, '数值超出范围：' + key)
  }
  return value
}

function validateTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.length > 50) throw fail(400, '任务列表格式有误')
  const keys = new Set()
  return tasks.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw fail(400, '任务格式有误')
    }
    const key = text(item, 'key', 64)
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(key) || keys.has(key)) {
      throw fail(400, '任务标识只能使用英文字母、数字、点、下划线和连字符，且不能重复')
    }
    keys.add(key)
    const dueTime = text(item, 'dueTime', 5, false)
    if (dueTime && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(dueTime)) {
      throw fail(400, '计划完成时间须为 HH:MM 格式')
    }
    return { key, title: text(item, 'title', 120), dueTime }
  })
}

async function tlsIdentity(directory) {
  const target = path.join(directory, 'device-tls')
  const load = async () => {
    const cert = await readFile(path.join(target, 'certificate.pem'))
    const key = await readFile(path.join(target, 'private-key.pem'))
    return { key, cert, fingerprint: digest(new X509Certificate(cert).raw) }
  }
  try {
    return await load()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const draft = await mkdtemp(path.join(directory, '.device-tls-'))
  try {
    const privateKey = path.join(draft, 'private-key.pem')
    try {
      await run(
        'openssl',
        [
          'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
          '-nodes', '-batch', '-sha256', '-days', '3650', '-subj', '/CN=StackPilot Receiver',
          '-keyout', privateKey, '-out', path.join(draft, 'certificate.pem'),
        ],
        { timeout: 10000, maxBuffer: 16384 },
      )
    } catch (error) {
      if (error.code === 'ENOENT') throw fail(503, '本机找不到 openssl，无法生成接收端证书')
      throw fail(503, '生成接收端证书失败，请检查本机的 openssl 和数据目录')
    }
    await chmod(privateKey, 0o600)
    try {
      await rename(draft, target)
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error
    }
    return await load()
  } finally {
    await rm(draft, { recursive: true, force: true })
  }
}

function tlsJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(JSON.stringify(data))
}

function readRunHistory(history) {
  if (history === undefined) return undefined
  function list(value, max, parse) {
    if (!Array.isArray(value) || value.length > max) throw fail(400, '运行历史格式有误')
    return value.map(parse)
  }
  function record(data, fields) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, '运行历史格式有误')
    return Object.fromEntries(Object.entries(fields).map(([key, max]) => [key, text(data, key, max, false)]))
  }
  const summaryFields = ['api_call_count', 'adopted_count', 'review_count', 'unavailable_count', 'rejected_count', 'decision_count']
  return list(history, 20, (row) => {
    const main = record(row, { id: 32, style_code: 80, title: 240, created_at: 50, finished_at: 50, status: 48, mode: 40 })
    if (!/^[0-9a-f]{32}$/.test(main.id) || !Number.isFinite(Date.parse(main.created_at))) throw fail(400, '运行编号或时间无效')
    if (main.finished_at && !Number.isFinite(Date.parse(main.finished_at))) main.finished_at = ''
    const summary = record(row.model, { stop_reason: 420, not_called_reason: 420 })
    for (const key of summaryFields) {
      summary[key] = row.model[key] == null ? null : integer(row.model, key, 0, 1_000_000)
    }
    return {
      ...main,
      stages: list(row.stages, 20, (stage) => record(stage, { platform: 48, status: 48, error: 300 })),
      model: {
        ...summary,
        decisions: list(row.model.decisions, 12, (choice) => ({
          ...record(choice, {
            platform_id: 48, field_label: 100, excel_value: 140, reason: 640,
            status: 48, readback_status: 48, model: 100, treatment_reason: 240,
          }),
          selected_labels: list(choice.selected_labels, 8, (value) => text({ value }, 'value', 100, false)),
          readback_values: list(choice.readback_values, 8, (value) => text({ value }, 'value', 100, false)),
        })),
      },
      lines: list(row.lines, 50, (value) => {
        if (typeof value !== 'string' || value.length > 1000 || /[\r\n]/.test(value)) throw fail(400, '运行日志格式有误')
        return value
      }),
    }
  })
}

export function createDeviceManager({ store, directory, body, onChange }) {
  const { db, all, one, exec, transaction } = store
  db.exec(`
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY, credentialHash TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      platform TEXT NOT NULL, version TEXT NOT NULL, lastSeen INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS device_invites (
      id TEXT PRIMARY KEY, tokenHash TEXT NOT NULL UNIQUE, expiresAt INTEGER NOT NULL,
      deviceId TEXT REFERENCES devices(id)
    );
    CREATE TABLE IF NOT EXISTS device_projects (
      deviceId TEXT NOT NULL REFERENCES devices(id), appId TEXT NOT NULL REFERENCES apps(id),
      tasks TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (deviceId, appId)
    );
  `)

  let config = JSON.parse(one('SELECT value FROM meta WHERE key=?', configKey)?.value || 'null')
  let active = null
  let lastError = null
  let pending = Promise.resolve()
  const logSnapshots = new Map()
  let logsRevision = randomUUID()
  const logKey = (deviceId, appId) => deviceId + ':' + appId

  function snapshot() {
    const devices = all('SELECT id,name,platform,lastSeen,revoked,version FROM devices ORDER BY name,id')
    const linksByDevice = new Map()
    for (const link of all('SELECT deviceId,appId,tasks FROM device_projects ORDER BY appId')) {
      if (!linksByDevice.has(link.deviceId)) linksByDevice.set(link.deviceId, [])
      const log = logSnapshots.get(logKey(link.deviceId, link.appId))
      linksByDevice.get(link.deviceId).push({
        appId: link.appId,
        tasks: JSON.parse(link.tasks),
        log: log ? { receivedAt: log.receivedAt, modifiedAt: log.modifiedAt, error: log.error } : null,
      })
    }
    const available = interfaces()
    const addressChanged = Boolean(active && config.host !== '127.0.0.1' && !available.includes(config.host))
    return {
      receiver: {
        host: config?.host ?? null,
        port: config?.port ?? null,
        running: Boolean(active && !addressChanged),
        error: addressChanged ? '原局域网地址已变更，请重新选择接收地址' : lastError,
        interfaces: available,
      },
      devices: devices.map(({ revoked, ...device }) => ({
        ...device,
        revoked: Boolean(revoked),
        links: linksByDevice.get(device.id) || [],
      })),
    }
  }

  function authenticate(req) {
    const match = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || '')
    const device = match && one(
      'SELECT id,revoked FROM devices WHERE credentialHash=?',
      digest(match[1]),
    )
    if (!device || device.revoked) throw fail(401, '设备凭据无效或已撤销，请在工作台重新配对')
    return device
  }

  function pair(data) {
    const tokenHash = digest(text(data, 'token', 100))
    const name = text(data, 'name', 80)
    const platform = text(data, 'platform', 40)
    const version = text(data, 'version', 30)
    const deviceId = randomUUID()
    const credential = secret()
    const now = Date.now()
    transaction(() => {
      const invite = one(
        'SELECT id FROM device_invites WHERE tokenHash=? AND expiresAt>? AND deviceId IS NULL',
        tokenHash,
        now,
      )
      if (!invite) throw fail(409, '配对码已过期、已使用或无效')
      exec(
        'INSERT INTO devices(id,credentialHash,name,platform,lastSeen,version) VALUES(?,?,?,?,?,?)',
        deviceId, digest(credential), name, platform, now, version,
      )
      exec('UPDATE device_invites SET deviceId=? WHERE id=?', deviceId, invite.id)
    })
    return { deviceId, credential }
  }

  function sync(device, data) {
    const version = text(data, 'version', 30)
    exec('UPDATE devices SET lastSeen=?,version=? WHERE id=?', Date.now(), version, device.id)
    const links = all(`
      SELECT p.appId,p.tasks,a.name FROM device_projects p
      JOIN apps a ON a.id=p.appId WHERE p.deviceId=? AND a.demo=0 AND a.lifecycle='active'
      ORDER BY a.name,p.appId
    `, device.id)
    return {
      deviceId: device.id,
      links: links.map(({ tasks, ...link }) => ({ ...link, tasks: JSON.parse(tasks) })),
      logsRevision,
    }
  }

  function activeProjectLink(deviceId, appId) {
    return one(`
      SELECT p.tasks FROM device_projects p JOIN apps a ON a.id=p.appId
      WHERE p.deviceId=? AND p.appId=? AND a.demo=0 AND a.lifecycle='active'
    `, deviceId, appId)
  }

  function report(device, data) {
    const appId = text(data, 'appId', 100)
    const link = activeProjectLink(device.id, appId)
    const taskKey = text(data, 'taskKey', 64)
    const task = link && JSON.parse(link.tasks).find(({ key }) => key === taskKey)
    if (!task) throw fail(403, '该设备尚未关联此项目或任务')
    const status = text(data, 'status', 20)
    if (!['success', 'failed'].includes(status)) throw fail(400, '执行结果须为 success 或 failed')
    const now = Date.now()
    const result = store.record(appId, {
      title: task.title,
      deviceId: device.id,
      taskKey,
      eventId: text(data, 'eventId', 128),
      status,
      duration: integer(data, 'duration', 0, 31536000000),
      message: text(data, 'message', 400, false),
      finishedAt: integer(data, 'finishedAt', 1, now + futureTolerance),
    })
    exec('UPDATE devices SET lastSeen=? WHERE id=?', now, device.id)
    return result
  }

  function receiveLogs(device, data) {
    const appId = text(data, 'appId', 100)
    if (!activeProjectLink(device.id, appId)) throw fail(403, '该设备尚未关联此项目')
    const source = text(data, 'source', 240, false)
    const error = text(data, 'error', 240, false)
    const { lines } = data
    if (
      !Array.isArray(lines) ||
      lines.length > 160 ||
      lines.some((line) => typeof line !== 'string' || line.length > 1000 || /[\r\n]/.test(line))
    ) throw fail(400, '日志须为最多 160 行，每行不超过 1000 个字符')
    const parts = source ? source.split('/') : []
    if (
      parts.length > 2 ||
      parts.some((part) => !part.trim() || /^\.{1,2}$/.test(part) || /[\\:\p{C}]/u.test(part))
    ) throw fail(400, '日志来源应为文件名或直接上级目录与文件名')
    const receivedAt = Date.now()
    const modifiedAt = data.modifiedAt == null
      ? null
      : integer(data, 'modifiedAt', 1, receivedAt + futureTolerance)
    if (lines.length && (!source || modifiedAt == null)) throw fail(400, '缺少日志来源或更新时间')
    const history = readRunHistory(data.history)

    const key = logKey(device.id, appId)
    logSnapshots.delete(key)
    if (logSnapshots.size >= logSnapshotLimit) {
      logSnapshots.delete(logSnapshots.keys().next().value)
    }
    logSnapshots.set(key, { source, modifiedAt, receivedAt, lines, error, history })
  }

  async function accept(req, res) {
    try {
      if (!localIPv4(req.socket.remoteAddress)) throw fail(403, '接收端仅接受局域网设备')
      const isLogs = req.url === '/v1/logs'
      const isUpdate = req.url === '/v1/helper'
      if (!isLogs && !isUpdate && !['/v1/pair', '/v1/sync', '/v1/runs'].includes(req.url)) throw fail(404, '接口不存在')
      if (req.method !== 'POST') throw fail(405, '请使用 POST')
      if (isLogs || isUpdate) authenticate(req)
      if (isLogs && Number(req.headers['content-length']) > logPayloadLimit) {
        throw fail(413, '请求内容过大')
      }
      const data = await body(req, isLogs ? logPayloadLimit : 8192)
      if (req.url === '/v1/pair') {
        tlsJson(res, 201, pair(data))
        onChange()
        return
      }
      const device = authenticate(req)
      if (isUpdate) {
        const content = await readFile(helperPath)
        authenticate(req)
        const version = content.toString('utf8').match(/^VERSION = "(\d+\.\d+\.\d+)"$/m)?.[1]
        if (!version || content.length > 128 * 1024) throw fail(503, '助手更新文件不可用')
        tlsJson(res, 200, { version, sha256: digest(content), content: content.toString('base64') })
        return
      }
      if (isLogs) {
        receiveLogs(device, data)
        tlsJson(res, 200, { ok: true })
        return
      }
      if (req.url === '/v1/sync') {
        tlsJson(res, 200, sync(device, data))
        return
      }
      const result = report(device, data)
      tlsJson(res, 200, result)
      if (!result.duplicate) onChange()
    } catch (error) {
      if (req.aborted || res.destroyed) return
      if (!error.status) console.error('StackPilot device receiver:', error)
      if (!res.headersSent) {
        tlsJson(res, error.status || 500, { error: error.status ? error.message : '上报服务暂时不可用' })
      }
    }
  }

  async function bind(requested) {
    if (!interfaces().includes(requested.host) && requested.host !== '127.0.0.1') {
      throw fail(400, '请选择这台电脑上可用的局域网 IP 地址')
    }
    const { key, cert, fingerprint } = await tlsIdentity(directory)
    const listener = createServer({
      key, cert, minVersion: 'TLSv1.2', handshakeTimeout: 8000,
      headersTimeout: 8000, requestTimeout: 12000, keepAliveTimeout: 2000,
      maxHeaderSize: 8192, connectionsCheckingInterval: 1000,
    }, accept)
    listener.maxConnections = 100
    await new Promise((resolve, reject) => {
      const rejected = (error) => {
        reject(fail(503, error.code === 'EADDRINUSE' ? '接收端口已被占用，请选择其他端口' : '无法监听该地址，请检查本机网络设置'))
      }
      listener.once('error', rejected)
      listener.listen(requested.port, requested.host, () => {
        listener.off('error', rejected)
        resolve()
      })
    })
    listener.on('error', () => {
      if (active?.listener === listener) lastError = '上报接收端遇到网络错误'
    })
    return { listener, fingerprint }
  }

  function close(receiver) {
    if (!receiver) return
    receiver.listener.close()
    receiver.listener.closeAllConnections()
  }

  async function activate(requested, save) {
    if (active && requested?.host === config.host && requested.port === config.port) return
    const next = requested ? await bind(requested) : null
    try {
      if (save) {
        transaction(() => {
          exec('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', configKey, JSON.stringify(requested))
          exec('DELETE FROM device_invites WHERE deviceId IS NULL')
        })
      }
    } catch (error) {
      close(next)
      throw error
    }
    const prior = active
    config = requested
    active = next
    lastError = null
    if (!requested) {
      logSnapshots.clear()
      logsRevision = randomUUID()
    }
    close(prior)
  }

  function serialActivate(requested, save) {
    const operation = pending.then(() => activate(requested, save))
    pending = operation.catch(() => {})
    return operation
  }

  async function start() {
    if (!config) return
    try {
      await serialActivate(config, false)
    } catch (error) {
      lastError = error.status ? error.message : '无法初始化接收端证书，请检查数据目录'
    }
  }

  function invite() {
    if (!active || (config.host !== '127.0.0.1' && !interfaces().includes(config.host))) {
      throw fail(409, '请先启用可用的局域网上报接收端')
    }
    const inviteId = randomUUID()
    const token = secret()
    const expiresAt = Date.now() + inviteLife
    transaction(() => {
      exec('DELETE FROM device_invites WHERE expiresAt<=?', Date.now())
      exec('INSERT INTO device_invites(id,tokenHash,expiresAt) VALUES(?,?,?)', inviteId, digest(token), expiresAt)
    })
    const payload = {
      url: `https://${config.host}:${config.port}`,
      fingerprint: active.fingerprint,
      token,
    }
    return { code: 'SP1.' + Buffer.from(JSON.stringify(payload)).toString('base64url'), expiresAt, inviteId }
  }

  async function handleLocal(req, res, route, json) {
    if (route !== '/api/devices' && !route.startsWith('/api/devices/')) return false
    if (req.method === 'GET' && route === '/api/devices') {
      json(200, snapshot())
      return true
    }
    const logsRoute = /^\/api\/devices\/([\w-]+)\/logs$/.exec(route)
    if (req.method === 'GET' && logsRoute) {
      const [, deviceId] = logsRoute
      const device = one('SELECT revoked FROM devices WHERE id=?', deviceId)
      if (!device) throw fail(404, '找不到该设备')
      if (device.revoked) throw fail(403, '设备已撤销')
      const appId = text({ appId: new URL(req.url, 'http://localhost').searchParams.get('app') }, 'appId', 100)
      if (!activeProjectLink(deviceId, appId)) throw fail(403, '该设备尚未关联此项目')
      json(200, { snapshot: logSnapshots.get(logKey(deviceId, appId)) ?? null })
      return true
    }
    const inviteRoute = /^\/api\/devices\/invites\/([\w-]+)$/.exec(route)
    if (req.method === 'GET' && inviteRoute) {
      const state = one('SELECT expiresAt,deviceId FROM device_invites WHERE id=?', inviteRoute[1])
      if (!state) throw fail(404, '找不到该配对码，请重新生成')
      json(200, state)
      return true
    }
    if (req.method === 'GET' && route === '/api/devices/helper.py') {
      const content = await readFile(helperPath)
      res.writeHead(200, {
        'Content-Type': 'text/x-python; charset=utf-8',
        'Content-Disposition': 'attachment; filename="StackPilot-Device.py"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      res.end(content)
      return true
    }
    if (req.method !== 'POST') throw fail(405, '请使用接入管理支持的请求方法')
    const data = await body(req)
    if (route === '/api/devices/receiver') {
      const requested = data.host === null ? null : {
        host: text(data, 'host', 15),
        port: integer(data, 'port', 1024, 65535),
      }
      await serialActivate(requested, true)
      json(200, snapshot())
      return true
    }
    if (route === '/api/devices/invites') {
      json(201, invite())
      return true
    }
    const match = /^\/api\/devices\/([\w-]+)\/(links|unlink|revoke)$/.exec(route)
    if (!match) throw fail(404, '接口不存在')
    const [, deviceId, action] = match
    const device = one('SELECT revoked FROM devices WHERE id=?', deviceId)
    if (!device) throw fail(404, '找不到该设备')
    if (action === 'revoke') {
      exec('UPDATE devices SET revoked=1 WHERE id=?', deviceId)
      for (const key of logSnapshots.keys()) {
        if (key.startsWith(deviceId + ':')) logSnapshots.delete(key)
      }
    } else if (action === 'unlink') {
      const appId = text(data, 'appId', 100)
      exec('DELETE FROM device_projects WHERE deviceId=? AND appId=?', deviceId, appId)
      logSnapshots.delete(logKey(deviceId, appId))
      logsRevision = randomUUID()
    } else {
      if (device.revoked) throw fail(409, '设备已撤销，请重新配对')
      const appId = text(data, 'appId', 100)
      if (!one("SELECT id FROM apps WHERE id=? AND demo=0 AND lifecycle='active'", appId)) {
        throw fail(404, '找不到使用中的真实项目')
      }
      exec(`INSERT INTO device_projects(deviceId,appId,tasks) VALUES(?,?,?)
        ON CONFLICT(deviceId,appId) DO UPDATE SET tasks=excluded.tasks`,
      deviceId, appId, JSON.stringify(validateTasks(data.tasks)))
    }
    json(200, snapshot())
    return true
  }

  return { start, snapshot, handleLocal }
}
