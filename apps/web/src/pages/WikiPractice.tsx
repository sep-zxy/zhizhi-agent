import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router'
import type { DrawnQuestion, SubmitQuizAttemptResult, WikiCardSummary, WrongBookItem } from '@zhizhi/contracts'
import { CircularPaginator } from '../CircularPaginator.tsx'
import { Icon } from '../components/ui/index.tsx'
import { formatDate } from '../format.ts'
import { WikiConfirm, cardUrl, ReadingStatus, useAction, useReading, type LibraryAccess } from './WikiShared.tsx'

type OptionKey = DrawnQuestion['options'][number]['key']

export function Exercise({ api, token, question, onAnswered, next, review }: LibraryAccess & {
  question: DrawnQuestion
  onAnswered: (result: SubmitQuizAttemptResult) => void
  next?: () => void
  review?: { tools: ReactNode, busy: boolean }
}) {
  const [picked, setPicked] = useState<OptionKey[]>([])
  const [result, setResult] = useState<SubmitQuizAttemptResult>()
  const { busy, run, failure } = useAction()
  function toggle(key: OptionKey) {
    if (!question.multiple) setPicked([key])
    else setPicked(keys => keys.includes(key) ? keys.filter(item => item !== key) : [...keys, key])
  }
  return <div className="stack wiki-exercise">
    <h3>{question.stem}</h3>
    {question.options.map(({ key, text }) => {
      const chosen = picked.includes(key)
      const correct = result?.correctKeys.includes(key)
      return <button key={key} type="button" aria-pressed={chosen} disabled={busy || review?.busy || !!result}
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
        {!review && result.wrongBook && <Link className="text-btn" to={result.wrongBook.status === 'archived'
          ? '/wrong-book?status=archived&id=' + encodeURIComponent(result.wrongBook.id)
          : '/wrong-book?id=' + encodeURIComponent(result.wrongBook.id)}>
          {result.wrongBook.status === 'archived' ? '已归档' : '查看错题本'} ↗</Link>}
      </section>
      <div className="wrap">
        <button className="btn" disabled={review?.busy} onClick={() => {
          setPicked([])
          setResult(undefined)
        }}>再答一次</button>
        {review?.tools}
        {next && <button className="btn dark" disabled={review?.busy} onClick={next}>下一题 →</button>}
      </div>
    </> : <>
      <button className="btn dark self-start wiki-submit" disabled={busy || review?.busy || !picked.length} onClick={() => void run(async () => {
        const feedback = await api.submitQuizAttempt(token, question.id, picked)
        setResult(feedback)
        onAnswered(feedback)
      })}>{busy ? '提交中…' : '提交答案'}</button>
      {review && <fieldset className="review-controls" disabled={busy || review.busy}>
        {review.tools}
        {next && <button className="text-btn" onClick={next}>下一题 →</button>}
      </fieldset>}
    </>}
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
    {!attempts.data.length && <p className="empty">还没有练习记录</p>}
    {attempts.data.map((attempt) => {
      const question = questions?.find(q => q.id === attempt.questionId)
      const title = cards?.find(c => c.id === attempt.cardId)?.title
      return <article key={attempt.id} className="wiki-history">
        <span className="wiki-outcome" data-ok={attempt.isCorrect} aria-label={attempt.isCorrect ? '答对' : '答错'}>
          {attempt.isCorrect ? '✓' : '×'}
        </span>
        <div>
          {title ? <Link state={{ shelf: true }}
            to={cardUrl(attempt.cardId) + '?face=practice&question=' + encodeURIComponent(attempt.questionId)}>{title} ↗</Link>
            : <strong>{question?.stem ?? '原题已移除'}</strong>}
          <details>
            <summary>我的答案 {attempt.selectedKeys.join('、')}</summary>
            {attempt.feedbackText && <p>{attempt.feedbackText}</p>}
            <small>知识卡 v{attempt.cardVersionNo}</small>
          </details>
        </div>
        <time dateTime={attempt.createdAt}>{formatDate(attempt.createdAt)}</time>
      </article>
    })}
  </>
}

export function Practice({ api, token, cardId, onChange, back }: LibraryAccess & {
  back: () => void
  cardId: WikiCardSummary['id']
  onChange: () => void
}) {
  const [history, setHistory] = useState(false)
  const [params, setParams] = useSearchParams()
  const resume = params.get('resume')
  const questions = useReading(cardId + (resume ?? ''), async () => {
    const [items, wrongs, attempts] = await Promise.all([
      api.listQuestions(token, cardId),
      resume === 'wrong' ? api.listWrongBook(token) : [],
      resume === 'next' ? api.listAttempts(token, cardId) : [],
    ])
    const wrong = wrongs.find(item => item.cardId === cardId)
    const last = attempts[0]
    const unseen = items.find(item => !attempts.some(a => a.questionId === item.id))
    const nextIndex = items.findIndex(item => item.id === last?.questionId) + 1
    const suggested = wrong?.questionId ?? unseen?.id ?? items[nextIndex]?.id
    return { items, suggested }
  })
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
  const list = questions.data.items
  const current = list.find(item => item.id === (selected ?? questions.data?.suggested)) ?? list[0]
  const index = current ? list.indexOf(current) : -1
  return <>
    <div className="wrap wiki-practice-nav">
      <button className="text-btn" onClick={back}><Icon name="wiki"/>回看正文</button>
      <button className="filter" aria-pressed={history} onClick={() => setHistory(!history)}>{history ? '返回题目' : '练习记录'}</button>
      {current && !history && <div className="wiki-question-pager">
        <span title={`知识卡 v${current.cardVersionNo}`}>{current.multiple ? '多选' : '单选'} · {current.isVariant ? '变式题' : current.dimension === 'understanding' ? '认知理解' : '情境应用'}</span>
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
      </div>}
      <div className="wrap wiki-add-quiz">
        <button className="text-btn" disabled={busy} onClick={questions.refresh}>刷新题目</button>
        <button className={current ? 'text-btn' : 'btn dark'} disabled={busy} onClick={() => void run(async () => {
          const added = await api.generateQuestions(token, cardId)
          select(added[0]?.id)
          questions.refresh()
          onChange()
        })}>{busy ? '出题中…' : 'AI 出两道题'}</button>
      </div>
      {failure}
      {failure && <Link className="text-btn self-start" to="/settings">检查出题模型设置 ↗</Link>}
    </>}
  </>
}

function Review({ api, token, entry, refresh, update, next, position }: LibraryAccess & {
  entry: WrongBookItem
  refresh: () => void
  update: (entry: WrongBookItem) => void
  next: (() => void) | undefined
  position: string
}) {
  const { busy, run, failure } = useAction()
  const [variant, setVariant] = useState<DrawnQuestion>()
  const [manage, setManage] = useState(false)
  const question = variant ?? entry.question
  const tools = <>
    {variant && <button className="text-btn" disabled={busy} onClick={() => setVariant(undefined)}>返回原题</button>}
    {entry.status === 'active' && <button className="text-btn" disabled={busy} onClick={() => void run(async () => {
      setVariant(await api.generateVariant(token, entry.id))
    })}>{busy ? '处理中…' : 'AI 出变式题'}</button>}
  </>
  return <article className="wiki-paper wiki-review">
    <header className="review-heading">
      <span className="review-position">{position}</span>
      <span>{question.multiple ? '多选' : '单选'}{question.isVariant && ' · 变式题'}</span>
      <Link className="text-btn" to={cardUrl(entry.cardId)}><Icon name="wiki"/>回看卡片</Link>
      <button className="review-more" aria-label="管理错题" title="管理错题" aria-expanded={manage}
        onClick={() => setManage(!manage)}>
        <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
          {[5, 12, 19].map(x => <circle key={x} cx={x} cy="12" r="1.8"/>)}
        </svg>
      </button>
    </header>
    {manage && <div className="review-manage">
      <span>{question.dimension === 'understanding' ? '认知理解' : '情境应用'} · v{question.cardVersionNo}
        {' · '}上次答错 {formatDate(entry.lastWrongAt)} · 连续答对 {entry.consecutiveCorrectCount} 次</span>
      {entry.status === 'active' && <button className="text-btn" disabled={busy} onClick={() => void run(async () => {
        await api.archiveWrong(token, entry.id)
        refresh()
      })}>归档</button>}
      <WikiConfirm label="删除错题" busy={busy} message="确认从错题本删除这道题？"
        confirm={() => void run(async () => {
          await api.deleteWrong(token, entry.id)
          refresh()
        })}/>
    </div>}
    {failure}
    <Exercise api={api} token={token} question={question} key={question.id} review={{ tools, busy }}
      {...(next ? { next } : {})} onAnswered={(result) => {
        if (result.wrongBook?.id === entry.id) update({ ...entry, ...result.wrongBook })
      }}/>
  </article>
}

export function WrongBook({ api, token }: LibraryAccess) {
  const [params, setParams] = useSearchParams()
  const status = params.get('status') === 'archived' ? 'archived' : 'active'
  const list = useReading(status, () => api.listWrongBook(token, status))
  const cards = useReading('titles', async () => new Map((await api.listWikiCards(token)).map(card => [card.id, card.title])))
  const [expanded, setExpanded] = useState(false)
  const [answered, setAnswered] = useState<WrongBookItem>()
  const panel = useRef<HTMLDivElement>(null)
  const directory = useRef<HTMLDivElement>(null)
  const rows = list.data ?? []
  const current = rows.find(entry => entry.id === params.get('id')) ?? rows[0]
  const index = current ? rows.indexOf(current) : -1
  const selected = answered && current?.id === answered.id ? answered : current
  const following = rows.length > 1 ? rows[(index + 1) % rows.length] : undefined
  function refresh() {
    setAnswered(undefined)
    list.refresh()
  }
  function choose(entry: WrongBookItem) {
    setExpanded(false)
    if (answered && entry.id !== answered.id) refresh()
    void setParams({ status, id: entry.id }, { replace: true })
    if (panel.current && panel.current.getBoundingClientRect().top < 0) panel.current.scrollIntoView({ block: 'start' })
  }
  useEffect(() => {
    const container = directory.current
    const active = container?.querySelector('button[aria-current]')
    if (!active || !container) return
    const bounds = container.getBoundingClientRect()
    const rect = active.getBoundingClientRect()
    if (rect.top < bounds.top || rect.bottom > bounds.bottom) container.scrollTop += rect.top - bounds.top
  }, [current?.id, expanded])
  return <div className="wiki-workspace wiki-wrongs" ref={panel}>
    <aside className="review-index" aria-label="错题目录">
      <div className="review-tabs">
        {(['active', 'archived'] as const).map(tab => <button key={tab} aria-pressed={status === tab}
          onClick={() => {
            if (status === tab) return
            setExpanded(false)
            setAnswered(undefined)
            void setParams(tab === 'active' ? {} : { status: tab })
          }}>{tab === 'active' ? '待复习' : '已归档'}{status === tab && list.data && <small>{rows.length}</small>}</button>)}
        {!!rows.length && <button className="review-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起 ↑' : '目录 ↓'}
        </button>}
      </div>
      {cards.error && <ReadingStatus state={cards}/>}
      {!list.data ? <ReadingStatus state={list}/> : <div ref={directory} className="review-items" data-open={expanded}>
        {rows.map((entry, i) => {
          const title = cards.data?.get(entry.cardId) ?? entry.question.coverageSummary
          const active = entry.id === selected?.id
          const item = active ? selected : entry
          return <button key={entry.id} aria-current={active ? 'true' : undefined} onClick={() => choose(entry)}
            title={entry.question.stem + ' · 答错 ' + item.wrongCount + ' 次'}>
            <span>{String(i + 1).padStart(2, '0')}</span>
            <strong>{title}</strong>
            {item.status !== status ? <small>{item.status === 'archived' ? '已归档' : '待复习'}</small>
              : item.wrongCount > 1 && <small>错 {item.wrongCount} 次</small>}
          </button>
        })}
      </div>}
    </aside>
    {selected ? <>
      <Review api={api} token={token} entry={selected} key={selected.id} refresh={refresh} update={setAnswered}
        position={`${index + 1} / ${rows.length}`} next={following ? () => choose(following) : undefined}/>
      {selected.status !== status && <button className="text-btn review-updated" onClick={refresh}>
        {selected.status === 'archived' ? '已自动归档' : '已移至待复习'}，刷新目录 ↗</button>}
    </> : list.data && <section className="wiki-welcome review-empty">
      <img src="/brand/avatar.svg" width="68" height="68" alt="知枝"/>
      <h2>{status === 'active' ? '没有待复习的错题' : '尚未归档错题'}</h2>
      <Link className="text-btn" to="/wiki?tab=todos">去待学清单 →</Link></section>}
  </div>
}
