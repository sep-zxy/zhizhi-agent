import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import type { WikiTopicDecision, WikiTopicRun, WikiTopicSuggestion } from '@zhizhi/contracts'
import { errorMessage } from '../format.ts'
import { cardUrl, ReadingStatus, useAction, WikiConfirm, type LibraryAccess } from './WikiShared.tsx'

const actions = {
  rename: '重命名主题', merge: '合并主题', move: '移动主题', delete: '删除主题', guide: '替换导读', detach: '移除归属',
} satisfies Record<WikiTopicSuggestion['kind'], string>

const statuses = {
  idle: '主题管理', running: '正在整理主题', completed: '整理完成', partial: '部分完成', failed: '整理中断',
} satisfies Record<WikiTopicRun['status'], string>

function Suggestion({ item, disabled, decide }: {
  item: WikiTopicSuggestion
  disabled: boolean
  decide: (action: WikiTopicDecision['action']) => void
}) {
  const label = actions[item.kind]
  const heading = label + ' · ' + item.title + (item.targetTitle ? ' → ' + item.targetTitle : '')
  return <details className="wiki-findings">
    <summary>{heading}</summary>
    <p>{item.reason}</p>
    <p>{item.impact}</p>
    {item.cardId && <Link to={cardUrl(item.cardId)} state={{ shelf: true }}>查看知识卡 ↗</Link>}
    {item.currentGuide !== item.proposedGuide && <div className="wiki-guide-changes">
      <section><h4>当前导读</h4><p>{item.currentGuide || '暂无导读'}</p></section>
      <section><h4>调整后</h4><p>{item.proposedGuide || '无导读'}</p></section>
    </div>}
    <div className="wrap">
      <WikiConfirm label={label} busy={disabled} danger={item.kind === 'delete'}
        message={heading + '。' + item.impact} confirm={() => decide('accept')}/>
      <button className="btn compact" disabled={disabled} onClick={() => decide('ignore')}>忽略</button>
    </div>
  </details>
}

function Progress({ report }: { report: WikiTopicRun }) {
  return <div role="status" aria-live="polite">
    {report.message && <p>{report.message}</p>}
    {report.status !== 'idle' && <p className="small muted">
      已检查 {report.processed} 项 · 待处理 {report.remaining} 项 · 新增归属 {report.assigned} 条 · 新建主题 {report.created} 个
      {' · '}更新导读 {report.guides} 篇 · 约 {report.tokens.toLocaleString()} Token
    </p>}
  </div>
}

export function WikiTopicReport({ api, token }: LibraryAccess) {
  const [report, setReport] = useState<WikiTopicRun>()
  const [error, setError] = useState<string>()
  const { run, failure, busy } = useAction()
  const running = report?.status === 'running'

  // Opening the page and following a running batch are read-only. Only a click starts work.
  useEffect(() => {
    if (error || busy || (report && !running)) return
    let current = true
    const timer = window.setTimeout(() => {
      void api.getWikiTopicRun(token, report?.id ?? undefined).then((next) => {
        if (current) setReport(next)
      }).catch((reason: unknown) => {
        if (current) setError(errorMessage(reason))
      })
    }, report ? 2000 : 0)
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [api, token, report, running, error, busy])

  function submit(request: () => Promise<WikiTopicRun>) {
    void run(async () => {
      try {
        setReport(await request())
      } catch (reason) {
        // Reload the latest state on an expired preview or a lost response.
        setReport(undefined)
        throw reason
      }
    })
  }

  return <section className="wiki-report wiki-topic-report" aria-label="主题管理">
    <header className="row-between">
      <h2>{report ? statuses[report.status] : '主题管理'}</h2>
      <button className="btn dark" disabled={!report || running || busy}
        onClick={() => submit(() => api.startWikiTopicRun(token))}>
        {running ? '整理中…' : report?.status === 'partial' ? '继续 AI 整理主题' : 'AI 整理主题'}
      </button>
    </header>
    <p className="small muted">使用<Link to="/settings?scene=sub_loop">资料整理模型</Link>匹配新旧知识卡，细分主题并更新导读。已有主题的结构调整需要你确认。</p>
    {failure}
    {error || !report ? <ReadingStatus state={{ error, refresh: () => setError(undefined) }}/> : <>
      <Progress report={report}/>
      {report.assignments && report.assignments.length > 0 && <details className="wiki-findings">
        <summary>本轮新增归属 <small>{report.assignments.length} 条</small></summary>
        {report.assignments.map(item => <div className="wiki-assignment" key={item.cardId + ':' + item.topicId}>
          <Link to={cardUrl(item.cardId)} state={{ shelf: true }}>{item.cardTitle}</Link>
          <span aria-hidden="true">→</span>
          <Link to={'/wiki?topic=' + encodeURIComponent(item.topicId)}>{item.topicTitle}</Link>
        </div>)}
      </details>}
      {report.suggestions.length > 0 && <>
        <h3>待确认的建议 · {report.suggestions.length}</h3>
        {report.suggestions.map(item => <Suggestion key={item.id + item.revision} item={item} disabled={busy || running}
          decide={action => submit(() => api.decideWikiTopicSuggestion(token, item.id, { action, revision: item.revision }))}/>)}
      </>}
    </>}
  </section>
}
