import { lazy, Suspense, useEffect, useRef, useState, type ReactElement } from 'react'
import { Link } from 'react-router'
import {
  applyCanvasOperation, collectPinnedSlotIds, toggleSlotPin, classifySource,
  type AuthSession, type ClientJobItem, type IngestSourceResponse,
  type ZhizhiApiClient,
} from '@zhizhi/client-core'
import { Exercise } from '../../pages/WikiPractice.tsx'
import { DrawnQuestionSchema, UiSwitchStateSchema, type CanvasSlotState, type ChatHistory, type Citation, type WikiCardSummary } from '@zhizhi/contracts'
import { errorMessage } from '../../format.ts'
import { Feedback, GlassPanel, Icon, PillButton, TextButton } from '../ui/index.tsx'
import { SourceImportDialog } from './SourceImportDialog.tsx'
import { JobProgress, JobStatus, isActiveJob } from './TaskCenter.tsx'

const MarkdownPreview = lazy(() => import('./MarkdownPreview.tsx').then(module => ({ default: module.MarkdownPreview })))

type Turn = ChatHistory['messages'][number]

function Conversation({ messages, api, token, onClip }: {
  readonly messages: readonly Turn[]
  readonly api: ZhizhiApiClient
  readonly token: string
  readonly onClip: (text: string) => void
}): ReactElement {
  const log = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const container = log.current
    if (!container) return
    function scrollToReply() {
      if (container) container.scrollTop = container.scrollHeight
    }
    scrollToReply()
    const observer = new ResizeObserver(scrollToReply)
    if (container.lastElementChild) observer.observe(container.lastElementChild)
    return () => observer.disconnect()
  }, [messages])
  return <div ref={log} className="zz-stack zz-thread" role="log" aria-label="对话消息">
    {messages.map((turn, index) => <div key={index} className={turn.role === 'user' ? 'zz-bubble' : 'zz-stack'}>
      {turn.role === 'user' ? turn.content : <>
        <img width="32" height="32" src="/brand/avatar.svg" alt="知枝助手" />
        {turn.content ? <Suspense fallback={<p>{turn.content}</p>}>
          <MarkdownPreview markdown={turn.content} token={token} api={api} />
        </Suspense> : <p>正在查找相关知识卡…</p>}
        {turn.citations.map(citation => citation.kind === 'wiki_card' && <Link key={citation.id} className="zz-citation"
          to={`/wiki/cards/${encodeURIComponent(citation.id)}`}><Icon name="wiki" />{citation.title}<Icon name="arrow" /></Link>)}
        {turn.content && <div><TextButton onClick={() => onClip(turn.content)}>摘录这条回答</TextButton></div>}
      </>}
    </div>)}
  </div>
}

export interface GuestDraft {
  readonly text: string
  readonly mode: 'ask' | 'collect'
}

export interface ChatWorkbenchProps {
  readonly guestDraft: GuestDraft | null
  readonly onGuestDraft: (draft: GuestDraft | null) => void
  readonly initialQuestion?: string
  readonly compact?: boolean
  readonly askFirst?: boolean
  readonly api: ZhizhiApiClient
  readonly session: AuthSession | null
  readonly jobs: readonly ClientJobItem[]
  readonly onJobsChanged: () => void
}

export function ChatWorkbench({
  api, session, jobs, onJobsChanged, compact, askFirst, initialQuestion = '', guestDraft, onGuestDraft,
}: ChatWorkbenchProps): ReactElement {
  const token = session?.accessToken
  const [draft, setDraft] = useState(guestDraft?.text ?? initialQuestion)
  const [slots, setSlots] = useState<CanvasSlotState[]>([])
  const [switches, setSwitches] = useState(() => UiSwitchStateSchema.parse({}))
  const [wrongCount, setWrongCount] = useState(0)
  const [study, setStudy] = useState<WikiCardSummary[]>([])
  const [revision, setRevision] = useState(0)
  const initialMode = initialQuestion || compact || askFirst ? 'ask' : null
  const [choice, setChoice] = useState<'collect' | 'ask' | null>(guestDraft?.mode ?? initialMode)
  const [importMode, setImportMode] = useState<'file' | 'text' | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [historyError, setHistoryError] = useState('')
  const [recentError, setRecentError] = useState('')
  const [history, setHistory] = useState<ChatHistory | null>(null)
  const [pending, setPending] = useState<Turn[]>([])
  const [waiting, setWaiting] = useState<Awaited<ReturnType<ZhizhiApiClient['pendingSources']>>>([])
  const [cards, setCards] = useState<WikiCardSummary[]>([])
  const [submitted, setSubmitted] = useState<IngestSourceResponse | null>(null)
  const controller = useRef<AbortController | null>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (token && guestDraft) onGuestDraft(null)
  }, [token, guestDraft, onGuestDraft])
  const completed = jobs.filter(job => job.status === 'succeeded').map(job => job.id).join('|')
  const materials = classifySource(draft)
  const mode = choice ?? (materials.sourceType === 'chat_excerpt' && /[?？]$|^(怎么|为什么|如何|什么|查一下|有哪些|之前|上次|帮我查)/u.test(draft.trim()) ? 'ask' : 'collect')
  const receipts = jobs.slice().reverse().filter(job => job.jobType === 'ingest_sub_loop' &&
    (job.id === submitted?.jobId || isActiveJob(job.status) || job.status === 'failed')).slice(0, 4)

  useEffect(() => {
    if (!token) return
    let active = true
    void Promise.all([api.latestChat(token), api.chatCanvas(token)]).then(([result, canvas]) => {
      if (!active) return
      setHistory(result)
      setSlots(canvas)
    }).catch((reason: unknown) => {
      if (active) setHistoryError(errorMessage(reason))
    })
    return () => {
      active = false
      controller.current?.abort()
    }
  }, [api, token])

  useEffect(() => {
    if (!token || compact) return
    let active = true
    void Promise.all([api.pendingSources(token), api.listWikiCards(token), api.quizStats(token)]).then(([items, saved, stats]) => {
      if (!active) return
      setWrongCount(stats.reduce((sum, item) => sum + item.activeWrongCount, 0))
      const due = new Set(stats.filter(s => s.totalQuestions && (!s.attemptedCount || s.activeWrongCount)).map(s => s.cardId))
      setStudy(saved.filter(card => due.has(card.id)))
      setWaiting(items)
      setCards(saved)
      setRecentError('')
    }).catch((reason: unknown) => {
      if (active) setRecentError(errorMessage(reason))
    })
    return () => { active = false }
  }, [api, token, completed, compact, revision])

  function imported(result: IngestSourceResponse): void {
    setSubmitted(result)
    setFailure('')
    onJobsChanged()
  }

  async function updateCanvas(next: CanvasSlotState[]): Promise<void> {
    if (!token || busy) return
    setBusy(true)
    setFailure('')
    try {
      await api.saveChatCanvas(token, next)
      setSlots(next)
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function submit(): Promise<void> {
    const message = draft.trim()
    if (!token || busy || !message) return
    setFailure('')
    setBusy(true)
    try {
      if (mode === 'collect') {
        imported(await api.ingestSource(token, { ...materials, disposition: 'wiki_card' }))
      } else {
        if (!history) return
        const request = new AbortController()
        controller.current = request
        const user: Turn = { role: 'user', content: message, citations: [] }
        let content = ''
        const citations = new Map<string, Citation>()
        const reply = (): Turn => ({ role: 'assistant', content, citations: [...citations.values()] })
        setPending([user, reply()])
        let canvas = slots
        const sessionId = await api.chatTurn(token, {
          ...(history.sessionId ? { sessionId: history.sessionId } : {}),
          pageScene: 'chat_qa', message, pinnedSlotIds: collectPinnedSlotIds(slots), contextCardIds: [],
          switches,
        }, (event) => {
          if (event.type === 'text_delta') content += event.delta
          else if (event.type === 'canvas_op') {
            canvas = applyCanvasOperation(canvas, event.operation)
            setSlots(canvas)
          }
          else if (event.type === 'citation') citations.set(event.citation.id, event.citation)
          else return
          setPending([user, reply()])
        }, request.signal)
        setHistory({ sessionId, messages: [...history.messages, user, reply()] })
        setDraft('')
        if (canvas !== slots) await api.saveChatCanvas(token, canvas)
      }
      setDraft('')
      setChoice(mode === 'ask' ? 'ask' : null)
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setPending([])
      setBusy(false)
    }
  }

  const messages = pending.length ? [...(history?.messages ?? []), ...pending] : history?.messages
  const metrics = [
    { label: '知识卡片', count: cards.length, to: '/wiki' },
    { label: '待确认来源', count: waiting.length, to: '/sources?filter=drafts' },
    { label: '待复习错题', count: wrongCount, to: '/wrong-book' },
  ]
  return <div className={compact ? 'zz-chat-compact' : 'zz-page zz-home'}>
    {!compact && <header className="hero">
      <div><div className="eyebrow">TODAY / 知枝</div><h1>今天想记住什么？</h1></div>
      {token && !recentError && <div className="metrics">{metrics.map(item => <Link key={item.to} className="metric" to={item.to}>
        <span className="metric-value">{String(item.count).padStart(2, '0')}</span>
        <span className="metric-label">{item.label}</span>
      </Link>)}</div>}
    </header>}
    <div className={compact ? 'zz-stack' : 'zz-home-layout'}>
      <div className="zz-stack">
        <GlassPanel className="zz-stack zz-composer">
          {!compact && <div className="zz-row">
            <img width="48" height="48" src="/brand/avatar.svg" alt="知枝助手" />
            <p className="zz-welcome">{mode === 'collect' ? '发来资料，先读导读，再选卡保存。' : messages?.length ? '继续上次的对话' : '想找回哪条经验？'}</p>
          </div>}
          {mode === 'ask' && token && messages && messages.length > 0 && <Conversation api={api} token={token} messages={messages}
            onClip={(text) => {
              setChoice('collect')
              setDraft(text)
              field.current?.focus()
            }} />}
          {mode === 'ask' && token && slots.map((slot) => {
            const question = DrawnQuestionSchema.safeParse(slot.payload)
            const summary = slot.payload['summary']
            const title = slot.payload['title']
            const savedId = slot.payload['savedId']
            return <article className="unit stack" key={slot.slotId}>
              <div className="row-between"><h3>{slot.title}</h3>
                <button className="filter" disabled={busy} aria-pressed={slot.isPinned}
                  onClick={() => void updateCanvas(toggleSlotPin(slots, slot.slotId))}>{slot.isPinned ? '已钉住' : '钉住'}</button>
              </div>
              {question.success ? <Exercise key={question.data.id} api={api} token={token} question={question.data}
                onAnswered={() => setRevision(value => value + 1)} />
                : typeof summary === 'string' ? <p>{summary}</p> : <details><summary>查看内容</summary><pre>{JSON.stringify(slot.payload, null, 2)}</pre></details>}
              {typeof savedId === 'string' ? <Link to={`/wiki/cards/${encodeURIComponent(savedId)}`}>打开知识卡 →</Link>
                : slot.cardType === 'wiki_draft_diff' && typeof title === 'string' && typeof summary === 'string' &&
                  <button className="btn dark" disabled={busy} onClick={() => {
                    setBusy(true)
                    setFailure('')
                    void api.createWikiCard(token, { title, bodyMarkdown: summary, sourceRefs: [{ title: '知枝对话', excerpt: summary }] })
                      .then(async (card) => {
                        const next = slots.map(item => item === slot
                          ? { ...slot, payload: { ...slot.payload, savedId: card.id } } : item)
                        setSlots(next)
                        setRevision(value => value + 1)
                        onJobsChanged()
                        await api.saveChatCanvas(token, next)
                      }).catch((reason: unknown) => setFailure(errorMessage(reason))).finally(() => setBusy(false))
                  }}>保存知识卡</button>}
            </article>
          })}
          {historyError && <Feedback tone="error">{historyError}</Feedback>}
          {failure && <Feedback tone="error">{failure}</Feedback>}
          <form className="zz-stack" onSubmit={(event) => { event.preventDefault(); void submit() }}>
            <div className="zz-row">
              <PillButton variant={mode === 'collect' ? 'accent' : 'ghost'} aria-pressed={mode === 'collect'}
                disabled={busy} onClick={() => setChoice('collect')}><Icon name="sources" />收资料</PillButton>
              <PillButton variant={mode === 'ask' ? 'accent' : 'ghost'} aria-pressed={mode === 'ask'}
                disabled={busy} onClick={() => setChoice('ask')}><Icon name="chat" />问知识库</PillButton>
            </div>
            {mode === 'ask' && token && <details className="chat-tools"><summary>技能与题型</summary>
              <div className="wrap">
                <button type="button" className="filter" disabled={busy} aria-pressed={switches.skillGenCard}
                  onClick={() => setSwitches({ ...switches, skillGenCard: !switches.skillGenCard })}>生成知识卡</button>
                <button type="button" className="filter" disabled={busy} aria-pressed={switches.quizTools.mcq}
                  onClick={() => setSwitches({ ...switches,
                    quizTools: { ...switches.quizTools, mcq: !switches.quizTools.mcq } })}>选择题</button>
              </div>
            </details>}
            <textarea ref={field} className="zz-field-control" aria-label="输入资料或问题" rows={4}
              value={draft} required disabled={busy} maxLength={mode === 'ask' ? 8000 : 100_000}
              onChange={(event) => {
                setDraft(event.target.value)
                if (!event.target.value) setChoice(initialMode)
                else if (classifySource(event.target.value).sourceType !== 'chat_excerpt') setChoice(null)
              }}
              placeholder={mode === 'ask' ? '想找回哪条经验？输入问题或关键词…' : '粘贴视频口令、文章链接，或写下刚解决的问题…'} />
            {mode === 'collect' && draft.trim() && <small className="zz-muted">
              {materials.sourceType === 'video_note' ? '将读取视频或图文' : materials.sourceType === 'web_article' ? '将提取公开网页正文' : '将按文字摘录整理'}
              {token && materials.sourceType !== 'chat_excerpt' && <TextButton onClick={() => setImportMode('text')}>改贴正文</TextButton>}
            </small>}
            <div className="zz-row zz-spread">
              {token ? <>
                <TextButton disabled={busy} onClick={() => setImportMode('file')}><Icon name="file" />上传文档</TextButton>
                <PillButton type="submit" loadingLabel={busy ? '发送中…' : undefined}
                  disabled={!draft.trim() || (mode === 'ask' && (!history || draft.length > 8000))}>
                  {mode === 'ask' ? '提问' : '开始整理'}<Icon name="arrow" />
                </PillButton>
              </> : <Link className="zz-pill zz-pill--primary" to="/settings"
                onClick={() => onGuestDraft({ text: draft, mode })}>登录或注册后使用<Icon name="arrow" /></Link>}
            </div>
          </form>
          {mode === 'ask' && draft.length > 8000 && <Feedback tone="error">问题需在 8000 字以内。</Feedback>}
        </GlassPanel>
        {submitted && !jobs.some(job => job.id === submitted.jobId) && <Feedback>资料已提交，可在任务中查看进度。</Feedback>}
        {receipts.map(job => <div key={job.id} className="zz-unit zz-stack" role="status">
          <div className="zz-row zz-spread"><strong>{job.result?.title ?? '资料整理'}</strong><JobStatus status={job.status} /></div>
          {isActiveJob(job.status) && <><JobProgress job={job} /><small>可先离开，整理好后在知识来源中查看。</small></>}
          {job.result?.warnings?.map(warning => <Feedback key={warning}>{warning}</Feedback>)}
          {job.errorText && <Feedback tone="error">{job.errorText}</Feedback>}
          {job.status === 'failed' && job.payload['pluginId'] === 'web-article' &&
            <div><TextButton onClick={() => setImportMode('text')}>改为粘贴正文</TextButton></div>}
          {job.status === 'succeeded' && job.result?.sourceId &&
            <Link className="zz-inline-link" to={`/sources?source=${job.result.sourceId}`}>查看整理结果</Link>}
        </div>)}
      </div>
      {!compact && <aside className="zz-stack zz-recent">
        {recentError && <Feedback tone="error">{recentError}</Feedback>}
        <GlassPanel className="zz-stack">
          <div className="zz-row zz-spread"><h2>待确认{waiting.length > 0 && ` · ${waiting.length}`}</h2>
            <Link className="zz-small zz-inline-link" to="/sources?filter=drafts">查看全部</Link></div>
          {waiting.length ? waiting.slice(0, 3).map(source => <Link key={source.id} className="zz-list-choice zz-unit"
            to={`/sources?source=${source.id}`}><strong>{source.title}</strong>
            <span className="zz-small zz-muted">{source.hasGuide ? '阅读导读' : '查看原文'} · 选择知识卡</span></Link>)
            : <p className="zz-muted">整理好的资料会出现在这里。可以先读，稍后再保存。</p>}
        </GlassPanel>
        <GlassPanel className="zz-stack">
          <div className="zz-row zz-spread"><h2>最近保存</h2><Link className="zz-small zz-inline-link" to="/wiki">知识库</Link></div>
          {cards.length ? cards.slice(0, 3).map(card => <Link className="zz-citation" key={card.id}
            to={`/wiki/cards/${card.id}`}><Icon name="wiki" />{card.title}<Icon name="arrow" /></Link>)
            : <p className="zz-muted">保存后，用标题或正文里的关键词就能找回来。</p>}
        </GlassPanel>
        {study.length > 0 && <GlassPanel className="zz-stack">
          <div className="zz-row zz-spread"><h2>待学清单</h2><Link className="zz-small zz-inline-link" to="/wiki?tab=todos">全部待学</Link></div>
          {study.slice(0, 3).map(card => <Link className="knowledge-row" key={card.id} to={`/wiki/cards/${card.id}?face=practice`}>
            <span>{card.title}</span><span className="tag">开始练习 ↗</span>
          </Link>)}
        </GlassPanel>}
      </aside>}
    </div>
    {token && importMode && <SourceImportDialog api={api} token={token} initialMode={importMode}
      onClose={() => setImportMode(null)} onImported={imported} />}
  </div>
}
