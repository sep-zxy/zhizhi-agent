import { useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { buildTopicTree, cardTopicChanges } from '@zhizhi/client-core'
import {
  WIKI_CARD_HARD_MAX_CHARS,
  WIKI_SUMMARY_MAX_CHARS,
  WikiCardIdSchema,
  type WikiCardDetail,
  type WikiTopic,
} from '@zhizhi/contracts'
import { Icon } from '../components/ui/index.tsx'
import { MarkdownPreview } from '../components/business/MarkdownPreview.tsx'
import { MeadowHero } from '../Meadow.tsx'
import { CardStack, type StackPage } from '../CardStack.tsx'
import { formatDate } from '../format.ts'
import { Reorganize } from './WikiReorganize.tsx'
import { Practice } from './WikiPractice.tsx'
import { WikiConfirm, cardUrl, LoginPrompt, ReadingStatus, useAction, useReading, type LibraryAccess, type WikiProps } from './WikiShared.tsx'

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
  const [originalTopics] = useState(card.topicIds)
  const [topicIds, setTopics] = useState(originalTopics)
  const tree = buildTopicTree(topics)
  const { run, busy, failure } = useAction()
  return <form className="stack wiki-editor" onSubmit={(event) => {
    event.preventDefault()
    void run(async () => {
      saved(await api.updateWikiCard(token, card.id, {
        title: title.trim(), bodyMarkdown: body.trim(), cardKind, personalNote: personalNote.trim() || null,
        ...cardTopicChanges(originalTopics, topicIds),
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
        {tree.entries.map(([id, name]) => <button type="button" key={id} className="filter"
          aria-pressed={topicIds.includes(id)}
          onClick={() => setTopics(list => list.includes(id) ? list.filter(t => t !== id) : [...list, id])}>{name}</button>)}
        <span className="small muted">{topics.length ? 'AI 会保留你手动添加或移除的决定。' : '可在知识库的「整理」页让 AI 创建主题。'}</span>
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
    <p className="muted small">{kinds[card.cardKind]} · 更新于 {formatDate(card.updatedAt)}</p>
    {failure}
    {versions.data ? versions.data.map(version => <details className="wiki-version" key={version.id}>
      <summary>v{version.versionNo} · {formatDate(version.createdAt)} · {version.title}</summary>
      <div className="stack">
        {version.changeSummary && <p className="small muted">{version.changeSummary}</p>}
        <MarkdownPreview api={api} token={token} markdown={version.bodyMarkdown}/>
        {version.versionNo !== card.currentVersionNo && <WikiConfirm label="恢复此版本" busy={busy} danger={false}
          message={`确认恢复 v${version.versionNo} 的内容？`} confirm={() => void run(async () => {
            saved(await api.rollbackWikiCard(token, card.id, version.versionNo))
          })}/>}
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
    {mode === 'read' ? <div className="wrap wiki-actions">
      <button className="btn compact dark" onClick={practice}>
        <Icon name="wiki"/>{card.questionCount ? '开始练习' : '出题练习'}
      </button>
      <Link className="btn compact" to={'/chat?q=' + encodeURIComponent(`请基于知识卡《${card.title}》举一个实际应用的例子。`)}>
        <Icon name="chat"/>继续追问
      </Link>
      <button className="text-btn" onClick={() => setMode('edit')} aria-label="编辑知识卡">编辑</button>
    </div> : <button className="btn compact self-start" onClick={() => setMode('read')}>← 返回正文</button>}
    {mode === 'organize' ? <Reorganize api={api} token={token} card={card} saved={finish}/>
      : mode === 'versions' ? <Versions api={api} token={token} card={card} saved={finish}/> : <>
        <div className="wiki-prose">
          <MarkdownPreview api={api} token={token} markdown={card.bodyMarkdown}/>
        </div>
        {card.personalNote && <div className="notice wiki-note-box"><h3>我的笔记</h3><p className="wiki-note">{card.personalNote}</p></div>}
        {!!card.sourceRefs.length && <details className="wiki-links">
          <summary>来源与导读 <small>{card.sourceRefs.length}</small></summary>
          {card.sourceRefs.map((ref, i) => <div className="wiki-source" key={ref.sourceId ?? ref.title + i}>
            {ref.sourceId ? <Link className="text-btn" to={'/sources?source=' + encodeURIComponent(ref.sourceId)}>
              {ref.title} ↗
            </Link> : <strong>{ref.title}</strong>}
            {ref.excerpt && <p className="small muted">{ref.excerpt}</p>}
            {ref.url && /^https?:\/\//i.test(ref.url) && <a className="text-btn" href={ref.url} target="_blank" rel="noreferrer">访问原链接 ↗</a>}
          </div>)}
        </details>}
        {!!related.length && <details className="wiki-links">
          <summary>相关知识 <small>{related.length}</small></summary>
          {related.map(({ key, item, label }) => <Link key={key + item.cardId} className="wiki-related" to={cardUrl(item.cardId)}>
            <strong>{item.title} ↗</strong><span>{label} · {item.reason}</span>
          </Link>)}
        </details>}
        <details className="wiki-links">
          <summary>卡片管理</summary>
          <div className="wrap wiki-footer">
            <Link className="text-btn" to={'/map?node=' + encodeURIComponent(card.id)}><Icon name="map"/>在地图中探索</Link>
            <button className="text-btn" onClick={() => { setMode('organize'); window.scrollTo(0, 0) }}>合并或拆分</button>
            <WikiConfirm label="删除知识卡" busy={busy} message={async () => {
              const impact = await api.wikiCardDeleteImpact(token, card.id)
              return `删除《${card.title}》？关联 ${impact.questionCount} 道题、${impact.attemptCount} 次练习、` +
                `${impact.wrongBookCount} 条错题和 ${impact.edgeCount} 条知识关系。删除后无法撤销。`
            }} confirm={() => void run(async () => {
              await api.deleteWikiCard(token, card.id)
              deleted()
            })}/>
          </div>
          {failure}
        </details>
      </>}
  </>
}

function KnowledgeCard({ api, token, id, topics, onChange, deleted, back }: LibraryAccess & {
  id: WikiCardDetail['id']
  back: () => void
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
      id: 'body', label: '知识正文', title: '知识正文', eyebrow: '', faceClass: 'reading-face wiki-paper',
      content: <Body mode={mode} setMode={setMode} practice={() => selectFace('practice')}
        api={api} token={token} card={card} topics={topics} deleted={deleted} saved={(value) => {
          setUpdated(value)
          onChange()
        }}/>,
    },
    {
      id: 'practice', label: '关联练习', title: '关联练习', eyebrow: '', faceClass: 'reading-face wiki-paper wiki-practice',
      content: <Practice api={api} token={token} cardId={card.id} onChange={() => {
        setUpdated(undefined)
        detail.refresh()
        onChange()
      }} back={() => selectFace('body')}/>,
    },
  ]
  const tags = buildTopicTree(topics).entries.filter(([topicId]) => card.topicIds.includes(topicId))
  return <>
    <MeadowHero variant="read" title={card.title}
      actions={<div className="wiki-reader-links">
        <button onClick={back}>← 知识库</button>
        <Link to="/search" aria-label="搜索知识库"><Icon name="search"/></Link>
      </div>}
      meta={<div className="wiki-byline">
        {!tags.length && <span>{kinds[card.cardKind]}</span>}
        {tags.map(([topicId, path]) => <Link key={topicId} to={'/wiki?topic=' + encodeURIComponent(topicId)}>{path}</Link>)}
        {card.needsSplit && <span className="tag">建议拆分</span>}
        {!tags.length && <time dateTime={card.updatedAt} title={formatDate(card.updatedAt)}>{card.updatedAt.slice(0, 10)}</time>}
      </div>}/>
    <div className="wiki-single">
      <CardStack pages={mode === 'edit' || mode === 'organize' ? [pages[0]] : pages} selected={practice ? 'practice' : 'body'}
        onSelect={selectFace} rearHint={practice ? '回看知识卡' : card.questionCount ? `${card.questionCount} 道题` : '开始练习'}/>
    </div>
  </>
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
  return topics.data ? <KnowledgeCard api={api} token={token} id={id} topics={topics.data}
    back={back} onChange={topics.refresh} deleted={back}/> : <ReadingStatus state={topics}/>
}

export function WikiCardPage({ api, session }: WikiProps) {
  const route = useParams<'id'>()
  const id = WikiCardIdSchema.safeParse(route.id)
  if (!session) return <LoginPrompt/>
  if (!id.success) return <div role="alert" className="glass error-text">无效的知识卡链接</div>
  return <SingleCard api={api} token={session.accessToken} id={id.data} key={session.user.userId + id.data}/>
}
