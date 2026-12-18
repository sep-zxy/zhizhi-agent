import { useState } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router'
import type { DrawnQuestion, SubmitQuizAttemptResult, WikiCardSummary, WrongBookItem } from '@zhizhi/contracts'
import { CircularPaginator } from '../CircularPaginator.tsx'
import { Icon } from '../components/ui/index.tsx'
import { formatDate } from '../format.ts'
import { cardUrl, ReadingStatus, useAction, useReading, type LibraryAccess } from './WikiShared.tsx'

type OptionKey = DrawnQuestion['options'][number]['key']

export function Exercise({ api, token, question, onAnswered, next }: LibraryAccess & {
  question: DrawnQuestion
  onAnswered: (result: SubmitQuizAttemptResult) => void
  next?: () => void
}) {
  const [picked, setPicked] = useState<OptionKey[]>([])
  const [result, setResult] = useState<SubmitQuizAttemptResult>()
  const { busy, run, failure } = useAction()
  function toggle(key: OptionKey) {
    if (!question.multiple) setPicked([key])
    else setPicked(keys => keys.includes(key) ? keys.filter(item => item !== key) : [...keys, key])
  }
  return <div className="stack wiki-exercise">
    <div className="wrap">
      <span className="tag">{question.dimension === 'understanding' ? '认知理解' : '情境应用'}</span>
      <span className="small muted">{question.multiple ? '多选' : '单选'} · v{question.cardVersionNo}{question.isVariant && ' · 变式题'}</span>
    </div>
    <h3>{question.stem}</h3>
    {question.options.map(({ key, text }) => {
      const chosen = picked.includes(key)
      const correct = result?.correctKeys.includes(key)
      return <button key={key} type="button" aria-pressed={chosen} disabled={busy || !!result}
        className={`list-button quiz-option ${chosen ? 'selected' : ''}`} data-result={result && (correct ? 'correct' : chosen ? 'wrong' : 'other')} onClick={() => toggle(key)}>
        <b>{key}</b><span>{text}</span>
        {result && (correct || chosen) && <strong>{correct ? '✓' : '×'}</strong>}
      </button>
    })}
    {failure}
    {result ? <>
      <section className="notice stack wiki-explanation" role="status">
        <strong>{result.isCorrect ? '回答正确' : '再想一想'} · 正确答案 {result.correctKeys.join('、')}</strong>
        <p className="small">{result.explanation}</p>
        {result.wrongBook && <Link className="text-btn" to={result.wrongBook.status === 'archived'
          ? '/wrong-book?status=archived&id=' + encodeURIComponent(result.wrongBook.id)
          : '/wrong-book?id=' + encodeURIComponent(result.wrongBook.id)}>
          {result.wrongBook.status === 'archived' ? '已归档' : '查看错题本'} ↗</Link>}
      </section>
      <div className="wrap">
        <button className="btn" onClick={() => {
          setPicked([])
          setResult(undefined)
        }}>再答一次</button>
        {next && <button className="btn dark" onClick={next}>下一题 →</button>}
      </div>
    </> : <button className="btn dark self-start wiki-submit" disabled={busy || !picked.length} onClick={() => void run(async () => {
      const feedback = await api.submitQuizAttempt(token, question.id, picked)
      setResult(feedback)
      onAnswered(feedback)
    })}>{busy ? '提交中…' : '提交答案'}</button>}
  </div>
}

export function PracticeHistory({ api, token, cardId, cards, questions }: LibraryAccess & {
  cardId?: WikiCardSummary['id']
  cards?: WikiCardSummary[]
  questions?: DrawnQuestion[]
}) {
  const attempts = useReading(cardId ?? 'all', () => api.listAttempts(token, cardId))
  if (!attempts.data) return <ReadingStatus state={attempts}/>
  return <>
    <div className="row-between"><h2>练习记录</h2><span className="caption muted">最近 {attempts.data.length} 次</span></div>
    {!attempts.data.length && <p className="empty">完成一道题后，作答结果会保存在这里。</p>}
    {attempts.data.map((attempt) => {
      const question = questions?.find(q => q.id === attempt.questionId)
      const title = cards?.find(c => c.id === attempt.cardId)?.title
      return <article key={attempt.id} className="unit wiki-history">
        <div className="wrap"><span className={attempt.isCorrect ? 'tag' : 'error-text'}>{attempt.isCorrect ? '已做对' : '答错'}</span>
          <span className="caption muted">{formatDate(attempt.createdAt)} · v{attempt.cardVersionNo}</span></div>
        {question && <strong>{question.stem}</strong>}
        {title && <Link className="text-btn" to={cardUrl(attempt.cardId) + '?face=practice&question=' + encodeURIComponent(attempt.questionId)}>{title} ↗</Link>}
        <p className="small">我的答案 {attempt.selectedKeys.join('、')}</p>
        {attempt.feedbackText && <p className="small muted">{attempt.feedbackText}</p>}
      </article>
    })}
  </>
}

export function Practice({ api, token, cardId, onChange, back }: LibraryAccess & {
  back: () => void
  cardId: WikiCardSummary['id']
  onChange: () => void
}) {
  const questions = useReading(cardId, () => api.listQuestions(token, cardId))
  const [history, setHistory] = useState(false)
  const [params, setParams] = useSearchParams()
  const state: unknown = useLocation().state
  const selected = params.get('question')
  function select(id: DrawnQuestion['id'] | undefined) {
    if (!id) return
    const next = new URLSearchParams(params)
    next.set('card', cardId)
    next.set('question', id)
    void setParams(next, { replace: true, state })
  }
  const { busy, run, failure } = useAction()
  if (!questions.data) return <>
    <button className="text-btn self-start" onClick={back}><Icon name="wiki"/>回看正文</button>
    <ReadingStatus state={questions}/>
  </>
  const list = questions.data
  const current = list.find(item => item.id === selected) ?? list[0]
  const index = current ? list.indexOf(current) : -1
  return <>
    <div className="wrap wiki-practice-nav">
      <button className="text-btn" onClick={back}><Icon name="wiki"/>回看正文</button>
      <button className="filter" aria-pressed={history} onClick={() => setHistory(!history)}>{history ? '返回题目' : '练习记录'}</button>
      {current && !history && <div className="wiki-question-pager">
        <span>第 {index + 1} 题</span>
        {list.length > 1 && <CircularPaginator pages={list.map((item, i) => ({ id: item.id, label: `第 ${i + 1} 题` }))}
          index={index} onSelect={id => select(list.find(q => q.id === id)?.id)}/>}
      </div>}
    </div>
    {history ? <PracticeHistory api={api} token={token} cardId={cardId} questions={list}/> : <>
      {current ? <Exercise api={api} token={token} key={current.id} question={current} onAnswered={() => {
        if (!params.has('card') && params.get('tab') === 'todos') select(current.id)
        onChange()
      }} {...(list.length > 1 ? { next: () => select(list[(index + 1) % list.length]?.id) } : {})}/> : <div className="wiki-quiz-empty">
        <Icon name="wiki"/><h3>还没有练习</h3>
        <p className="muted small">刚保存的卡片可能还在出题。你可以刷新题目，或让 AI 生成两道练习。</p>
      </div>}
      <hr/>
      <div className="wrap">
        <button className="btn compact" disabled={busy} onClick={questions.refresh}>刷新题目</button>
        <button className="btn compact" disabled={busy} onClick={() => void run(async () => {
          const added = await api.generateQuestions(token, cardId)
          select(added[0]?.id)
          questions.refresh()
          onChange()
        })}>{busy ? '出题中…' : 'AI 生成两道练习'}</button>
      </div>
      {failure}
      {failure && <Link className="text-btn self-start" to="/settings">检查出题模型设置 ↗</Link>}
    </>}
  </>
}

function Review({ api, token, entry, refresh, pin }: LibraryAccess & {
  entry: WrongBookItem
  refresh: () => void
  pin: () => void
}) {
  const { busy, run, failure } = useAction()
  const [variant, setVariant] = useState<DrawnQuestion>()
  const [latest, setLatest] = useState(entry)
  const question = variant ?? entry.question
  return <article className="glass stack reading-face wiki-paper wiki-review">
    <div className="row-between">
      <span className="eyebrow">REVIEW / 错题回顾</span>
      <Link className="text-btn" to={cardUrl(entry.cardId)}>回看知识卡 ↗</Link>
    </div>
    <div className="wrap">
      <span className="tag">错 {latest.wrongCount} 次</span>
      <span className="caption muted">连续答对 {latest.consecutiveCorrectCount} 次 · {formatDate(latest.lastWrongAt)}</span>
    </div>
    <Exercise api={api} token={token} question={question} key={question.id} onAnswered={(result) => {
      if (result.wrongBook?.id === entry.id) setLatest({ ...entry, ...result.wrongBook })
      if (result.wrongBook?.status === entry.status) {
        pin()
        refresh()
      }
    }}/>
    <hr/>
    {latest.status !== entry.status && <button className="text-btn self-start" onClick={refresh}>
      错题状态已更新，刷新列表 ↗</button>}
    <div className="wrap">
      {variant && <button className="btn compact" onClick={() => setVariant(undefined)}>返回原题</button>}
      {latest.status === 'active' && <>
        <button className="btn compact" disabled={busy} onClick={() => void run(async () => {
          setVariant(await api.generateVariant(token, entry.id))
        })}>{busy ? '处理中…' : 'AI 出一道变式题'}</button>
        <button className="btn compact" disabled={busy} onClick={() => void run(async () => {
          await api.archiveWrong(token, entry.id)
          refresh()
        })}>归档</button>
      </>}
      <button className="text-btn error-text" disabled={busy} onClick={() => {
        if (window.confirm('从错题本删除这道题？')) void run(async () => {
          await api.deleteWrong(token, entry.id)
          refresh()
        })
      }}>删除错题</button>
    </div>
    {failure}
  </article>
}

export function WrongBook({ api, token }: LibraryAccess) {
  const [params, setParams] = useSearchParams()
  const status = params.get('status') === 'archived' ? 'archived' : 'active'
  const list = useReading(status, () => api.listWrongBook(token, status))
  const selected = list.data?.find(entry => entry.id === params.get('id')) ?? list.data?.[0]
  const [expanded, setExpanded] = useState(false)
  return <div className="workspace-grid wiki-workspace wiki-wrongs">
    <aside className={`glass stack wiki-sidebar ${expanded ? 'expanded' : ''}`}>
      <div className="wiki-directory-title row-between">
        <h2 className="wiki-review-title"><Icon name="wiki"/>错题本 <span>{list.data?.length ?? 0}</span></h2>
        <button className="wiki-mobile btn compact" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : '错题列表'} · {list.data?.length ?? 0}
        </button>
      </div>
      <div className="wrap">
        <button className="filter" aria-pressed={status === 'active'} onClick={() => void setParams({})}>待复习</button>
        <button className="filter" aria-pressed={status === 'archived'} onClick={() => void setParams({ status: 'archived' })}>已归档</button>
      </div>
      {!list.data ? <ReadingStatus state={list}/> : <div className="stack directory">{list.data.map((entry, index) =>
        <button className={`list-button ${entry.id === selected?.id ? 'selected' : ''}`}
          key={entry.id} aria-pressed={entry.id === selected?.id} onClick={() => {
            setExpanded(false)
            void setParams({ status, id: entry.id })
          }}>
          <span className="wiki-index" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
          <span className="wiki-entry"><strong>{entry.question.stem}</strong>
            <span className="caption muted">错 {entry.wrongCount} 次 · {formatDate(entry.lastWrongAt)}</span>
          </span>
        </button>)}</div>}
    </aside>
    {selected ? <Review api={api} token={token} entry={selected} key={selected.id} refresh={list.refresh}
      pin={() => void setParams({ status, id: selected.id }, { replace: true })}/>
      : list.data && <section className="glass wiki-welcome">
        <img src="/brand/avatar.svg" width="68" height="68" alt="知枝"/>
        <h2>{status === 'active' ? '没有待复习的错题' : '尚未归档错题'}</h2>
        <Link className="text-btn" to="/wiki?tab=todos">去待学清单 →</Link></section>}
  </div>
}
