import { ChevronRight, UsersRound } from 'lucide-react'
import type { CSSProperties, ReactNode } from 'react'
import { groupByOwner, type App } from './model'
import './owner-cards.css'

type Props = {
  members: App[]
  openTool: (id: string) => void
  compact?: boolean
  actions?: (app: App) => ReactNode
}

export function OwnerCards({ members, openTool, compact, actions }: Props) {
  const groups = groupByOwner(members)
  if (!groups.length) return null

  return (
    <div className={'owner-board' + (compact ? ' owner-board-compact' : '')}>
      <div className="owner-grid">
        {groups.map(([owner, tools]) => {
          const initial = Array.from(owner)[0]
          const hue = Math.round(initial.codePointAt(0)! * 137.5) % 360
          return (
            <section
              key={owner}
              className="owner-card"
              aria-label={owner}
              style={{ '--owner-hue': hue } as CSSProperties}
            >
              <header className="owner-card-head">
                <span className="owner-avatar" aria-hidden="true">
                  {owner === '未指定使用人' ? (
                    <UsersRound size={18} />
                  ) : (
                    initial
                  )}
                </span>
                <h3>{owner}</h3>
                <small>{tools.length} 个工具</small>
              </header>
              <ul className="owner-tools">
                {tools.map((app) => (
                  <li key={app.id}>
                    <button
                      className="owner-tool-link"
                      onClick={() => openTool(app.id)}
                    >
                      <strong>{app.name}</strong>
                      <ChevronRight size={14} aria-hidden="true" />
                    </button>
                    {actions?.(app)}
                    {!compact && (
                      <p>{app.description || app.usage || '尚未填写用途'}</p>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )
        })}
      </div>
    </div>
  )
}
