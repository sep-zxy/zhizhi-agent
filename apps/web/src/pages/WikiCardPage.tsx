import { useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import {
  WIKI_CARD_HARD_MAX_CHARS,
  WIKI_SUMMARY_MAX_CHARS,
  WikiCardIdSchema,
  type WikiCardDetail,
  type WikiTopic,
} from '@zhizhi/contracts'
import { Icon } from '../components/ui/index.tsx'
import { MarkdownPreview } from '../components/business/MarkdownPreview.tsx'
import { CardStack, type StackPage } from '../CardStack.tsx'
import { formatDate } from '../format.ts'
import { Reorganize } from './WikiReorganize.tsx'
import { Practice } from './WikiPractice.tsx'
import { cardUrl, LoginPrompt, ReadingStatus, useAction, useReading, type LibraryAccess, type WikiProps } from './WikiShared.tsx'

import { kinds } from './WikiShelf.tsx'

const relationLabels = {
  prerequisites: '前置知识', followups: '延伸阅读', appliesTo: '应用于', appliedBy: '相关应用',
  contrasts: '对照', supplements: '补充',
}

type CardMode = 'read' | 'edit' | 'versions' | 'organize'

interface DetailProps extends LibraryAccess {
  card: WikiCardDetail
  topics: WikiTopic[]
  saved: (card: WikiCardDetail) => void
  deleted: () => void
}

function Editor({ api, token, card, topics, saved, cancel }: Omit<DetailProps, 'deleted'> & { cancel: () => void }) {
  const [title, setTitle] = useState(card.title)
  const [body, setBody] = useState(card.bodyMarkdown)
  const [personalNote, setNote] = useState(card.personalNote ?? '')
  const [summary, setSummary] = useState(card.summary)
  const [cardKind, setKind] = useState(card.cardKind)
  const [topicIds, setTopics] = useState(card.topicIds)
  const { run, busy, failure } = useAction()
  return <form className="stack wiki-editor" onSubmit={(event) => {
    event.preventDefault()
    void run(async () => {
      saved(await api.updateWikiCard(token, card.id, {
        title: title.trim(), bodyMarkdown: body.trim(), cardKind, topicIds, personalNote: personalNote.trim() || null,
        ...(summary !== card.summary ? { summary: summary.trim() } : {}),
      }))
    })
  }}>
    <fieldset disabled={busy} className="stack">
      <label>卡片标题<input className="input" required value={title} onChange={e => setTitle(e.target.value)}/></label>
      <div className="wrap">{(['entity', 'concept', 'playbook'] as const).map(kind =>
        <button key={kind} type="button" className="filter" aria-pressed={cardKind === kind}
          onClick={() => setKind(kind)}>{kinds[kind]}</button>)}</div>
      <label>摘要<textarea className="input" rows={2} value={summary} maxLength={WIKI_SUMMARY_MAX_CHARS}
        onChange={e => setSummary(e.target.value)}/></label>
      <label>正文 · Markdown
        <textarea className="input" rows={11} value={body} required maxLength={WIKI_CARD_HARD_MAX_CHARS}
          onChange={e => setBody(e.target.value)}/>
      </label>
      <details><summary className="text-btn">预览正文 · {body.length} / {WIKI_CARD_HARD_MAX_CHARS}</summary>
        <MarkdownPreview api={api} token={token} markdown={body}/></details>
      <label>我的笔记<textarea rows={2} className="input" value={personalNote} onChange={e => setNote(e.target.value)}/></label>
      <h3>所属主题</h3>
      <div className="wrap">
        {topics.map(({ id, title: name }) => <button type="button" key={id} className="filter"
          aria-pressed={topicIds.includes(id)}
          onClick={() => setTopics(list => list.includes(id) ? list.filter(t => t !== id) : [...list, id])}>{name}</button>)}
        {!topics.length && <span className="small muted">可在知识目录中新建主题。</span>}
      </div>
      {failure}
      <div className="wrap">
        <button type="submit" className="btn dark" disabled={!title.trim() || !body.trim()}>{busy ? '保存中…' : '保存修改'}</button>
        <button type="button" className="btn" onClick={cancel}>取消</button>
      </div>
    </fieldset>
  </form>
}

function Versions({ api, token, card, saved }: Omit<DetailProps, 'deleted' | 'topics'>) {
  const versions = useReading(card.id, () => api.listCardVersions(token, card.id))
  const { busy, run, failure } = useAction()
  return <div className="stack">
    <h3>版本记录</h3>
    {failure}
    {versions.data ? versions.data.map(version => <details className="wiki-version" key={version.id}>
      <summary>v{version.versionNo} · {formatDate(version.createdAt)} · {version.title}</summary>
      <div className="stack">
        {version.changeSummary && <p className="small muted">{version.changeSummary}</p>}
        <MarkdownPreview api={api} token={token} markdown={version.bodyMarkdown}/>
        {version.versionNo !== card.currentVersionNo && <button className="btn compact self-start" disabled={busy} onClick={() => {
          if (window.confirm(`确认恢复 v${version.versionNo} 的内容？`)) void run(async () => {
            saved(await api.rollbackWikiCard(token, card.id, version.versionNo))
          })
        }}>恢复此版本</button>}
      </div>
    </details>) : <ReadingStatus state={versions}/>}
  </div>
}

function Body({ api, token, card, topics, saved, deleted, mode, setMode, practice }: DetailProps & {
  practice: () => void
  mode: CardMode
  setMode: (value: CardMode) => void
}) {
  const { busy, run, failure } = useAction()
  function finish(updated: WikiCardDetail) {
    saved(updated)
    setMode('read')
  }
  if (mode === 'edit') return <Editor api={api} token={token} card={card} topics={topics} saved={finish} cancel={() => setMode('read')}/>
  const tags = topics.filter(t => card.topicIds.includes(t.id))
  const related = Object.entries(card.relations).flatMap(([key, items]) =>
    items.map(item => ({ key, item, label: relationLabels[key as keyof typeof relationLabels] })))
  return <>
    <button type="button" className="wiki-bookmark" title="版本记录" aria-label="版本记录" aria-pressed={mode === 'versions'}
      onClick={() => setMode(mode === 'versions' ? 'read' : 'versions')}>
      <svg aria-hidden="true" width="24" height="26" viewBox="0 0 24 26" fill="none" stroke="currentColor" strokeWidth="1.45"
        strokeLinecap="round" strokeLinejoin="round">
        <path d="M11 23c0-6-1-13 8-17M12 14c-2-8 4-10 10-11-1 7-4 12-10 11ZM11 19C5 20 2 15 2 10c5 1 9 3 9 9Z"/>
      </svg>
      <span>v{card.currentVersionNo}</span>
    </button>
    <div className="wrap wiki-byline">
      <span>{kinds[card.cardKind]}</span>
      {tags.map(t => <Link key={t.id} to={'/wiki?topic=' + encodeURIComponent(t.id)}># {t.title}</Link>)}
      {card.needsSplit && <span className="tag">建议拆分</span>}
      <time dateTime={card.updatedAt} title={formatDate(card.updatedAt)}>{card.updatedAt.slice(0, 10)}</time>
    </div>
    {mode === 'read' ? <div className="wrap wiki-actions">
      <button className="btn compact dark" onClick={practice}>
        <Icon name="wiki"/>{card.questionCount ? `开始练习 · ${card.questionCount}` : '关联练习'}
      </button>
      <Link className="btn compact" to={'/chat?q=' + encodeURIComponent(`请基于知识卡《${card.title}》举一个实际应用的例子。`)}>
        <Icon name="chat"/>继续追问
      </Link>
      <button className="text-btn" onClick={() => setMode('edit')}>编辑知识卡</button>
    </div> : <button className="btn compact self-start" onClick={() => setMode('read')}>← 返回正文</button>}
    {mode === 'organize' ? <Reorganize api={api} token={token} card={card} saved={finish}/>
      : mode === 'versions' ? <Versions api={api} token={token} card={card} saved={finish}/> : <>
        <div className="wiki-prose">
          <MarkdownPreview api={api} token={token} markdown={card.bodyMarkdown}/>
        </div>
        {card.personalNote && <div className="notice wiki-note-box"><h3>我的笔记</h3><p className="wiki-note">{card.personalNote}</p></div>}
        {!!card.sourceRefs.length && <h3>来源与导读</h3>}
        {card.sourceRefs.map((ref, i) => <div className="unit wiki-source" key={ref.sourceId ?? ref.title + i}>
          {ref.sourceId ? <Link className="text-btn" to={'/sources?source=' + encodeURIComponent(ref.sourceId)}>
            {ref.title} · 回看导读和原文 ↗
          </Link> : <strong>{ref.title}</strong>}
          {ref.excerpt && <p className="small muted">{ref.excerpt}</p>}
          {ref.url && /^https?:\/\//i.test(ref.url) && <a className="text-btn" href={ref.url} target="_blank" rel="noreferrer">访问原链接 ↗</a>}
        </div>)}
        {!!related.length && <h3>相关知识</h3>}
        {related.map(({ key, item, label }) => <Link key={key + item.cardId} className="list-button" to={cardUrl(item.cardId)}>
          <span className="tag">{label}</span>{item.title}<span className="small muted">{item.reason}</span></Link>)}
        <hr/>
        <div className="wrap wiki-footer">
          <Link className="text-btn" to={'/map?node=' + encodeURIComponent(card.id)}><Icon name="map"/>在地图中探索</Link>
          <button className="text-btn" onClick={() => setMode('organize')}>合并或拆分</button>
          <button className="text-btn error-text" disabled={busy} onClick={() => void run(async () => {
            const impact = await api.wikiCardDeleteImpact(token, card.id)
            const message = `删除《${card.title}》？关联 ${impact.questionCount} 道题、${impact.attemptCount} 次练习、` +
            `${impact.wrongBookCount} 条错题和 ${impact.edgeCount} 条知识关系。删除后无法撤销。`
            if (window.confirm(message)) {
              await api.deleteWikiCard(token, card.id)
              deleted()
            }
          })}>删除知识卡</button>
        </div>
        {failure}
      </>}
  </>
}

export function KnowledgeCard({ api, token, id, topics, onChange, deleted }: LibraryAccess & {
  id: WikiCardDetail['id']
  topics: WikiTopic[]
  onChange: () => void
  deleted: () => void
}) {
  const [params, setParams] = useSearchParams()
  const state: unknown = useLocation().state
  const [mode, setMode] = useState<CardMode>('read')
  const detail = useReading(id, () => api.getWikiCard(token, id))
  const [updated, setUpdated] = useState<WikiCardDetail>()
  const card = updated ?? detail.data
  if (!card) return <section className="glass"><ReadingStatus state={detail}/></section>
  const practice = params.get('face') === 'practice' || (params.get('tab') === 'todos' && !params.has('face'))
  function selectFace(face: string) {
    setMode('read')
    const next = new URLSearchParams(params)
    next.set('card', id)
    if (face === 'practice') next.set('face', face)
    else if (params.get('tab') === 'todos') next.set('face', 'body')
    else next.delete('face')
    void setParams(next, { replace: true, state })
  }
  const pages: [StackPage, StackPage] = [
    {
      id: 'body', label: '知识正文', title: card.title, eyebrow: 'KNOWLEDGE  /  知识卡', faceClass: 'reading-face wiki-paper',
      content: <Body mode={mode} setMode={setMode} practice={() => selectFace('practice')}
        api={api} token={token} card={card} topics={topics} deleted={deleted} saved={(value) => {
          setUpdated(value)
          onChange()
        }}/>,
    },
    {
      id: 'practice', label: '关联练习', title: card.title, eyebrow: 'PRACTICE  /  关联练习', faceClass: 'reading-face wiki-paper wiki-practice',
      content: <Practice api={api} token={token} cardId={card.id} onChange={() => {
        setUpdated(undefined)
        detail.refresh()
        onChange()
      }} back={() => selectFace('body')}/>,
    },
  ]
  return <CardStack pages={mode === 'edit' || mode === 'organize' ? [pages[0]] : pages} selected={practice ? 'practice' : 'body'} onSelect={selectFace}
    rearHint={practice ? '回看知识卡' : card.questionCount ? `${card.questionCount} 道题` : '开始练习'}/>
}

function SingleCard({ api, token, id }: LibraryAccess & { id: WikiCardDetail['id'] }) {
  const navigate = useNavigate()
  const state: unknown = useLocation().state
  const fromShelf = state && typeof state === 'object' && 'shelf' in state && state.shelf === true
  function back() {
    if (fromShelf) void navigate(-1)
    else void navigate('/wiki', { replace: true })
  }
  const topics = useReading('topics', () => api.listWikiTopics(token))
  return <div className="wiki-single stack">
    <div className="wrap"><button className="btn compact" onClick={back}>← 返回知识库</button>
      <Link className="btn compact" to="/search">搜索知识库</Link></div>
    {topics.data ? <KnowledgeCard api={api} token={token} id={id} topics={topics.data}
      onChange={topics.refresh} deleted={back}/> : <ReadingStatus state={topics}/>}
  </div>
}

export function WikiCardPage({ api, session }: WikiProps) {
  const route = useParams<'id'>()
  const id = WikiCardIdSchema.safeParse(route.id)
  if (!session) return <LoginPrompt/>
  if (!id.success) return <div role="alert" className="glass error-text">无效的知识卡链接</div>
  return <SingleCard api={api} token={session.accessToken} id={id.data} key={session.user.userId + id.data}/>
}
