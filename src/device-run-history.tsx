import { useState } from 'react'
import { stamp } from './model'

type Stage = { platform: string; status: string; error: string }
type Decision = {
  platform_id: string
  field_label: string
  excel_value: string
  selected_labels: string[]
  reason: string
  status: string
  readback_status: string
  readback_values: string[]
  model: string
  treatment_reason: string
}

export type RemoteRun = {
  id: string
  style_code: string
  title: string
  created_at: string
  finished_at: string
  status: string
  mode: string
  stages: Stage[]
  model: {
    api_call_count: number | null
    adopted_count: number | null
    review_count: number | null
    unavailable_count: number | null
    rejected_count: number | null
    decision_count: number | null
    stop_reason: string
    not_called_reason: string
    decisions: Decision[]
  }
  lines: string[]
}

const platformNames: Record<string, string> = {
  base: '基础资料', douyin: '抖音', taobao: '淘宝', tmall: '天猫', wxsph: '微信小店',
  wechat: '微信小店', xhs: '小红书', xiaohongshu: '小红书', pdd: '拼多多', jd: '京东',
  youzan: '有赞', dewu: '得物', bilibili: '哔哩哔哩',
}
const statusNames: Record<string, string> = {
  completed: '已完成', success: '已完成', failed: '失败', running: '运行中', pending: '待运行',
  stopped: '已停止', stopping: '停止中', interrupted: '已中断', skipped: '已跳过',
  waiting_review: '等待审核', review_required: '需人工审核', adopted: '自动采用',
  verified: '回读通过', mismatch: '回读不一致', rejected: '已拒绝', unavailable: '不可用',
  source_validated: '原图校验通过',
}
const platformLabel = (value: string) => platformNames[value] ?? value
const statusLabel = (value: string) => statusNames[value] ?? (value || '无结果')
const isComplete = (status: string) => status === 'completed' || status === 'success'

function DecisionCard({ decision }: { decision: Decision }) {
  return (
    <article className="device-run-decision">
      <strong>{[platformLabel(decision.platform_id), decision.field_label].filter(Boolean).join(' · ')}</strong>
      {decision.status && <span className="op-chip op-neutral">{statusLabel(decision.status)}</span>}
      {decision.selected_labels.length > 0 && (
        <p>{decision.excel_value || '无原值'} → {decision.selected_labels.join('、')}</p>
      )}
      {decision.reason && <p>{decision.reason}</p>}
      {decision.readback_status && (
        <p>
          {decision.readback_status === 'pending' ? '暂无保存回读' : statusLabel(decision.readback_status)}
          {decision.readback_values.length ? ' · 实际值 ' + decision.readback_values.join('、') : ''}
        </p>
      )}
      {(decision.model || decision.treatment_reason) && (
        <details>
          <summary>判断依据</summary>
          <p>{[decision.model, decision.treatment_reason].filter(Boolean).join(' · ')}</p>
        </details>
      )}
    </article>
  )
}

function RunDetail({ run }: { run: RemoteRun }) {
  const { model } = run
  const metrics = [
    ['接口调用', model.api_call_count],
    ['自动采用', model.adopted_count],
    ['曾进入审核', model.review_count],
    ['异常', model.unavailable_count == null && model.rejected_count == null
      ? null : (model.unavailable_count ?? 0) + (model.rejected_count ?? 0)],
  ] as const
  return (
    <div className="device-run-detail">
      <p><code>{run.id.slice(0, 8)}</code>{run.finished_at && ' · 完成于 ' + stamp(Date.parse(run.finished_at))}</p>
      <div className="device-run-stages" aria-label="平台执行结果">
        {run.stages.map((stage, index) => (
          <div key={stage.platform + index}>
            <div className="device-run-stage-heading">
              <strong>{platformLabel(stage.platform)}</strong>
              <span className={'op-chip ' + (isComplete(stage.status) ? 'op-success' : 'op-neutral')}>
                {statusLabel(stage.status)}
              </span>
            </div>
            {stage.error && <p>{stage.error}</p>}
          </div>
        ))}
      </div>
      <details open={model.decisions.length > 0 || Boolean(model.stop_reason)}>
        <summary>模型判断{model.decision_count != null && ' · ' + model.decision_count + ' 项'}</summary>
        <div className="device-run-metrics">
          {metrics.map(([label, value]) => (
            <div key={label}><span>{label}</span><strong>{value ?? '—'}</strong></div>
          ))}
        </div>
        {model.stop_reason && <p>{model.stop_reason}</p>}
        {model.not_called_reason && <p>{model.not_called_reason}</p>}
        {model.decisions.map((decision, index) => <DecisionCard key={index} decision={decision} />)}
        {(model.decision_count ?? 0) > model.decisions.length && <p>本次同步了 {model.decisions.length} 项判断明细。</p>}
      </details>
      {run.lines.length > 0 && (
        <details>
          <summary>本次运行日志 · {run.lines.length} 行</summary>
          <pre className="device-log-output" tabIndex={0}>{run.lines.join('\n')}</pre>
        </details>
      )}
    </div>
  )
}

export function DeviceRunHistory({ history }: { history: RemoteRun[] }) {
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState('')
  const term = query.trim().toLowerCase()
  const rows = history.filter((run) => [
    run.style_code, run.title, run.id, statusLabel(run.status),
    ...run.stages.map((stage) => platformLabel(stage.platform)),
  ].join(' ').toLowerCase().includes(term))
  return (
    <section className="device-run-history" aria-label="项目运行记录">
      <header><h3>运行记录</h3><span>最近 {history.length} 条</span></header>
      <input
        type="search" aria-label="搜索运行记录" placeholder="搜索商品、货号、平台或状态"
        value={query} onChange={(event) => setQuery(event.target.value)}
      />
      {!rows.length && <p>没有匹配的运行记录。</p>}
      {rows.map((run) => {
        const expanded = selected === run.id
        return (
          <div className="device-run-row" key={run.id}>
            <button type="button" aria-expanded={expanded} onClick={() => setSelected(expanded ? '' : run.id)}>
              <span>
                <strong>{[run.style_code, run.title].filter(Boolean).join(' · ') || run.id.slice(0, 8)}</strong>
                <small>
                  {run.stages.map((stage) => platformLabel(stage.platform)).join(' → ')}
                  {run.mode === 'save' && ' · 只保存'}
                  {run.mode === 'publish' && ' · 发布'}
                </small>
                <small>{stamp(Date.parse(run.created_at))}</small>
              </span>
              <span className={'op-chip ' + (isComplete(run.status) ? 'op-success' : 'op-neutral')}>
                {statusLabel(run.status)}
              </span>
              <span aria-hidden="true">{expanded ? '▾' : '›'}</span>
            </button>
            {expanded && <RunDetail run={run} />}
          </div>
        )
      })}
    </section>
  )
}
