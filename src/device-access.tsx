import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  Cable,
  Check,
  ChevronDown,
  Copy,
  Download,
  FileText,
  Link2,
  Monitor,
  Plus,
  Radio,
  RefreshCw,
  Settings2,
  Unlink2,
  X,
} from 'lucide-react'
import { api, relative, stamp, type App, type Device, type DeviceTask } from './model'
import { DeviceRunHistory, type RemoteRun } from './device-run-history'
import './device-access.css'

type Receiver = {
  host: string | null
  port: number | null
  running: boolean
  error: string | null
  interfaces: string[]
}
type Devices = { receiver: Receiver; devices: Device[] }
type Invite = { code: string; expiresAt: number; inviteId: string }
type LogSnapshot = {
  source: string
  modifiedAt: number | null
  receivedAt: number
  lines: string[]
  error: string
  history?: RemoteRun[]
}
type Selection =
  | { type: 'receiver' }
  | { type: 'link'; deviceId: string; appId?: string }
  | { type: 'logs'; deviceId: string; appId: string }
  | { type: 'revoke' | 'unlink'; deviceId: string; appId?: string }
type Notice = (message: string) => void

function Modal({
  title,
  close,
  children,
  wide = false,
}: {
  title: string
  close: () => void
  children: ReactNode
  wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return (
    <dialog
      className={'cd-dialog device-dialog' + (wide ? ' device-dialog-wide' : '')}
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
    >
      <header className="cd-head">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="cd-icon" aria-label="关闭" onClick={close}>
          <X size={18} />
        </button>
      </header>
      {children}
    </dialog>
  )
}

function Problem({ message }: { message: string }) {
  return message ? <p className="device-problem" role="alert">{message}</p> : null
}

async function copy(value: string, notify: Notice) {
  try {
    await navigator.clipboard.writeText(value)
    notify('已复制')
  } catch {
    notify('无法自动复制，请选择文字后复制。')
  }
}

function ReceiverField({
  receiver,
  host,
  port,
  setHost,
  setPort,
}: {
  receiver: Receiver
  host: string
  port: string
  setHost: (host: string) => void
  setPort: (port: string) => void
}) {
  return (
    <div className="device-fields device-receiver-fields">
      <label>
        <span>本机局域网地址</span>
        <select value={host} onChange={(event) => setHost(event.target.value)} required>
          {!host && <option value="">未检测到局域网地址</option>}
          {receiver.host && !receiver.interfaces.includes(receiver.host) && (
            <option value={receiver.host}>{receiver.host}（当前不可用）</option>
          )}
          {receiver.interfaces.map((address) => <option key={address}>{address}</option>)}
        </select>
      </label>
      <label>
        <span>上报端口</span>
        <input
          type="number"
          min="1024"
          max="65535"
          required
          value={port}
          onChange={(event) => setPort(event.target.value)}
        />
      </label>
    </div>
  )
}

const preferredAddress = (receiver: Receiver) =>
  receiver.interfaces.includes(receiver.host || '')
    ? receiver.host || ''
    : receiver.interfaces[0] || ''

function ReceiverDialog({
  receiver,
  close,
  refresh,
  notify,
}: {
  receiver: Receiver
  close: () => void
  refresh: () => Promise<Devices | null>
  notify: Notice
}) {
  const [host, setHost] = useState(preferredAddress(receiver))
  const [port, setPort] = useState(String(receiver.port || 5174))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function save(host: string | null) {
    setBusy(true)
    setError('')
    try {
      const next = await api<Devices>('devices/receiver', { host, port: Number(port) })
      await refresh()
      if (host && !next.receiver.running)
        throw Error(next.receiver.error || '上报服务未启动。')
      notify(host ? '局域网上报已启用' : '局域网上报已暂停')
      close()
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="局域网上报设置" close={close}>
      <form onSubmit={(event) => { event.preventDefault(); void save(host) }}>
        <div className="cd-body device-dialog-body">
          {receiver.host && <p>地址或端口变更后，已配对设备需要重新配对。</p>}
          <ReceiverField {...{ receiver, host, port, setHost, setPort }} />
          <Problem message={error} />
        </div>
        <footer className="cd-footer">
          {receiver.host && (
            <button type="button" className="cd-btn device-footer-start" disabled={busy} onClick={() => void save(null)}>
              暂停上报
            </button>
          )}
          <button type="button" className="cd-btn" onClick={close}>取消</button>
          <button className="primary" disabled={busy || !host}>{busy ? '正在保存…' : '保存并启用'}</button>
        </footer>
      </form>
    </Modal>
  )
}

function PairDialog({
  snapshot,
  close,
  refresh,
  linkDevice,
  notify,
}: {
  snapshot: Devices
  close: () => void
  refresh: () => Promise<Devices | null>
  linkDevice: (id: string) => void
  notify: Notice
}) {
  const receiver = snapshot.receiver
  const [host, setHost] = useState(preferredAddress(receiver))
  const [port, setPort] = useState(String(receiver.port || 5174))
  const [invite, setInvite] = useState<Invite | null>(null)
  const [matchedId, setMatchedId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now())
  const active = Boolean(invite && invite.expiresAt > now)
  const paired = snapshot.devices.find((device) => device.id === matchedId && !device.revoked)
  useEffect(() => {
    if (!invite || paired) return
    const check = async () => {
      const now = Date.now()
      setNow(now)
      if (now > invite.expiresAt + 5000) return
      try {
        const result = await api<{ deviceId: string | null }>(
          'devices/invites/' + encodeURIComponent(invite.inviteId),
        )
        if (result.deviceId) {
          setMatchedId(result.deviceId)
          await refresh()
        }
      } catch {
        await refresh()
      }
    }
    const timer = setInterval(() => void check(), 2500)
    void check()
    return () => clearInterval(timer)
  }, [invite, paired, refresh])

  async function generate() {
    if (busy || active || paired || (!receiver.running && !host)) return
    setBusy(true)
    setError('')
    try {
      if (!receiver.running) {
        await api('devices/receiver', { host, port: Number(port) })
        await refresh()
      }
      const result = await api<Invite>('devices/invites', {})
      setNow(Date.now())
      setInvite(result)
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="添加设备" close={close}>
      <form onSubmit={(event) => { event.preventDefault(); void generate() }}>
        <div className="cd-body device-dialog-body">
          {paired ? (
            <div className="device-paired" role="status">
              <Check size={20} /> <span><strong>{paired.name}</strong> 已配对</span>
            </div>
          ) : invite ? (
            <>
              <a href="/api/devices/helper.py" download="StackPilot-Device.py" className="cd-btn device-download">
                <Download size={16} /> 下载 StackPilot 上报助手
              </a>
              <p>把助手放到要接入的电脑。安装 Python 3 后，在文件所在目录运行对应命令，按提示粘贴配对码。</p>
              <div className="device-pair-commands">
                <span>macOS / Linux</span> <code>python3 StackPilot-Device.py pair</code>
                <span>Windows</span> <code>py -3 StackPilot-Device.py pair</code>
              </div>
              {active ? (
                <>
                  <label className="device-pair-code">
                    <span>一次性配对码</span>
                    <div>
                      <input readOnly value={invite.code} onFocus={(event) => event.target.select()} />
                      <button type="button" className="cd-btn" aria-label="复制配对码" onClick={() => void copy(invite.code, notify)}>
                        <Copy size={15} /> 复制
                      </button>
                    </div>
                  </label>
                  <p role="status">等待设备连接 · {stamp(invite.expiresAt)} 过期</p>
                </>
              ) : <p role="status">配对码已过期。可重新生成后再接入。</p>}
            </>
          ) : (
            <>
              <p>配对一次后，这台电脑可以关联多个项目。</p>
              {receiver.running ? (
                <div className="device-receiver-detail">
                  <Radio size={16} /> 上报地址 <code>{receiver.host}:{receiver.port}</code>
                </div>
              ) : <ReceiverField {...{ receiver, host, port, setHost, setPort }} />}
            </>
          )}
          <Problem message={error} />
        </div>
        <footer className="cd-footer">
          <button type="button" className="cd-btn" onClick={close}>{paired ? '完成' : '关闭'}</button>
          {paired ? (
            <button type="button" className="primary" onClick={() => linkDevice(paired.id)}>
              关联项目
            </button>
          ) : !active && (
            <button className="primary" disabled={busy || (!receiver.running && !host)}>
              {busy ? '正在生成…' : receiver.running ? '生成配对码' : '启用并生成配对码'}
            </button>
          )}
        </footer>
      </form>
    </Modal>
  )
}

function taskDraft(): DeviceTask {
  return { key: 'task-' + crypto.randomUUID().slice(0, 8), title: '', dueTime: '' }
}

function LinkDialog({
  device,
  selected,
  apps,
  close,
  apply,
}: {
  device: Device
  selected?: string
  apps: App[]
  close: () => void
  apply: (path: string, data: object, message: string) => Promise<void>
}) {
  const [appId, setAppId] = useState(selected || '')
  const [tasks, setTasks] = useState(
    () => device.links.find((link) => link.appId === selected)?.tasks || [],
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const choices = apps.filter((app) =>
    !app.demo && (app.id === selected ||
      (app.lifecycle === 'active' && !device.links.some((link) => link.appId === app.id))),
  )

  function updateTask(index: number, values: Partial<DeviceTask>) {
    setTasks((previous) => previous.map((task, i) => i === index ? { ...task, ...values } : task))
  }
  async function save() {
    setBusy(true)
    setError('')
    try {
      await apply('devices/' + device.id + '/links', { appId, tasks }, selected ? '任务设置已保存' : '项目已关联')
      close()
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={selected ? '设置上报任务' : '关联项目'} close={close}>
      <form onSubmit={(event) => { event.preventDefault(); void save() }}>
        <div className="cd-body device-dialog-body">
          <p>设备 · {device.name}</p>
          <div className="device-fields">
            <label>
              <span>项目</span>
              <select required disabled={Boolean(selected)} value={appId} onChange={(event) => setAppId(event.target.value)}>
                <option value="">{choices.length ? '选择已登记项目' : '暂无可关联的项目'}</option>
                {choices.map((app) => <option key={app.id} value={app.id}>
                  {app.name}{app.project.machine ? ' · ' + app.project.machine : ''}
                </option>)}
              </select>
            </label>
          </div>
          <div className="device-task-heading">
            <h3>上报任务</h3>
            <button type="button" className="cd-btn" disabled={tasks.length >= 50} onClick={() => setTasks((previous) => [...previous, taskDraft()])}>
              <Plus size={14} /> 添加任务
            </button>
          </div>
          {tasks.map((task, index) => (
            <div className="device-task-editor" key={task.key}>
              <div className="device-fields device-task-fields">
                <label>
                  <span>任务名称</span>
                  <input
                    maxLength={120}
                    required
                    placeholder="例如 库存定时巡查"
                    value={task.title}
                    onChange={(event) => updateTask(index, { title: event.target.value })}
                  />
                </label>
                <label>
                  <span>每日预计完成（北京时间）</span>
                  <input
                    placeholder="HH:MM，例如 09:30"
                    pattern="(?:[01][0-9]|2[0-3]):[0-5][0-9]"
                    maxLength={5}
                    value={task.dueTime}
                    onChange={(event) => updateTask(index, { dueTime: event.target.value })}
                  />
                </label>
              </div>
              <button
                type="button"
                className="cd-icon device-remove-task"
                aria-label={'移除任务 ' + (task.title || index + 1)}
                onClick={() => setTasks((previous) => previous.filter((_, i) => i !== index))}
              >
                <X size={16} />
              </button>
            </div>
          ))}
          {tasks.length ? (
            <p>预计完成时间可留空。在设备上接入任务后，结果会显示在「今日任务执行」。</p>
          ) : <p>可以先关联项目，稍后再添加要上报的任务。</p>}
          <Problem message={error} />
        </div>
        <footer className="cd-footer">
          <button type="button" className="cd-btn" onClick={close}>取消</button>
          <button className="primary" disabled={busy || !appId}>{busy ? '正在保存…' : '保存'}</button>
        </footer>
      </form>
    </Modal>
  )
}

function ConfirmDialog({
  selection,
  device,
  app,
  close,
  apply,
}: {
  selection: Extract<Selection, { type: 'revoke' | 'unlink' }>
  device: Device
  app?: App
  close: () => void
  apply: (path: string, data: object, message: string) => Promise<void>
}) {
  const revoke = selection.type === 'revoke'
  const label = revoke ? '撤销设备' : '解绑项目'
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit() {
    setBusy(true)
    try {
      await apply(
        'devices/' + device.id + '/' + selection.type,
        revoke ? {} : { appId: selection.appId },
        revoke ? '设备已撤销' : '项目已解绑',
      )
      close()
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={label} close={close}>
      <div className="cd-body device-dialog-body">
        <p>
          {revoke
            ? '撤销后，' + device.name + ' 需要重新配对才能上报。'
            : device.name + ' 将停止上报「' + (app?.name ?? selection.appId) + '」的任务。'}
        </p>
        <Problem message={error} />
      </div>
      <footer className="cd-footer">
        <button type="button" className="cd-btn" onClick={close}>取消</button>
        <button type="button" className="cd-btn device-danger" disabled={busy} onClick={() => void submit()}>
          {busy ? '正在处理…' : label}
        </button>
      </footer>
    </Modal>
  )
}

function deviceHelperCommand(platform: string, pythonArgs = '') {
  if (platform.toLowerCase().includes('windows')) {
    return 'py -3 ' + pythonArgs + '"$env:LOCALAPPDATA\\StackPilot Device\\StackPilot-Device.py"'
  }
  if (platform.toLowerCase() === 'linux') return 'python3 StackPilot-Device.py'
  return 'python3 ' + pythonArgs + '"$HOME/Library/Application Support/StackPilot Device/StackPilot-Device.py"'
}

const legacyHelperUpdate = `import base64, hashlib, hmac, runpy, subprocess, sys, tempfile
from pathlib import Path
helper = runpy.run_path(sys.argv[1])
config = helper["paired_config"]()
package = helper["post"](config, "/v1/helper", {}, config["credential"])
if tuple(map(int, package["version"].split("."))) <= tuple(map(int, helper["VERSION"].split("."))):
    sys.exit("当前助手已是最新版本。")
data = base64.b64decode(package["content"], validate=True)
if not hmac.compare_digest(hashlib.sha256(data).hexdigest(), package["sha256"]):
    sys.exit("助手文件校验失败，已取消更新。")
compile(data, "StackPilot-Device.py", "exec")
with tempfile.TemporaryDirectory() as folder:
    file = Path(folder) / "StackPilot-Device.py"
    file.write_bytes(data)
    subprocess.run([sys.executable, str(file), "install"], check=True)`

function TaskCommand({
  device,
  appId,
  task,
  notify,
}: {
  device: Device
  appId: string
  task: DeviceTask
  notify: Notice
}) {
  const helper = deviceHelperCommand(device.platform)
  const runCommand = helper + ' run ' + appId + ' ' + task.key + ' -- '
  const reportCommand = helper + ' report ' + appId + ' ' + task.key + ' --status success'
  return (
    <details className="device-task-command">
      <summary>
        <span>{task.title}</span>
        <time>{task.dueTime || '未设置时间'}</time>
        <ChevronDown size={14} />
      </summary>
      <div className="device-task-code">
        <p>把此命令前缀加到原有定时任务的启动命令前。程序退出时，助手会根据退出码上报结果。</p>
        <div>
          <code>{runCommand}<em>原启动命令</em></code>
          <button type="button" className="cd-btn" onClick={() => void copy(runCommand, notify)} aria-label={'复制' + task.title + '的启动命令前缀'}>
            <Copy size={14} /> 复制前缀
          </button>
        </div>
        <p>常驻程序可在每项任务结束时调用下方命令。成功用 <code>success</code>，失败用 <code>failed</code>。</p>
        <div>
          <code>{reportCommand}</code>
          <button type="button" className="cd-btn" onClick={() => void copy(reportCommand, notify)} aria-label={'复制' + task.title + '的主动上报命令'}>
            <Copy size={14} /> 复制命令
          </button>
        </div>
        <p>如果助手未安装到默认位置，使用下载文件的实际路径。</p>
      </div>
    </details>
  )
}

function LogSetup({
  device,
  app,
  notify,
}: {
  device: Device
  app: App
  notify: Notice
}) {
  const [projectFolder, setProjectFolder] = useState('')
  const [helperPath, setHelperPath] = useState('')
  const platform = device.platform.toLowerCase()
  const mac = /macos|darwin/.test(platform)
  const windows = platform.includes('windows')
  const linux = platform === 'linux'
  const quote = (value: string) => "'" + value.replaceAll("'", windows ? "''" : "'\"'\"'") + "'"
  const downloadedHelper = (windows ? 'py -3 ' : 'python3 ') +
    quote(helperPath.trim() || '助手文件完整路径')
  const install = mac
    ? `stackpilot_helper=$(osascript -e 'POSIX path of (choose file with prompt "请选择新版 StackPilot-Device.py")') && python3 "$stackpilot_helper" install`
    : downloadedHelper + ' install'
  const helper = linux ? downloadedHelper : deviceHelperCommand(platform)
  const update = /^1\.[012]\./.test(device.version)
    ? deviceHelperCommand(platform, '-c ' + quote(legacyHelperUpdate) + ' ')
    : helper + ' update'
  const command = `${helper} logs ${app.id} --auto` +
    (mac ? '' : ' ' + quote(projectFolder.trim() || '目标电脑上的项目目录'))
  const commandRow = (value: string, label: string, disabled = false) => (
    <div className="device-log-command">
      <code>{value}</code>
      <button type="button" className="cd-btn" disabled={disabled} onClick={() => void copy(value, notify)}>
        <Copy size={13} /> {label}
      </button>
    </div>
  )
  return (
    <div className="device-log-setup">
      {(mac || windows) && (
        <>
          <p>在「{device.name}」电脑运行在线更新命令。助手会从已配对的工作台下载并安装新版。</p>
          <button type="button" className="cd-btn device-download" onClick={() => void copy(update, notify)}>
            <Copy size={15} /> 复制在线更新命令
          </button>
        </>
      )}
      <details className="device-log-details">
        <summary>手动安装助手</summary>
        <p>把下载的文件传到目标电脑，再在终端执行安装命令。</p>
        <a className="cd-btn device-download" href="/api/devices/helper.py" download="StackPilot-Device.py">
          <Download size={16} /> 下载助手
        </a>
        {mac && commandRow(install, '复制安装命令')}
      </details>
      {!mac && (
        <label className="device-log-folder">
          <span>目标电脑上的助手文件完整路径</span>
          <input
            type="text"
            value={helperPath}
            placeholder={windows ? '例如 D:\\工具\\StackPilot-Device.py' : '例如 /home/user/tools/StackPilot-Device.py'}
            onChange={(event) => setHelperPath(event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </label>
      )}
      {linux ? (
        <p>配置日志来源后，用新版助手的 <code>daemon</code> 命令保持后台同步。</p>
      ) : windows && (
        <>
          <p>手动安装时，在目标电脑的 PowerShell 运行安装命令。</p>
          {commandRow(install, '复制安装命令', !helperPath.trim())}
        </>
      )}
      {mac ? (
        <p>在目标电脑运行配置命令，再选择「{app.name}」的项目文件夹。</p>
      ) : (
        <label className="device-log-folder">
          <span>目标电脑上的项目目录</span>
          <input
            type="text"
            value={projectFolder}
            placeholder="项目文件夹的完整路径"
            onChange={(event) => setProjectFolder(event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </label>
      )}
      {commandRow(command, '复制配置命令', (!mac && !projectFolder.trim()) || (linux && !helperPath.trim()))}
      <p>助手会在该项目内自动发现日志，并同步最近更新的日志末尾。</p>
    </div>
  )
}

export function RemoteLogDialog({
  device,
  app,
  online,
  close,
  notify,
}: {
  device: Device
  app: App
  online: boolean
  close: () => void
  notify: Notice
}) {
  const [snapshot, setSnapshot] = useState<LogSnapshot | null>()
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [now, setNow] = useState(Date.now())
  const [view, setView] = useState<'text' | 'history'>('text')
  useEffect(() => {
    let disposed = false
    let loading = false
    async function poll() {
      if (loading) return
      loading = true
      try {
        const data = await api<{ snapshot: LogSnapshot | null }>(
          `devices/${encodeURIComponent(device.id)}/logs?app=${encodeURIComponent(app.id)}`,
        )
        if (!disposed) {
          setSnapshot(data.snapshot)
          setError('')
        }
      } catch (reason) {
        if (!disposed) setError((reason as Error).message)
      } finally {
        loading = false
        if (!disposed) setNow(Date.now())
      }
    }
    void poll()
    const timer = window.setInterval(() => {
      if (!document.hidden) void poll()
    }, 5000)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [app.id, device.id, refresh])
  const stale = snapshot && (!online || now - snapshot.receivedAt >= 180_000)
  const hasText = Boolean(snapshot?.lines.length)
  const history = snapshot?.history ?? []
  const hasHistory = history.length > 0
  const showText = hasText && (view === 'text' || !hasHistory)
  return (
    <Modal title="远程项目日志" close={close} wide>
      <div className="cd-body device-dialog-body">
        <div className="device-log-meta">
          <strong>{app.name} · {device.name}</strong>
          <span className={'op-chip ' + (online ? 'op-success' : 'op-neutral')}>
            {online ? '设备在线' : '设备离线'}
          </span>
        </div>
        <p className="device-log-meta">助手约每 30 秒检查一次，窗口每 5 秒刷新。</p>
        <Problem message={error} />
        {!error && snapshot === undefined && <p role="status">正在读取日志…</p>}
        {!error && snapshot === null && <p role="status">尚未收到该项目的日志。请在目标电脑设置日志来源。</p>}
        {!error && snapshot && (
          <>
            <div className="device-log-meta">
              {snapshot.source && <code>{snapshot.source}</code>}
              {snapshot.modifiedAt != null && <span>文件更新 {stamp(snapshot.modifiedAt)}</span>}
              <span>接收于 {stamp(snapshot.receivedAt)}</span>
              {snapshot.lines.length > 0 && <span>最近 {snapshot.lines.length} 行</span>}
              {stale && <strong>仅显示上次收到的日志</strong>}
            </div>
            <Problem message={
              snapshot.error === '日志目录文件过多，请设置更具体的日志目录。'
                ? '旧版助手扫描历史日志时达到了文件数量上限。安装新版助手即可继续使用已选目录。'
                : snapshot.error
            } />
            {hasText && hasHistory && (
              <div className="op-tabs device-log-views" role="group" aria-label="日志内容">
                <button type="button" aria-pressed={showText} onClick={() => setView('text')}>日志正文</button>
                <button type="button" aria-pressed={!showText} onClick={() => setView('history')}>设备运行记录（{history.length}）</button>
              </div>
            )}
            {showText && (
              <pre className="device-log-output" tabIndex={0} aria-label="最近日志行">{snapshot.lines.join('\n')}</pre>
            )}
            {hasHistory && (
              <div hidden={showText}><DeviceRunHistory history={history} /></div>
            )}
            {!hasText && !hasHistory && !snapshot.error && <p>目前没有可预览的日志。</p>}
          </>
        )}
        <details className="device-log-details" open={snapshot === null || Boolean(snapshot?.error) || undefined}>
          <summary>设置日志来源</summary>
          <LogSetup device={device} app={app} notify={notify} />
        </details>
      </div>
      <footer className="cd-footer">
        <button type="button" className="cd-btn" onClick={() => setRefresh((value) => value + 1)}>
          <RefreshCw size={15} /> 刷新日志
        </button>
        <button type="button" className="cd-btn" onClick={close}>关闭</button>
      </footer>
    </Modal>
  )
}

export function deviceOnline(device: Device, receiverRunning: boolean, now: number) {
  return !device.revoked && receiverRunning && device.lastSeen != null && now - device.lastSeen < 180_000
}

function DeviceCard({
  device,
  apps,
  now,
  receiverRunning,
  select,
  notify,
}: {
  device: Device
  apps: App[]
  now: number
  receiverRunning: boolean
  select: (selection: Selection) => void
  notify: Notice
}) {
  const online = deviceOnline(device, receiverRunning, now)
  return (
    <article className="panel device-card">
      <header>
        <div className="device-icon"><Monitor size={22} /></div>
        <div className="device-card-heading">
          <h3>{device.name} <span className={'op-chip ' + (online ? 'op-success' : 'op-neutral')}>
            {device.revoked ? '已撤销' : online ? '在线' : '离线'}
          </span></h3>
          <p>{[device.platform, device.version && '助手 ' + device.version, device.lastSeen && '最近连接 ' + relative(device.lastSeen, now)].filter(Boolean).join(' · ')}</p>
        </div>
        {!device.revoked && <button
          type="button"
          className="cd-btn"
          onClick={() => select({ type: 'link', deviceId: device.id })}
        >
          <Link2 size={16} /> 关联项目
        </button>}
      </header>
      {device.links.map((link) => {
        const app = apps.find(({ id }) => id === link.appId)
        const name = app?.name || link.appId
        const remoteUrl = app?.project.remoteUrl
        return (
          <section className="device-link" key={link.appId}>
            <div className="device-link-head">
              <div>
                <h4>{name}</h4>
                <small>{app?.project.machine && app.project.machine + ' · '}{link.tasks.length} 个上报任务</small>
              </div>
              {!device.revoked && <div className="device-project-actions">
                {app?.lifecycle === 'active' && (
                  <button
                    type="button"
                    className="cd-btn device-link-action"
                    onClick={() => select({ type: 'logs', deviceId: device.id, appId: app.id })}
                  >
                    <FileText size={14} /> 查看日志
                  </button>
                )}
                {remoteUrl && (
                  <a
                    href={remoteUrl}
                    target={/^https?:/i.test(remoteUrl) ? '_blank' : undefined}
                    rel="noopener noreferrer"
                    className="cd-btn device-link-action"
                  >
                    <Monitor size={14} /> 打开远程连接
                  </a>
                )}
                <button
                  type="button"
                  className="cd-btn device-link-action"
                  onClick={() => select({ type: 'link', deviceId: device.id, appId: link.appId })}
                >
                  设置任务
                </button>
                <button
                  type="button"
                  className="cd-icon"
                  aria-label={'解绑项目 ' + name}
                  onClick={() => select({ type: 'unlink', deviceId: device.id, appId: link.appId })}
                >
                  <Unlink2 size={15} />
                </button>
              </div>}
            </div>
            {!device.revoked && link.tasks.map((task) => <TaskCommand key={task.key} device={device} appId={link.appId} task={task} notify={notify} />)}
          </section>
        )
      })}
      {!device.revoked && <footer>
        {!device.links.length && <span>暂无关联项目</span>}
        <button type="button" className="cd-btn device-link-action" onClick={() => select({ type: 'revoke', deviceId: device.id })}>
          撤销设备
        </button>
      </footer>}
    </article>
  )
}

export function DeviceAccess({
  apps,
  pairing,
  openPairing,
  closePairing,
  notify,
  onChange,
}: {
  apps: App[]
  pairing: boolean
  openPairing: () => void
  closePairing: () => void
  notify: Notice
  onChange: () => Promise<void>
}) {
  const [snapshot, setSnapshot] = useState<Devices | null>(null)
  const [selection, setSelection] = useState<Selection | null>(null)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now())
  const requestSeq = useRef(0)
  const refresh = useCallback(async () => {
    const seq = ++requestSeq.current
    try {
      const data = await api<Devices>('devices')
      if (seq === requestSeq.current) {
        setSnapshot(data)
        setNow(Date.now())
        setError('')
      }
      return data
    } catch (reason) {
      if (seq === requestSeq.current) setError((reason as Error).message)
      return null
    }
  }, [])
  useEffect(() => {
    void refresh()
    const timer = setInterval(() => {
      if (!document.hidden) void refresh()
    }, 5000)
    return () => clearInterval(timer)
  }, [refresh])

  async function apply(path: string, data: object, message: string) {
    await api(path, data)
    await Promise.all([refresh(), onChange()])
    notify(message)
  }

  const close = () => setSelection(null)
  const receiver = snapshot?.receiver
  const device = selection && 'deviceId' in selection
    ? snapshot?.devices.find(({ id }) => id === selection.deviceId)
    : undefined
  const logApp = selection?.type === 'logs' ? apps.find(({ id }) => id === selection.appId) : undefined
  const devices = snapshot?.devices ?? []

  return (
    <div className="device-access">
      <Problem message={error && '无法读取设备状态：' + error} />
      {receiver ? (
        <section className="panel device-receiver">
          <div className="device-icon"><Cable size={20} /></div>
          <div>
            <h2>局域网上报</h2>
            <p>{receiver.running
              ? '接收地址 ' + receiver.host + ':' + receiver.port
              : receiver.error || '尚未启用。添加首台设备时可启用。'}</p>
          </div>
          <div className="device-receiver-actions">
            <button type="button" className="cd-btn" onClick={() => { closePairing(); setSelection({ type: 'receiver' }) }}>
              <Settings2 size={15} /> 上报设置
            </button>
            <button type="button" className="cd-icon" aria-label="刷新设备状态" onClick={() => void refresh()}>
              <RefreshCw size={16} />
            </button>
          </div>
        </section>
      ) : error ? (
        <button type="button" className="cd-btn" onClick={() => void refresh()}>重试</button>
      ) : <p role="status">正在读取设备状态…</p>}
      {snapshot && (devices.length ? (
        <section className="device-grid" aria-label="已登记设备">
          {devices.map((device) => <DeviceCard
            key={device.id}
            device={device}
            apps={apps}
            now={now}
            receiverRunning={snapshot.receiver.running}
            select={setSelection}
            notify={notify}
          />)}
        </section>
      ) : (
        <section className="panel device-empty">
          <Monitor size={30} />
          <h2>暂无设备</h2>
          <p>配对另一台电脑后，就可以关联它运行的项目。</p>
          <button type="button" className="cd-btn" onClick={openPairing}>添加首台设备</button>
        </section>
      ))}
      {pairing && (
        snapshot ? <PairDialog
          snapshot={snapshot}
          close={closePairing}
          refresh={refresh}
          notify={notify}
          linkDevice={(deviceId) => {
            closePairing()
            setSelection({ type: 'link', deviceId })
          }}
        /> : <Modal title="添加设备" close={closePairing}>
          <div className="cd-body">
            {error ? <Problem message={error} /> : <p role="status">正在读取设备状态…</p>}
          </div>
        </Modal>
      )}
      {!pairing && receiver && selection?.type === 'receiver' && <ReceiverDialog {...{ receiver, close, refresh, notify }} />}
      {!pairing && device && selection?.type === 'link' && <LinkDialog {...{ device, apps, close, apply }} selected={selection.appId} />}
      {!pairing && receiver && device && logApp && (
        <RemoteLogDialog
          key={`${device.id}/${logApp.id}`}
          device={device}
          app={logApp}
          online={deviceOnline(device, receiver.running, now)}
          close={close}
          notify={notify}
        />
      )}
      {!pairing && device && (selection?.type === 'revoke' || selection?.type === 'unlink') && (
        <ConfirmDialog
          selection={selection}
          device={device}
          app={apps.find((app) => app.id === selection.appId)}
          close={close}
          apply={apply}
        />
      )}
    </div>
  )
}
