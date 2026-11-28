import { readFile } from 'node:fs/promises'
import path from 'node:path'

// Inventory Workbench serves this small maintenance record verbatim from its
// data directory. Match the timestamp before attributing a port to a checkout.
async function inventoryService(app) {
  const result = {
    appId: app.id,
    status: 'unknown',
    detail: '未能核实本机服务',
  }
  let origin = 'http://127.0.0.1:8788'
  if (app.url) {
    try {
      const url = new URL(app.url)
      if (
        !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        !['http:', 'https:'].includes(url.protocol)
      )
        return result
      origin = url.origin
    } catch {
      return result
    }
  }
  if (!app.folder || !path.isAbsolute(app.folder)) return result
  const file = path.join(app.folder, '.local', 'data-retention-status.json')
  let local
  try {
    local = JSON.parse(await readFile(file, 'utf8'))
    if (!local.checkedAt || !(local.retentionDays > 0)) return result
  } catch {
    return result
  }
  try {
    const response = await fetch(origin + '/api/data-retention-status', {
      signal: AbortSignal.timeout(800),
      redirect: 'error',
    })
    if (
      !response.ok ||
      !response.headers.get('content-type')?.includes('application/json')
    ) {
      await response.body?.cancel()
      return result
    }
    const remote = await response.json()
    if (
      remote.checkedAt !== local.checkedAt ||
      remote.retentionDays !== local.retentionDays
    )
      return result
    return {
      appId: app.id,
      status: 'online',
      detail: '本机状态接口已响应',
      url: origin,
    }
  } catch {
    return {
      ...result,
      status: 'unreachable',
      detail: '本机服务入口暂时无法连接',
    }
  }
}

export async function serviceStatus(apps, tasks, root) {
  const inventory = new Set(
    tasks
      .filter((task) => task.id === 'inventory-patrol')
      .map((task) => task.appId),
  )
  const checks = []
  for (const app of apps) {
    if (app.demo || app.lifecycle !== 'active') continue
    if (app.folder && path.resolve(app.folder) === path.resolve(root))
      checks.push({
        appId: app.id,
        status: 'online',
        detail: '当前工作台已响应',
      })
    else if (inventory.has(app.id)) checks.push(inventoryService(app))
  }
  return Promise.all(checks)
}
