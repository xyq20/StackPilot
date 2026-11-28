import { useState } from 'react'
import {
  ArrowRight,
  Armchair,
  ChevronRight,
  FolderSearch,
  ListTodo,
  Monitor,
  Search,
  TerminalSquare,
  X,
} from 'lucide-react'
import { type ProjectForm, type View, type Workspace } from './model'
import { Empty, ProgramIcon } from './visuals'
import { formNames, isExampleProject } from './project-info'
import type { CatalogDialog } from './catalog-dialogs'
import type { Dialog } from './dialogs'
import { HomeResume } from './home-resume'
import { HomeFollowup } from './home-followup'
import { OperationsBoard } from './operations-board'

type HomeProps = {
  w: Workspace
  open: (dialog: CatalogDialog) => void
  go: (view: View, id?: string) => void
}

function ToolFinder({ w, go, open }: HomeProps) {
  const [query, setQuery] = useState('')
  const [form, setForm] = useState<ProjectForm | ''>('')
  const [showExamples, setShowExamples] = useState(false)
  const [limit, setLimit] = useState(5)
  const term = query.trim().toLocaleLowerCase()
  const byId = new Map(w.apps.map((app) => [app.id, app]))
  const active = w.apps.filter((app) => app.lifecycle === 'active')
  const examples = active.filter((app) => isExampleProject(app, byId)).length
  const visible = active.filter(
    (app) => showExamples || !isExampleProject(app, byId),
  )
  const toolboxes = new Set(
    visible
      .filter((app) => app.project.form === 'toolbox')
      .map((app) => app.id),
  )
  const moduleCounts = new Map<string, number>()
  for (const app of visible) {
    if (app.project.form === 'module') {
      const id = app.project.parentId
      moduleCounts.set(id, (moduleCounts.get(id) ?? 0) + 1)
    }
  }
  const rows = visible
    .filter(
      (app) =>
        (!form || app.project.form === form) &&
        (term || form || !toolboxes.has(app.project.parentId)),
    )
    .map((app) => {
      const parent = byId.get(app.project.parentId)
      const people = w.officeSeats
        .filter((s) => s.appIds.includes(app.id))
        .flatMap((s) => (s.name ? [s.name, s.id] : [s.id]))
      const stations = w.chatLinks
        .filter((c) => c.appId === app.id && c.location === 'remote')
        .map((c) => c.machine)
      const searchable = [
        app.name,
        app.id,
        app.description,
        app.usage,
        app.owner,
        parent?.name,
        app.project.machine,
        app.project.repo,
        ...people,
        ...stations,
      ]
      const location =
        app.project.form === 'toolbox'
          ? `${moduleCounts.get(app.id) ?? 0} 个在用子工具`
          : parent?.name || app.project.machine || formNames[app.project.form]
      const matched =
        term &&
        [...people, ...stations].find((s) =>
          s.toLocaleLowerCase().includes(term),
        )
      return {
        app,
        searchable,
        detail: [
          ...new Set([location, app.owner, matched].filter(Boolean)),
        ].join(' · '),
      }
    })
    .filter(
      (row) =>
        !term ||
        row.searchable.some((s) => s?.toLocaleLowerCase().includes(term)),
    )
    .sort(
      (a, b) =>
        Number(b.app.name.toLocaleLowerCase().includes(term)) -
          Number(a.app.name.toLocaleLowerCase().includes(term)) ||
        Number(a.app.project.source === 'demo') -
          Number(b.app.project.source === 'demo') ||
        Number(b.app.project.source === 'manual') -
          Number(a.app.project.source === 'manual'),
    )

  return (
    <section className="finder-panel" aria-labelledby="finder-title">
      <header className="finder-head">
        <h2 id="finder-title">
          <FolderSearch size={20} />
          查找部门工具
        </h2>
        <button className="finder-link" onClick={() => go('apps')}>
          项目台账 <ArrowRight size={14} />
        </button>
      </header>
      <div className="finder-controls">
        <div className="finder-search">
          <Search size={17} />
          <input
            type="text"
            aria-label="搜索部门工具"
            placeholder="搜工具、用途、同事或电脑"
            autoComplete="off"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setLimit(5)
            }}
          />
          {query && (
            <button
              type="button"
              aria-label="清空工具搜索"
              onClick={() => {
                setQuery('')
                setLimit(5)
              }}
            >
              <X size={14} />
            </button>
          )}
        </div>
        <select
          aria-label="工具类型"
          value={form}
          onChange={(e) => {
            setForm(e.target.value as ProjectForm | '')
            setLimit(5)
          }}
        >
          <option value="">全部类型</option>
          {Object.entries(formNames).map(([key, name]) => (
            <option key={key} value={key}>
              {key === 'module' ? '工具箱子工具' : name}
            </option>
          ))}
        </select>
      </div>
      <ul className="finder-list">
        {rows.slice(0, limit).map(({ app, detail }) => (
          <li key={app.id}>
            <button
              className="finder-result"
              onClick={() =>
                app.project.form === 'toolbox'
                  ? go('apps', app.id)
                  : open({ type: 'asset', id: app.id })
              }
            >
              <ProgramIcon app={app} />
              <span>
                <strong>
                  {app.name}
                  {app.project.source === 'demo' && <small>示例</small>}
                </strong>
                {(app.description || app.usage) && (
                  <span className="finder-purpose">
                    {app.description || app.usage}
                  </span>
                )}
                <span>{detail}</span>
              </span>
              <ChevronRight size={15} />
            </button>
            {app.project.form === 'remote' && app.project.remoteUrl && (
              <a
                className="finder-remote"
                href={app.project.remoteUrl}
                target="_blank"
                rel="noreferrer"
                aria-label={'远控 ' + app.name}
              >
                <Monitor size={14} />
                远控
              </a>
            )}
          </li>
        ))}
      </ul>
      {!rows.length && (
        <Empty
          title={term || form ? '没有找到匹配的工具' : '还没有在用的工具'}
          detail={
            term || form
              ? '换个关键词，或选择其他类型。'
              : '点击「登记项目」添加第一个工具。'
          }
        />
      )}
      <footer className="finder-foot">
        <span role="status">
          {term || form ? '找到 ' : '项目入口 '}
          {rows.length} 个
        </span>
        {rows.length > limit && (
          <button onClick={() => setLimit(limit + 5)}>
            显示更多 <ChevronRight size={12} />
          </button>
        )}
        {examples > 0 && (
          <label className="finder-examples">
            <input
              type="checkbox"
              checked={showExamples}
              onChange={(event) => {
                setShowExamples(event.target.checked)
                setLimit(5)
              }}
            />
            包含示例（{examples}）
          </label>
        )}
        <button onClick={() => go('office')}>
          <Armchair size={13} />
          按工位找
        </button>
      </footer>
    </section>
  )
}

const homeTasks = [
  { id: 'resume', label: '继续开发', icon: TerminalSquare },
  { id: 'tools', label: '查找工具', icon: FolderSearch },
  { id: 'issues', label: '跟进问题', icon: ListTodo },
] as const

export function ManagementHome({
  w,
  open,
  go,
  legacy,
  notify,
  live,
}: HomeProps & { legacy: (dialog: NonNullable<Dialog>) => void; notify: (message: string) => void; live: boolean }) {
  const [task, setTask] = useState<(typeof homeTasks)[number]['id'] | null>(
    null,
  )
  return (
    <div className="work-home">
      <OperationsBoard w={w} live={live} go={go} open={open} legacy={legacy} notify={notify} />
      <div className="board-shortcuts" role="group" aria-label="首页快捷入口">
        {homeTasks.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            aria-expanded={id === task}
            aria-controls="home-shortcut-content"
            onClick={() => setTask(id === task ? null : id)}
          >
            <Icon size={16} />
            {label}
            <ChevronRight size={14} />
          </button>
        ))}
      </div>
      <div id="home-shortcut-content" hidden={!task}>
        {task === 'resume' && <HomeResume w={w} go={go} />}
        {task === 'tools' && <ToolFinder w={w} go={go} open={open} />}
        {task === 'issues' && (
          <HomeFollowup w={w} open={open} legacy={legacy} />
        )}
      </div>
    </div>
  )
}

export { OperationsBoard as KeyTasks } from './operations-board'
