import { createContext, lazy, Suspense, useContext, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router'
import {
  applyCanvasOperation, collectPinnedSlotIds, toggleSlotPin, classifySource,
  type AuthSession, type ClientJobItem, type IngestSourceResponse,
  type ZhizhiApiClient, type ClientSourceSummary,
} from '@zhizhi/client-core'
import { DrawnQuestionSchema, UiSwitchStateSchema, WikiCardIdSchema, WikiSplitResultSchema, type CanvasSlotState, type ChatHistory, type Citation, type WikiCardSummary } from '@zhizhi/contracts'
import { MeadowFace, MeadowHero, SourceStamp } from '../../Meadow.tsx'
import { errorMessage, formatDate } from '../../format.ts'
import { Feedback, Icon, PillButton, TextButton } from '../ui/index.tsx'
import { JobProgress, JobStatus, isActiveJob } from './TaskCenter.tsx'
import './meadow-chat.css'

const Exercise = lazy(() => import('../../pages/WikiPractice.tsx').then(module => ({ default: module.Exercise })))
const SourceImportDialog = lazy(() => import('./SourceImportDialog.tsx').then(module => ({ default: module.SourceImportDialog })))
const MarkdownPreview = lazy(() => import('./MarkdownPreview.tsx').then(module => ({ default: module.MarkdownPreview })))

type Turn = ChatHistory['messages'][number]

function SlotPreview({ slot }: { readonly slot: CanvasSlotState }): ReactElement {
  const ref = slot.refId && encodeURIComponent(slot.refId)
  if (slot.cardType === 'wiki_draft_diff') {
    const result = WikiSplitResultSchema.safeParse(slot.payload)
    if (result.success) return <>
      {result.data.drafts.map((item, index) => <details key={index}>
        <summary>{item.title}</summary><p>{item.bodyMarkdown}</p>
      </details>)}
      {ref && <Link className="zz-inline-link" to={`/wiki/cards/${ref}`}>在原卡中整理</Link>}
    </>
  }
  if (slot.cardType === 'wiki_card_viewer' && ref) return <Link className="zz-inline-link" to={`/wiki/cards/${ref}`}>查看知识卡</Link>
  if (slot.cardType === 'source_md_preview' && ref) return <Link className="zz-inline-link" to={`/sources?source=${ref}`}>阅读资料</Link>
  if (slot.cardType === 'mini_graph_card') return <Link className="zz-inline-link" to="/map">查看知识地图</Link>
  const text = slot.payload['bodyMarkdown'] ?? slot.payload['text']
  return typeof text === 'string' ? <p>{text}</p> : <Feedback>这条内容暂时无法预览。</Feedback>
}

function Conversation({ messages, api, token, onClip }: {
  readonly messages: readonly Turn[]
  readonly api: ZhizhiApiClient
  readonly token: string
  readonly onClip: (text: string) => void
}): ReactElement {
  const log = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const [away, setAway] = useState(false)
  const count = messages.length
  useEffect(() => {
    following.current = true
    setAway(false)
  }, [count])
  useEffect(() => {
    const container = log.current
    if (!container) return
    function scrollToReply() {
      if (container && following.current) container.scrollTop = container.scrollHeight
    }
    scrollToReply()
    const observer = new ResizeObserver(scrollToReply)
    if (container.lastElementChild) observer.observe(container.lastElementChild)
    return () => observer.disconnect()
  }, [count])
  return <div className="meadow-transcript">
    <div ref={log} className="meadow-log" role="log" aria-label="对话消息" tabIndex={0}
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget
        following.current = scrollHeight - scrollTop - clientHeight < 52
        setAway(!following.current)
      }}>
      {messages.map((turn, index) => <div key={index} className={turn.role === 'user' ? 'meadow-question' : 'meadow-reply'}>
        {turn.role === 'user' ? turn.content : <>
          <div className="meadow-byline"><MeadowFace/>知枝</div>
          {turn.content ? <Suspense fallback={<p>{turn.content}</p>}>
            <MarkdownPreview markdown={turn.content} token={token} api={api} />
          </Suspense> : <p className="meadow-waiting">正在查找相关知识卡…</p>}
          <References citations={turn.citations}/>
          {turn.content && <div><TextButton onClick={() => onClip(turn.content)}>摘录这条回答</TextButton></div>}
        </>}
      </div>)}
    </div>
    {away && <button className="meadow-jump" type="button" onClick={() => {
      const container = log.current
      if (container) container.scrollTop = container.scrollHeight
    }}>最新消息 <Icon name="arrow"/></button>}
  </div>
}

function References({ citations }: { citations: readonly Citation[] }) {
  const cards = citations.filter(citation => citation.kind === 'wiki_card')
  if (!cards.length) return null
  const links = cards.map(card => <Link key={card.id} className="zz-citation"
    to={`/wiki/cards/${encodeURIComponent(card.id)}`}><Icon name="wiki" />{card.title}<Icon name="arrow" /></Link>)
  return cards.length === 1 ? links[0] : <details className="meadow-references">
    <summary>参考了 {cards.length} 张知识卡</summary>
    {links}
  </details>
}

export interface GuestDraft {
  readonly text: string
  readonly mode: 'ask' | 'collect'
}

export interface ChatWorkbenchProps {
  readonly guestDraft: GuestDraft | null
  readonly onGuestDraft: (draft: GuestDraft | null) => void
  readonly compact?: boolean
  readonly askFirst?: boolean
  readonly api: ZhizhiApiClient
  readonly session: AuthSession | null
  readonly jobs: readonly ClientJobItem[]
  readonly onJobsChanged: () => void
}

type SessionProps = Pick<ChatWorkbenchProps, 'api' | 'session' | 'guestDraft' | 'onGuestDraft'>

// 随登录会话创建，切换页面或收起悬浮球不打断对话流。
function useChatState({ api, session, guestDraft, onGuestDraft }: SessionProps) {
  const token = session?.accessToken
  const { pathname, search } = useLocation()
  const question = pathname === '/chat' ? new URLSearchParams(search).get('q') : null
  const [draft, setDraft] = useState(guestDraft?.text ?? question ?? '')
  const [slots, setSlots] = useState<CanvasSlotState[]>([])
  const [switches, setSwitches] = useState(() => UiSwitchStateSchema.parse({}))
  const [revision, setRevision] = useState(0)
  const [choice, setChoice] = useState<'collect' | 'ask' | null>(guestDraft?.mode ?? null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [historyError, setHistoryError] = useState('')
  const [history, setHistory] = useState<ChatHistory | null>(null)
  const [requested, requestHistory] = useState(false)
  const [pending, setPending] = useState<Turn[]>([])
  const [submitted, setSubmitted] = useState<IngestSourceResponse | null>(null)
  const controller = useRef<AbortController | null>(null)
  const [quoting, setQuoting] = useState(false)
  const [quoted, setQuoted] = useState(false)
  useEffect(() => {
    if (token && guestDraft) onGuestDraft(null)
  }, [token, guestDraft, onGuestDraft])
  useEffect(() => {
    if (question) {
      setDraft(previous => previous || question)
      setChoice('ask')
    }
  }, [question])
  useEffect(() => {
    if (!token || !requested || history) return
    let active = true
    setHistoryError('')
    void Promise.all([api.latestChat(token), api.chatCanvas(token)]).then(([result, canvas]) => {
      if (!active) return
      setHistory(result)
      setSlots(canvas)
    }).catch((reason: unknown) => {
      if (active) {
        setHistoryError(errorMessage(reason))
        requestHistory(false)
      }
    })
    return () => { active = false }
  }, [api, token, requested, history])
  useEffect(() => () => controller.current?.abort(), [])
  return {
    draft, setDraft, slots, setSlots, switches, setSwitches, revision, setRevision, choice, setChoice,
    busy, setBusy, failure, setFailure, historyError, history, setHistory, requestHistory, pending, setPending,
    submitted, setSubmitted, controller, quoting, setQuoting, quoted, setQuoted,
  }
}

const ChatContext = createContext<ReturnType<typeof useChatState> | null>(null)

export function ChatSession({ children, ...props }: SessionProps & { children: ReactNode }) {
  const state = useChatState(props)
  return <ChatContext.Provider value={state}>{children}</ChatContext.Provider>
}

export function ChatWorkbench({
  api, session, jobs, onJobsChanged, compact, askFirst, onGuestDraft,
}: ChatWorkbenchProps): ReactElement {
  const token = session?.accessToken
  const state = useContext(ChatContext)
  if (!state) throw new Error('ChatWorkbench requires ChatSession')
  const {
    draft, setDraft, slots, setSlots, switches, setSwitches, revision, setRevision, choice, setChoice,
    busy, setBusy, failure, setFailure, historyError, history, setHistory, requestHistory, pending, setPending,
    submitted, setSubmitted, controller, quoting, setQuoting, quoted, setQuoted,
  } = state
  const [wrongCount, setWrongCount] = useState(0)
  const [study, setStudy] = useState<WikiCardSummary[]>([])
  const [importMode, setImportMode] = useState<'file' | 'text' | null>(null)
  const [recentError, setRecentError] = useState('')
  const [recent, setRecent] = useState<ClientSourceSummary[]>([])
  const [waiting, setWaiting] = useState<number>()
  const [cards, setCards] = useState<WikiCardSummary[]>([])
  const field = useRef<HTMLTextAreaElement>(null)
  const { pathname, search } = useLocation()
  const sourceId = compact && pathname === '/sources' ? new URLSearchParams(search).get('source') : null
  const cardId = compact ? pathname.match(/^\/wiki\/cards\/([^/]+)$/)?.[1] : null
  const completed = jobs.filter(job => job.status === 'succeeded').map(job => job.id).join('|')
  const materials = classifySource(draft)
  const looksLikeQuestion = materials.sourceType === 'chat_excerpt' && /[?？]$|^(怎么|为什么|如何|什么|查一下|有哪些|之前|上次|帮我查)/u.test(draft.trim())
  const mode = choice ?? ((!draft && (compact || askFirst)) || looksLikeQuestion ? 'ask' : 'collect')
  const receipts = jobs.slice().reverse().filter(job => job.jobType === 'ingest_sub_loop' &&
    (job.id === submitted?.jobId || isActiveJob(job.status))).slice(0, 4)

  useEffect(() => {
    if (mode === 'ask') requestHistory(true)
  }, [mode, requestHistory])

  useEffect(() => {
    if (!token || compact || (mode === 'ask' && history?.messages.length)) return
    let active = true
    void Promise.all([
      api.listSourceSummaries(token, { pageSize: 3 }), api.listWikiCards(token), api.quizStats(token),
    ]).then(([items, saved, stats]) => {
      if (!active) return
      setWrongCount(stats.reduce((sum, item) => sum + item.activeWrongCount, 0))
      const due = new Set(stats.filter(s => s.totalQuestions && (!s.attemptedCount || s.activeWrongCount)).map(s => s.cardId))
      setStudy(saved.filter(card => due.has(card.id)))
      setRecent(items.sources)
      setWaiting(items.counts.drafts)
      setCards(saved)
      setRecentError('')
    }).catch((reason: unknown) => {
      if (active) setRecentError(errorMessage(reason))
    })
    return () => { active = false }
  }, [api, token, completed, compact, revision, mode, history?.messages.length])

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

  // 只在用户主动引用时读取当前页。将摘录放在编辑框，发送之前可以核对、删改。
  async function quotePage(): Promise<void> {
    if (!token || busy || quoting || (!sourceId && !cardId)) return
    setFailure('')
    setQuoting(true)
    try {
      let excerpt: string
      if (sourceId) {
        const source = await api.getSource(token, sourceId)
        excerpt = `《${source.title}》\n${source.frontmatterJson.readingGuide ?? source.standardMarkdown}`
      } else {
        const card = await api.getWikiCard(token, WikiCardIdSchema.parse(cardId))
        excerpt = `《${card.title}》\n${card.bodyMarkdown}`
      }
      const quote = excerpt.length > 4000 ? excerpt.slice(0, 3980) + '…（已节选）' : excerpt
      if (quote.length + draft.length + 2 > 8000) {
        setFailure('当前问题和引用合计超过 8000 字，请先缩短问题。')
        return
      }
      setChoice('ask')
      setDraft(draft + '\n\n' + quote)
      setQuoted(true)
      requestAnimationFrame(() => {
        field.current?.focus()
        field.current?.setSelectionRange(draft.length, draft.length)
      })
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setQuoting(false)
    }
  }

  async function submit(): Promise<void> {
    const message = draft.trim()
    if (!token || busy || quoting || !message) return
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
        setQuoted(false)
        if (canvas !== slots) await api.saveChatCanvas(token, canvas)
      }
      setDraft('')
      setQuoted(false)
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
    { label: '待选卡', count: waiting, to: '/sources?filter=drafts', icon: 'sources' },
    { label: '待练习', count: study.length, to: '/wiki?tab=todos', icon: 'wiki' },
    { label: '错题本', count: wrongCount, to: '/wrong-book', icon: 'review' },
  ] as const
  const asking = mode === 'ask'
  const chatting = asking && !!messages?.length
  const examples = cards.slice(0, 3).map((card, index) => {
    if (/[?？]$/u.test(card.title)) return card.title
    if (index === 0) return `“${card.title}”怎么用？`
    if (index === 1) return `举例说明“${card.title}”`
    return `“${card.title}”的要点是什么？`
  })
  const focusMode = (next: 'collect' | 'ask') => {
    setChoice(next)
    field.current?.focus()
  }
  const placeholders = {
    collect: compact ? '粘贴链接、文字或视频口令…' : '粘贴链接、视频口令，或写下你刚解决的问题…',
    ask: compact ? '输入问题或关键词…' : '输入问题，找回知识卡中的观点和例子…',
  }
  return <div className={compact ? 'meadow-chat zz-chat-compact' : 'meadow-chat'} data-chatting={chatting || undefined}>
    {!compact && !chatting && <MeadowHero variant="home" title={asking
      ? <>想找回<br/>什么？</>
      : <>今天想<br/>记住什么？</>} />}
    <div className={compact ? 'meadow-compose' : 'meadow-compose meadow-wrap'}>
      <div className="meadow-chat-sheet">
        <div className="meadow-mode">
          <button aria-pressed={!asking} disabled={busy || quoting} onClick={() => focusMode('collect')}><Icon name="sources" />收资料</button>
          <button aria-pressed={asking} disabled={busy || quoting} onClick={() => focusMode('ask')}><Icon name="chat" />问知识库</button>
          {!compact && <span>{asking ? '从我的知识库中找答案' : '支持 B 站、抖音、网页和文档'}</span>}
        </div>
        {mode === 'ask' && token && !history && !historyError && <small role="status">读取对话中…</small>}
        {mode === 'ask' && token && messages && messages.length > 0 && <Conversation api={api} token={token} messages={messages}
          onClip={(text) => {
            setChoice('collect')
            setDraft(text)
            setQuoted(false)
            field.current?.focus()
          }} />}
        {asking && token && slots.length > 0 && <div className="meadow-chat-slots">{slots.map((slot) => {
          const question = DrawnQuestionSchema.safeParse(slot.payload)
          const summary = slot.payload['summary']
          const title = slot.payload['title']
          const savedId = slot.payload['savedId']
          return <article className="unit stack" key={slot.slotId}>
            <div className="row-between"><h3>{slot.title}</h3>
              <button className="filter" disabled={busy} aria-pressed={slot.isPinned}
                onClick={() => void updateCanvas(toggleSlotPin(slots, slot.slotId))}>{slot.isPinned ? '已钉住' : '钉住'}</button>
            </div>
            {question.success ? <Suspense fallback={<Feedback>正在打开练习…</Feedback>}>
              <Exercise key={question.data.id} api={api} token={token} question={question.data}
                onAnswered={() => setRevision(value => value + 1)} />
            </Suspense>
              : typeof summary === 'string' ? <p>{summary}</p> : <SlotPreview slot={slot}/>}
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
        })}</div>}
        {asking && historyError && <Feedback tone="error">{historyError}
          <TextButton onClick={() => requestHistory(true)}>重新读取对话</TextButton>
        </Feedback>}
        {failure && <Feedback tone="error">{failure}</Feedback>}
        <form className="meadow-message" onSubmit={(event) => { event.preventDefault(); void submit() }}>
          {asking && token && (sourceId || cardId) && !quoted &&
            <button type="button" className="meadow-quote" disabled={busy || quoting} onClick={() => void quotePage()}>
              <Icon name="link"/>{quoting ? '正在读取…' : sourceId ? '引用当前资料' : '引用当前知识卡'}
            </button>}
          <textarea ref={field} aria-label={compact ? '问知枝，输入资料或问题' : '输入资料或问题'} rows={2}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing && token) {
                event.preventDefault()
                if (mode === 'collect' || (history && draft.length <= 8000)) void submit()
              }
            }}
            value={draft} required disabled={busy} readOnly={quoting} maxLength={mode === 'ask' ? 8000 : 100_000}
            onChange={(event) => {
              if (!draft && (compact || askFirst) && !choice) setChoice('ask')
              setDraft(event.target.value)
              if (!event.target.value) setQuoted(false)
            }}
            placeholder={placeholders[mode]} />
          {mode === 'collect' && draft.trim() && <small className="zz-muted">
            {materials.sourceType === 'video_note' ? '将读取视频或图文' : materials.sourceType === 'web_article' ? '将提取公开网页正文' : '将按文字摘录整理'}
            {token && materials.sourceType !== 'chat_excerpt' && <TextButton onClick={() => setImportMode('text')}>改贴正文</TextButton>}
          </small>}
          <div className="meadow-chat-foot">
            {token ? <>
              <TextButton aria-label="上传文档" title="上传文档" disabled={busy || quoting} onClick={() => setImportMode('file')}>
                <Icon name="file" /><span>上传文档</span>
              </TextButton>
              {asking && <details className="meadow-skills"
                onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && e.currentTarget.open) {
                    e.preventDefault()
                    e.stopPropagation()
                    e.currentTarget.open = false
                    e.currentTarget.querySelector('summary')?.focus()
                  }
                }}><summary title="技能与题型" aria-label="技能与题型">
                  <Icon name="settings"/><span>技能与题型</span>
                </summary>
                <div>
                  <label><input type="checkbox" disabled={busy} checked={switches.skillGenCard}
                    onChange={() => setSwitches({ ...switches, skillGenCard: !switches.skillGenCard })}/>生成知识卡</label>
                  <label><input type="checkbox" disabled={busy} checked={switches.quizTools.mcq}
                    onChange={() => setSwitches({ ...switches,
                      quizTools: { ...switches.quizTools, mcq: !switches.quizTools.mcq } })}/>选择题</label>
                </div>
              </details>}
              <span className="meadow-key">Ctrl / ⌘ + Enter</span>
              <PillButton type="submit" loadingLabel={busy ? '发送中…' : undefined}
                disabled={quoting || !draft.trim() || (mode === 'ask' && (!history || draft.length > 8000))}>
                {mode === 'ask' ? '提问' : '开始整理'}<Icon name="arrow" />
              </PillButton>
            </> : <Link className="zz-pill zz-pill--primary" to="/settings"
              onClick={() => onGuestDraft({ text: draft, mode })}>登录或注册<Icon name="arrow" /></Link>}
          </div>
        </form>
        {mode === 'ask' && draft.length > 8000 && <Feedback tone="error">问题需在 8000 字以内。</Feedback>}
      </div>
      {!compact && !chatting && token && waiting !== undefined && !recentError &&
        <nav className="meadow-tasks" aria-label="待处理">
          {metrics.map(item => <Link key={item.to} to={item.to}>
            <Icon name={item.icon}/><span>{item.label}</span><b>{item.count}</b><Icon name="arrow"/>
          </Link>)}
        </nav>}
      {!compact && !chatting && !draft && examples.length > 0 &&
        <div className="meadow-examples" role="group" aria-label="根据最近保存的知识卡提问">
          <span>试着问</span>
          <div>{examples.map((question, index) =>
            <button key={index} disabled={busy} title={question} onClick={() => {
              setDraft(question)
              focusMode('ask')
            }}>{question}</button>)}</div>
        </div>}
      {submitted && !jobs.some(job => job.id === submitted.jobId) && <Feedback>资料已提交，可在任务中查看进度。</Feedback>}
      {!chatting && receipts.map(job => <div key={job.id} className="zz-unit zz-stack" role="status">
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
    {!compact && !chatting && <aside className="meadow-desk meadow-wrap">
      {recentError && <Feedback tone="error">{recentError}</Feedback>}
      <section className="meadow-tray">
        <div className="meadow-tray-heading">
          <h2>最近收集</h2>
          <Link to="/sources">全部来源 <Icon name="arrow"/></Link>
        </div>
        {recent.map((source) => {
          const plugin = source.pluginId
          return <Link key={source.id} className="meadow-tray-row" to={`/sources?source=${source.id}`}>
            <SourceStamp kind={plugin === 'bilibili' ? 'bili' : plugin === 'douyin' ? 'video'
              : plugin === 'document' ? 'file' : plugin === 'web-article' ? 'article' : 'text'}/>
            <span><strong>{source.title}</strong>
              <small>{plugin === 'bilibili' ? 'B 站视频' : plugin === 'douyin' ? '抖音' : plugin === 'document' ? '文档' : plugin === 'web-article' ? '网页' : '摘录'}
                <i/>{source.pendingCount ? `${source.pendingCount} 张待选卡` : source.hasGuide ? '查看导读' : '阅读原文'}<i/>{formatDate(source.createdAt).split(' ')[0]}</small>
            </span>
            <Icon name="arrow" />
          </Link>
        })}
        {!recent.length && !recentError && (token && waiting === undefined ? <p role="status" className="meadow-tray-empty">正在读取资料…</p> : <div className="meadow-tray-empty"><Icon name="sources"/>
          <p>粘贴第一条链接，导读会留在这里。</p>
        </div>)}
      </section>
      <section className="meadow-tray">
        <div className="meadow-tray-heading"><h2>最近保存</h2><Link to="/wiki">知识库 <Icon name="arrow"/></Link></div>
        {cards.slice(0, 3).map(card => <div className="meadow-tray-card" key={card.id}>
          <Link className="meadow-tray-row" to={`/wiki/cards/${card.id}`}>
            <span className="meadow-tray-symbol is-book"><Icon name="wiki" /></span>
            <span><strong>{card.title}</strong><small>知识卡<i/>{card.questionCount ? `${card.questionCount} 道练习` : '查看正文'}</small></span>
          </Link>
          {card.questionCount > 0 && <Link to={`/wiki/cards/${card.id}?face=practice`} className="meadow-practice"
            aria-label={`练习：${card.title}`}>练习 <Icon name="arrow"/></Link>}
        </div>)}
        {!cards.length && !recentError && (token && waiting === undefined ? <p className="meadow-tray-empty">正在读取卡片…</p> : <div className="meadow-tray-empty"><Icon name="wiki"/>
          <p>从导读中选卡保存，就能在这里复习。</p>
        </div>)}
      </section>
    </aside>}
    {token && importMode && <Suspense fallback={<Feedback>正在打开导入窗口…</Feedback>}>
      <SourceImportDialog api={api} token={token} initialMode={importMode}
        onClose={() => setImportMode(null)} onImported={imported} />
    </Suspense>}
  </div>
}
