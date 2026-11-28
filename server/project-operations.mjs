import { deviceOnline } from './devices.mjs'

const attentionTasks = new Set(['failed', 'partial', 'missing', 'unknown', 'waiting'])
const failedTasks = new Set(['failed', 'partial'])
const priority = { error: 0, warning: 1, null: 2 }

// Read model for the operations board. Source data stays with its collector.
export function projectOperations({
  apps,
  dailyTasks,
  runs,
  alerts,
  devices,
  serviceStatus,
  receiverRunning,
  now,
}) {
  const projects = new Map(
    apps.filter((app) => !app.demo && app.lifecycle === 'active').map((app) => [
      app.id,
      {
        appId: app.id,
        name: app.name,
        tasks: [],
        logSources: [],
        services: [],
        heartbeat: app.lastSeen == null ? null : { status: app.health, at: app.lastSeen },
        latestRun: null,
        runCount: 0,
        alertCount: 0,
        attention: null,
      },
    ]),
  )

  for (const task of dailyTasks) projects.get(task.appId)?.tasks.push(task)
  for (const service of serviceStatus) projects.get(service.appId)?.services.push(service)
  for (const alert of alerts) {
    const project = projects.get(alert.appId)
    if (project && alert.state !== 'resolved') {
      project.alertCount++
      if (alert.level === 'error') project.attention = 'error'
    }
  }
  for (const run of runs) {
    const project = projects.get(run.appId)
    if (!project || run.time > now) continue
    project.runCount++
    if (!project.latestRun || run.time > project.latestRun.time) {
      const { id, title, time, status, deviceName } = run
      project.latestRun = { id, title, time, status, deviceName }
    }
  }
  for (const device of devices) {
    if (device.revoked) continue
    const online = deviceOnline(device, receiverRunning, now)
    for (const link of device.links) {
      projects.get(link.appId)?.logSources.push({
        deviceId: device.id,
        name: device.name,
        online,
        log: link.log ?? null,
      })
    }
  }

  return [...projects.values()]
    .filter((project) => project.tasks.length || project.logSources.length ||
      project.services.length || project.heartbeat || project.runCount || project.alertCount)
    .map((project) => {
      const hasFailure = project.tasks.some((task) => failedTasks.has(task.status))
      const needsAttention =
        project.alertCount > 0 ||
        project.tasks.some((task) => attentionTasks.has(task.status)) ||
        project.logSources.some((source) => !source.online || source.log?.error) ||
        project.services.some((service) => service.status !== 'online') ||
        (project.heartbeat && project.heartbeat.status !== 'healthy')
      const attention = hasFailure || project.attention === 'error'
        ? 'error'
        : needsAttention ? 'warning' : null
      let latestAt = Math.max(project.latestRun?.time ?? 0, project.heartbeat?.at ?? 0)
      for (const task of project.tasks)
        latestAt = Math.max(latestAt, task.latestAt ?? 0, task.recoveredAt ?? 0)
      for (const { log } of project.logSources)
        latestAt = Math.max(latestAt, log?.receivedAt ?? 0)

      return { ...project, attention, latestAt: latestAt || null }
    })
    .sort((a, b) => {
      return priority[a.attention] - priority[b.attention] ||
        (b.latestAt ?? 0) - (a.latestAt ?? 0) ||
        a.name.localeCompare(b.name, 'zh-CN') || a.appId.localeCompare(b.appId)
    })
}
