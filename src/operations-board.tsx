import {
  ArrowRight,
  Boxes,
  CalendarClock,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  ExternalLink,
  FileText,
  History,
  Search,
  type LucideIcon,
} from 'lucide-react'
import { useId, useState } from 'react'
import type { CatalogDialog } from './catalog-dialogs'
import { RemoteLogDialog } from './device-access'
import type { Dialog } from './dialogs'
import { healthName, type App, type DailyTask, type ProjectOperations, type View, type Workspace } from './model'
import './operations-board.css'

type Props = {
  w: Workspace
  live: boolean
  open: (d: CatalogDialog) => void
  go: (view: View, id?: string) => void
  legacy: (d: NonNullable<Dialog>) => void
  notify: (message: string) => void
}

const taskStates = {
  success: '成功',
  failed: '失败',
  partial: '部分失败',
  waiting: '待后续处理',
  running: '运行中',
  upcoming: '待执行',
  missing: '未见执行记录',
  unknown: '待确认',
  disabled: '已停用',
} satisfies Record<DailyTask['status'], string>

const attentionOrder: DailyTask['status'][] = [
  'failed', 'partial', 'missing', 'unknown', 'waiting', 'running', 'upcoming', 'success', 'disabled',
]

const dateTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

function Metric({
  label, value, detail, icon: Icon, tone, onClick,
}: {
  label: string
  value: number
  detail: string
  icon: LucideIcon
  tone: string
  onClick?: () => void
}) {
  const contents = (
    <>
      <span className="board-metric-head"><Icon size={16} />{label}</span>
      <strong>{value}</strong>
      <span className="board-metric-detail">{detail}</span>
      {onClick && <ChevronRight className="board-metric-arrow" size={16} aria-hidden="true" />}
    </>
  )
  const className = 'board-metric board-metric-' + tone
  return onClick ? (
    <button type="button" className={className} onClick={onClick}>{contents}</button>
  ) : <div className={className}>{contents}</div>
}

function TaskStatus({ status, recovered }: { status: DailyTask['status']; recovered?: boolean }) {
  return (
    <span className={'board-state board-state-' + status}>
      {status === 'success' ? <Check size={12} /> : <i />}
      {status === 'success' && recovered ? '补跑成功' : taskStates[status]}
    </span>
  )
}

function TaskRow({ task, legacy }: { task: DailyTask; legacy: Props['legacy'] }) {
  const hasError = task.status === 'failed' || task.status === 'partial'
  const runId = task.runId
  const latestLog = task.logs?.[0]
  return (
    <li className="board-task">
      <div className="board-task-name">
        <strong>{task.title}</strong>
        <small>{task.schedule || '未设置时间'}</small>
      </div>
      <div className="board-result">
        <TaskStatus status={task.status} recovered={Boolean(task.recoveredAt)} />
        {task.detail && <p className={hasError ? 'board-task-error' : undefined}>{task.detail}</p>}
      </div>
      <div className="board-last">
        <small>{task.source}</small>
        <span>{task.latestAt == null ? '暂无执行记录' : dateTime.format(task.latestAt)}</span>
        {runId && (
          <button className="board-link" type="button" onClick={() => legacy({ type: 'run', id: runId })}>
            执行详情 <ChevronRight size={12} />
          </button>
        )}
      </div>
      {task.logs && (
        <details className="board-task-logs">
          <summary>
            实时日志
            <small>{latestLog ? clock.format(latestLog.at) + ' · ' + latestLog.message : '暂无日志'}</small>
          </summary>
          <ul aria-label={task.title + '最近日志'}>
            {task.logs.map((entry) => (
              <li key={entry.id}>
                <time dateTime={new Date(entry.at).toISOString()}>{dateTime.format(entry.at)}</time>
                <span className={entry.failed ? 'board-task-error' : undefined}>
                  {entry.message}{entry.detail && ' · ' + entry.detail}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  )
}

function ProjectDetails({ project, open, go, legacy, viewLogs }: Pick<Props, 'open' | 'go' | 'legacy'> & {
  project: ProjectOperations
  viewLogs: (deviceId: string, appId: string) => void
}) {
  const { appId, tasks, services, heartbeat, latestRun, runCount, alertCount } = project
  const recentRun = tasks.some((task) => task.runId === latestRun?.id && task.runId)
    ? null : latestRun
  const logSources = [...project.logSources].sort(
    (a, b) => (b.log?.receivedAt ?? 0) - (a.log?.receivedAt ?? 0) || a.name.localeCompare(b.name, 'zh-CN'),
  )
  return (
    <>
      <div className="board-project-actions">
        <button className="board-link" type="button" onClick={() => open({ type: 'asset', id: appId })}>项目档案 <ChevronRight size={13} /></button>
        {(runCount > 0 || !logSources.length) && (
          <button className="board-link" type="button" onClick={() => go('runs', appId)}>
            <History size={14} /> 运行记录 {runCount > 0 && <span>（{runCount}）</span>}
          </button>
        )}
        {alertCount > 0 && (
          <button className="board-link" type="button" onClick={() => go('alerts', appId)}>
            <CircleAlert size={14} /> 待处理告警（{alertCount}）
          </button>
        )}
      </div>
      {tasks.length > 0 && (
        <section>
          <h3 className="board-section-label">今日任务</h3>
          <ul className="board-task-list">
            {[...tasks].sort((a, b) =>
              attentionOrder.indexOf(a.status) - attentionOrder.indexOf(b.status) ||
              (b.latestAt ?? 0) - (a.latestAt ?? 0),
            ).map((task) => <TaskRow key={task.id} task={task} legacy={legacy} />)}
          </ul>
        </section>
      )}
      {logSources.length > 0 && (
        <section>
          <h3 className="board-section-label">设备日志</h3>
          <ul className="board-task-list">
            {logSources.map(({ deviceId, name, online, log }) => (
              <li className="board-log-row" key={deviceId}>
                <div>
                  <strong>{name}</strong>
                  <span className={'board-state board-state-' + (online ? 'success' : 'unknown')}>
                    <i />{online ? '设备在线' : '设备离线'}
                  </span>
                </div>
                <div>
                  <small>{log ? '接收于 ' + dateTime.format(log.receivedAt) : '尚未收到日志'}</small>
                  {log?.error && <small className="board-task-error">{log.error}</small>}
                </div>
                {logSources.length > 1 && (
                  <button className="board-link" type="button" onClick={() => viewLogs(deviceId, appId)} aria-label={'查看日志 · ' + name}>
                    查看日志 <ChevronRight size={13} />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {(recentRun || services.length > 0 || heartbeat) && (
        <section className="board-project-footer" aria-label="运行与连接状态">
          {recentRun && (
            <button className="board-link board-recent-run" type="button" onClick={() => legacy({ type: 'run', id: recentRun.id })}>
              最近上报 <strong>{recentRun.title}</strong> <TaskStatus status={recentRun.status} />
              <small>{[recentRun.deviceName, dateTime.format(recentRun.time)].filter(Boolean).join(' · ')}</small>
              <ChevronRight size={12} />
            </button>
          )}
          {services.map((service) => (
            <span className="board-connection" key={service.appId} title={service.detail}>
              本机服务
              <span className={'board-state board-state-' + (service.status === 'online' ? 'success' : 'unknown')}>
                <i />{service.status === 'online' ? '在线' : service.status === 'unreachable' ? '连接失败' : '待确认'}
              </span>
            </span>
          ))}
          {heartbeat && (
            <span className="board-connection" title={dateTime.format(heartbeat.at)}>
              心跳 <span className={'board-state board-state-' + (heartbeat.status === 'healthy' ? 'success' : 'unknown')}>
                <i />{healthName[heartbeat.status]}
              </span>
            </span>
          )}
        </section>
      )}
    </>
  )
}

function ProjectRow({ project, expanded, toggle, ...details }: Parameters<typeof ProjectDetails>[0] & {
  expanded: boolean
  toggle: () => void
}) {
  const id = useId()
  const logSource = project.logSources.length === 1 ? project.logSources[0] : null
  const workbenchUrl = project.services.find((service) => service.status === 'online' && service.url)?.url
  const disabled = project.tasks.filter((task) => task.status === 'disabled').length
  const counts = [
    project.tasks.length > 0 && project.tasks.length + ' 项任务',
    disabled > 0 && disabled + ' 项停用',
    project.logSources.length > 0 && project.logSources.length + ' 台设备',
    project.services.length > 0 && '本机服务',
    project.runCount > 0 && project.runCount + ' 条上报记录',
    project.heartbeat && '程序心跳',
  ].filter(Boolean)
  return (
    <li className="board-project">
      <div className="board-project-header">
        <button className="board-project-toggle" type="button" onClick={toggle} aria-expanded={expanded} aria-controls={id}>
          <ChevronRight className="board-project-chevron" size={16} aria-hidden="true" />
          <span className="board-project-name">
            <strong>{project.name}</strong>
            <small>{counts.join(' · ') || '待处理告警'}</small>
          </span>
          {project.attention && (
            <span className={'board-state board-state-' + (project.attention === 'error' ? 'failed' : 'unknown')}>
              <i />{project.attention === 'error' ? '有异常' : '需关注'}
            </span>
          )}
          {project.latestAt && (
            <time className="board-project-time" title="最近活动" dateTime={new Date(project.latestAt).toISOString()}>
              {dateTime.format(project.latestAt)}
            </time>
          )}
        </button>
        {workbenchUrl && (
          <a className="board-project-shortcut" href={workbenchUrl} target="_blank" rel="noreferrer"
            aria-label={'打开工作台 · ' + project.name}>
            <ExternalLink size={14} /> 打开工作台
          </a>
        )}
        {logSource && (
          <button className="board-project-shortcut" type="button"
            onClick={() => details.viewLogs(logSource.deviceId, project.appId)}
            aria-label={'查看日志 · ' + project.name}>
            <FileText size={14} /> 查看日志
          </button>
        )}
      </div>
      <div id={id} className="board-project-body" hidden={!expanded}>
        {expanded && <ProjectDetails project={project} {...details} />}
      </div>
    </li>
  )
}

function ProjectsPanel({ w, live, open, go, legacy, notify, programs, projects }: Props & {
  programs: Map<string, App>
  projects: ProjectOperations[]
}) {
  const [filter, setFilter] = useState<'all' | 'attention'>('all')
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(projects.slice(0, 1).map((project) => project.appId)))
  const [selected, setSelected] = useState<{ deviceId: string; appId: string } | null>(null)
  const q = query.trim().toLocaleLowerCase('zh-CN')
  const visible = projects.filter((project) =>
    (filter === 'all' || project.attention) &&
    [project.name, project.appId, ...project.tasks.map((t) => t.title), ...project.logSources.map((s) => s.name)]
      .some((name) => name.toLocaleLowerCase('zh-CN').includes(q)),
  )
  const attentionCount = projects.filter((project) => project.attention).length
  const selectedProject = projects.find(({ appId }) => appId === selected?.appId)
  const source = selectedProject?.logSources.find(({ deviceId }) => deviceId === selected?.deviceId)
  const app = selectedProject && programs.get(selectedProject.appId)
  const device = source && w.devices?.find(({ id }) => id === source.deviceId)

  return (
    <section className="board-panel" aria-labelledby="board-projects-title">
      <header className="board-heading">
        <h2 id="board-projects-title"><FileText size={18} /> 项目运行与日志</h2>
        <span>{live && '实时同步 · '}北京时间 {clock.format(w.now)} 更新</span>
      </header>
      <div className="board-project-tools">
        <div className="board-filters" role="group" aria-label="项目状态">
          <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部 <span>{projects.length}</span></button>
          <button type="button" aria-pressed={filter === 'attention'} onClick={() => setFilter('attention')}>需关注 <span>{attentionCount}</span></button>
        </div>
        <label className="board-project-search">
          <Search size={15} aria-hidden="true" />
          <input type="search" aria-label="搜索项目、任务或设备" placeholder="搜索项目、任务或设备" value={query}
            onChange={(event) => setQuery(event.target.value)} />
        </label>
        <button className="board-link board-connect" type="button" onClick={() => go('connect')}>接入管理 <ArrowRight size={13} /></button>
      </div>
      {visible.length ? (
        <ul className="board-project-list">
          {visible.map((project) => (
            <ProjectRow key={project.appId} project={project} expanded={expanded.has(project.appId)}
              toggle={() => setExpanded((previous) => {
                const next = new Set(previous)
                if (next.has(project.appId)) next.delete(project.appId)
                else next.add(project.appId)
                return next
              })}
              open={open} go={go} legacy={legacy}
              viewLogs={(deviceId, appId) => setSelected({ deviceId, appId })}
            />
          ))}
        </ul>
      ) : (
        <p className="board-empty">
          {projects.length ? '没有匹配的项目。' : '暂无项目运行数据。接入任务、心跳或设备后，相关记录会显示在这里。'}
        </p>
      )}
      {source && app && device && (
        <RemoteLogDialog key={device.id + ':' + app.id} device={device} app={app} online={source.online}
          close={() => setSelected(null)} notify={notify} />
      )}
    </section>
  )
}

export function OperationsBoard({ w, live, open, go, legacy, notify }: Props) {
  const active = w.apps.filter((app) => app.lifecycle === 'active' && !app.demo)
  const programs = new Map(active.map((app) => [app.id, app]))
  const modules = active.filter((app) => app.project.form === 'module').length
  const projects = w.projectOperations
  const rows = (w.dailyTasks ?? []).filter((task) => programs.has(task.appId))
  const count = (status: DailyTask['status']) => rows.filter((task) => task.status === status).length
  const failed = count('failed')
  const partial = count('partial')
  const disabled = count('disabled')
  const recovered = rows.filter((task) => task.recoveredAt).length
  const successPrograms = new Set(rows.filter((task) => task.status === 'success').map((task) => task.appId)).size

  return (
    <div className="ops-board">
      <section className="board-metrics" aria-label="运行概览">
        <Metric label="在用程序" value={active.length} detail={'含 ' + modules + ' 个工具箱子工具'}
          icon={Boxes} tone="main" onClick={() => go('apps')} />
        <Metric label="今日任务" value={rows.length - disabled}
          detail={['待执行 ' + count('upcoming'), '运行中 ' + count('running'), disabled && '另有 ' + disabled + ' 项停用'].filter(Boolean).join(' · ')}
          icon={CalendarClock} tone="schedule" />
        <Metric label="执行成功" value={count('success')}
          detail={'涉及 ' + successPrograms + ' 个项目' + (recovered ? ' · ' + recovered + ' 项补跑成功' : '')}
          icon={CircleCheck} tone="success" />
        <Metric label="执行异常" value={failed + partial}
          detail={'失败 ' + failed + ' · 部分失败 ' + partial}
          icon={CircleAlert} tone={failed + partial ? 'danger' : 'neutral'} />
      </section>
      {projects ? (
        <ProjectsPanel w={w} live={live} open={open} go={go} legacy={legacy} notify={notify} programs={programs} projects={projects} />
      ) : <p className="board-empty" role="status">正在读取项目运行数据…</p>}
    </div>
  )
}
