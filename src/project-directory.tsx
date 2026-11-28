import { ChevronRight, MessageSquare, Tag } from 'lucide-react'
import type { App, ChatLink, Release, View } from './model'
import { modeName } from './model'
import type { CatalogDialog } from './catalog-dialogs'
import { ProgramIcon } from './visuals'
import { OwnerCards } from './owner-cards'
import './project-directory.css'

type ProjectGroup = { root: App; members: App[] }

const sourceRank = { manual: 0, reference: 1, demo: 2 }

export function groupProjects(matches: App[], apps: Map<string, App>) {
  const groups = new Map<string, ProjectGroup>()
  for (const app of matches) {
    const root = apps.get(app.project.parentId) || app
    let group = groups.get(root.id)
    if (!group) {
      group = { root, members: [] }
      groups.set(root.id, group)
    }
    if (app.id !== root.id) group.members.push(app)
  }
  return [...groups.values()].sort(
    (a, b) =>
      Number(b.root.project.form === 'toolbox') -
        Number(a.root.project.form === 'toolbox') ||
      sourceRank[a.root.project.source] - sourceRank[b.root.project.source] ||
      a.root.created - b.root.created ||
      a.root.id.localeCompare(b.root.id),
  )
}

type DirectoryProps = {
  groups: ProjectGroup[]
  apps: App[]
  latest: Map<string, Release>
  links: Map<string, ChatLink[]>
  open: (dialog: CatalogDialog) => void
  go: (view: View, id?: string) => void
}

export function ProjectDirectory({
  groups,
  apps,
  latest,
  links,
  open,
  go,
}: DirectoryProps) {
  const standalones = groups.filter(
    ({ root }) => root.project.form !== 'toolbox',
  )

  function actions(app: App, showVersion: boolean) {
    const release = showVersion && latest.get(app.id)
    const chats = links.get(app.id) || []
    return (
      <div className="directory-actions">
        {app.lifecycle === 'archived' && (
          <span className="cat-pill cat-archived">已归档</span>
        )}
        {showVersion && app.installedVersion ? (
          <button className="cat-version" onClick={() => open({ type: 'asset', id: app.id })}>
            <Tag size={12} /> 本机已安装 {app.installedVersion}
          </button>
        ) : release && (
          <button
            className="cat-version"
            onClick={() => open({ type: 'release-detail', id: release.id })}
          >
            <Tag size={12} /> {release.version}
          </button>
        )}
        <button
          className="cat-chat-target"
          aria-label={'管理 ' + app.name + ' 的开发会话'}
          title={chats.length ? chats.length + ' 个开发会话' : '关联开发会话'}
          onClick={() => go('chats', app.id)}
        >
          <MessageSquare size={14} />
          {chats.length
            ? chats.length + ' 个会话'
            : showVersion
              ? '关联会话'
              : null}
        </button>
      </div>
    )
  }
  function standaloneRow(app: App) {
    return (
      <li key={app.id} className="directory-row">
        <button
          className="directory-tool"
          onClick={() => open({ type: 'asset', id: app.id })}
        >
          <ProgramIcon app={app} />
          <span>
            <strong>{app.name}</strong>
            <small>
              {[app.owner, app.project.machine || modeName[app.mode]]
                .filter(Boolean)
                .join(' · ')}
            </small>
          </span>
        </button>
        <p>{app.description || app.usage || '尚未填写用途'}</p>
        {actions(app, true)}
      </li>
    )
  }

  return (
    <div className="project-directory">
      {groups
        .filter(({ root }) => root.project.form === 'toolbox')
        .map(({ root, members }) => {
          const total = apps.filter(
            (app) => app.project.parentId === root.id,
          ).length
          return (
            <section
              key={root.id}
              className="directory-box"
              aria-label={root.name}
            >
              <header className="directory-box-head">
                <ProgramIcon app={root} />
                <div className="directory-intro">
                  <h2>{root.name}</h2>
                  {root.description && <p>{root.description}</p>}
                </div>
                <button
                  className="directory-profile"
                  onClick={() => open({ type: 'asset', id: root.id })}
                >
                  工具箱档案 <ChevronRight size={14} />
                </button>
              </header>
              <div className="directory-meta">
                <strong>
                  {members.length === total
                    ? total + ' 个子工具'
                    : '显示 ' + members.length + ' / ' + total + ' 个子工具'}
                </strong>
                {actions(root, true)}
              </div>
              <OwnerCards
                members={members}
                openTool={(id) => open({ type: 'asset', id })}
                actions={(app) => actions(app, false)}
              />
            </section>
          )
        })}
      {standalones.length > 0 && (
        <section className="directory-box" aria-label="独立项目">
          <h2 className="directory-standalone">独立项目</h2>
          <ul>{standalones.map(({ root }) => standaloneRow(root))}</ul>
        </section>
      )}
    </div>
  )
}
