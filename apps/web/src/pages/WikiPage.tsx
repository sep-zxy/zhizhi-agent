import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import type { WikiCardSummary, WikiTopic } from '@zhizhi/contracts'
import { KnowledgeCard } from './WikiCardPage.tsx'
import { PracticeHistory } from './WikiPractice.tsx'
import { cardUrl, LibraryTabs, LoginPrompt, ReadingStatus, useAction, useReading, type LibraryAccess, type WikiProps } from './WikiShared.tsx'
import { Icon } from '../components/ui/index.tsx'
import { MarkdownPreview } from '../components/business/MarkdownPreview.tsx'

function TopicEditor({ api, token, topics, topic, done }: LibraryAccess & {
  topics: WikiTopic[]
  topic: WikiTopic | undefined
  done: (topic?: WikiTopic) => void
}) {
  const [title, setTitle] = useState(topic?.title ?? '')
  const [guide, setGuide] = useState(topic?.guideMarkdown ?? '')
  const [parent, setParent] = useState<string>(topic?.parentTopicId ?? '')
  const { busy, run, failure } = useAction()
  return <form className="stack wiki-editor unit" onSubmit={(event) => {
    event.preventDefault()
    void run(async () => {
      done(await api.saveWikiTopic(token, {
        title, guideMarkdown: guide, parentTopicId: topics.find(t => t.id === parent)?.id ?? null,
      }, topic?.id))
    })
  }}>
    <label>主题名称<input className="input" required value={title} onChange={e => setTitle(e.target.value)}/></label>
    <label>上级主题<select className="input" value={parent} onChange={e => setParent(e.target.value)}>
      <option value="">无</option>
      {topics.filter(t => t.id !== topic?.id).map(t => <option value={t.id} key={t.id}>{t.title}</option>)}
    </select></label>
    <label>主题导读<textarea className="input" rows={3} value={guide} onChange={e => setGuide(e.target.value)}/></label>
    {failure}
    <div className="wrap">
      <button className="btn compact dark" type="submit" disabled={!title.trim() || busy}>保存主题</button>
      {topic && <button type="button" className="text-btn error-text" disabled={busy} onClick={() => {
        if (window.confirm(`确定删除主题“${topic.title}”？知识卡仍将保留。`)) void run(async () => {
          await api.deleteWikiTopic(token, topic.id)
          done()
        })
      }}>删除主题</button>}
    </div>
  </form>
}

function Organize({ api, token }: LibraryAccess) {
  const check = useReading('lint', () => api.lintWiki(token))
  if (!check.data) return <ReadingStatus state={check}/>
  const report = check.data
  return <section className="glass stack search-panel wiki-report">
    <div className="row-between"><h2>知识库体检</h2><button className="btn compact" onClick={check.refresh}>重新检查</button></div>
    <p className="small muted">已检查 {report.scannedCardCount} 张知识卡</p>
    <h3>内容相似 · {report.duplicatePairs.length}</h3>
    {report.duplicatePairs.map(pair => <div className="unit" key={pair.cardAId + pair.cardBId}>
      <span className="tag">相似度 {Math.round(pair.similarity * 100)}%</span>
      <Link to={cardUrl(pair.cardAId)}>{pair.cardATitle} ↗</Link>
      <Link to={cardUrl(pair.cardBId)}>{pair.cardBTitle} ↗</Link>
    </div>)}
    {([['建议拆分', report.oversizedCards], ['未关联其他卡片', report.orphanCards], ['缺少来源', report.unsourcedCards]] as const)
      .map(([name, items]) => <div className="stack" key={name}>
        <h3>{name} · {items.length}</h3>
        {items.map(item => <Link key={item.cardId} className="list-button" to={cardUrl(item.cardId)}>{item.title} ↗</Link>)}
      </div>)}
  </section>
}

function Directory({ api, token, topics, refreshTopics, todos }: LibraryAccess & {
  topics: WikiTopic[]
  refreshTopics: () => void
  todos: boolean
}) {
  const [params, setParams] = useSearchParams()
  const [editor, setEditor] = useState<'create' | 'edit'>()
  const [query, setQuery] = useState(params.get('q') ?? '')
  const topic = topics.find(t => t.id === params.get('topic'))
  const uncategorized = params.get('topic') === 'none'
  const selectedId = params.get('card')
  const cards = useReading(query.trim(), () => api.listWikiCards(token, query.trim()), query.trim() ? 250 : 0)
  const stats = useReading('stats', () => api.quizStats(token))
  const state = new Map(stats.data?.map(item => [item.cardId, item]))
  function status(card: WikiCardSummary) {
    const progress = state.get(card.id)
    if (progress?.activeWrongCount) return '有错题'
    if (!card.questionCount) return '暂无练习'
    if (!progress?.attemptedCount) return '未练过'
    return `正确率 ${Math.round(progress.accuracy * 100)}%`
  }
  const list = cards.data?.filter((card) => {
    if (topic && !card.topicIds.includes(topic.id)) return false
    if (uncategorized && card.topicIds.length) return false
    const progress = state.get(card.id)
    return !todos || (card.questionCount && progress && (!progress.attemptedCount || progress.activeWrongCount > 0))
  }) ?? []
  const selected = list.find(card => card.id === selectedId)
    ?? (todos ? cards.data?.find(card => card.id === selectedId) : undefined)
    ?? list[0]
  function filterBy(id?: string) {
    setEditor(undefined)
    void setParams({ ...(todos ? { tab: 'todos' } : {}), ...(id ? { topic: id } : {}) })
  }
  function refresh() {
    cards.refresh()
    stats.refresh()
  }
  const [expanded, setExpanded] = useState(false)
  const showList = expanded || (!selected && !selectedId)
  const heading = todos ? '待学清单' : '知识目录'
  return <div className="workspace-grid wiki-workspace">
    <aside className={`glass stack wiki-sidebar ${showList ? 'expanded' : ''}`}>
      <div className="row-between wiki-directory-title">
        <h2><Icon name="wiki"/>{heading} <span>{list.length}</span></h2>
        {selected && <button className="btn compact wiki-mobile" aria-expanded={showList} onClick={() => setExpanded(!expanded)}>
          {showList ? '收起' : '展开目录'}
        </button>}
        <button className="wiki-refresh" aria-label="刷新" title="刷新" onClick={refresh}>
          <svg aria-hidden="true" viewBox="0 0 24 24" width="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
            <path d="M20 10A8.2 8.2 0 1 0 19 16M20 4v6h-6"/>
          </svg>
        </button>
      </div>
      <div className="stack wiki-directory">
        <div className="wiki-query">
          <Icon name="search"/>
          <input type="search" aria-label="在知识库中查找" placeholder="搜索标题或正文…" value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setExpanded(true)
            }}/>
        </div>
        <div className="wrap wiki-topic-list">
          <button className="filter" aria-pressed={!topic && !uncategorized} onClick={() => filterBy()}>全部</button>
          {topics.map(t => <button className="filter" key={t.id} aria-pressed={t === topic}
            onClick={() => filterBy(t.id)}>{t.title}</button>)}
          <button className="filter" aria-pressed={uncategorized} onClick={() => filterBy('none')}>未分类</button>
          <button className="text-btn wiki-add-topic" onClick={() => setEditor(editor === 'create' ? undefined : 'create')}>
            {editor === 'create' ? '取消' : '＋ 新建主题'}</button>
          {topic && <button className="text-btn" onClick={() => setEditor(editor === 'edit' ? undefined : 'edit')}>
            {editor === 'edit' ? '取消编辑' : '编辑主题'}</button>}
        </div>
        {editor && <TopicEditor api={api} token={token} key={editor} topics={topics} topic={editor === 'edit' ? topic : undefined}
          done={(updated) => {
            refreshTopics()
            refresh()
            filterBy(updated?.id)
          }}/>}
        {topic?.guideMarkdown && <details><summary className="text-btn">查看主题导读</summary>
          <MarkdownPreview api={api} token={token} markdown={topic.guideMarkdown}/></details>}
        {(!cards.data || !stats.data) && <ReadingStatus state={!cards.data ? cards : stats}/>}
        <div className="stack directory">{list.map((card, index) =>
          <button key={card.id} className={`list-button ${selected?.id === card.id ? 'selected' : ''}`}
            aria-pressed={selected?.id === card.id} onClick={() => {
              const next = new URLSearchParams(params)
              next.set('card', card.id)
              next.delete('question')
              if (todos) next.set('face', 'practice')
              else next.delete('face')
              void setParams(next)
              setExpanded(false)
            }}>
            <span className="wiki-index" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
            <span className="wiki-entry">
              <strong>{card.title}</strong>
              <span className="caption muted">
                {card.questionCount ? `${card.questionCount} 道练习` : `第 ${card.currentVersionNo} 版`}
                {stats.data && ' · ' + status(card)}
              </span>
            </span>
          </button>)}</div>
        <div className="wrap wiki-rail-links">
          <Link to="/sources"><Icon name="plus"/>收集来源</Link>
          <Link to="/map"><Icon name="map"/>知识地图</Link>
        </div>
      </div>
    </aside>
    {selected ? <KnowledgeCard key={selected.id} id={selected.id} api={api} token={token} topics={topics} onChange={() => {
      refresh()
      refreshTopics()
    }}
    deleted={() => {
      refresh()
      filterBy(topic?.id)
    }}/> : cards.data && stats.data && <section className="glass wiki-welcome">
      <img src="/brand/avatar.svg" width="68" height="68" alt="知枝"/>
      <h2>{todos ? '暂无待学的知识卡' : query || topic || uncategorized ? '没有匹配的知识卡' : '还没有知识卡'}</h2>
      <p>{todos ? '有未练习的知识卡或未归档的错题时，会在这里显示。'
        : query ? '试试全局搜索，也能查到导读和原文。' : '在对话中分享一段材料，或从来源导读中挑选知识卡。'}</p>
      {query ? <Link className="btn dark" to={'/search?q=' + encodeURIComponent(query)}>全局搜索 →</Link>
        : <Link className="btn dark" to={todos ? '/wiki' : '/chat'}>{todos ? '返回知识卡' : '去对话'} →</Link>}
    </section>}
  </div>
}

function Library({ api, token }: LibraryAccess) {
  const [params] = useSearchParams()
  const tab = params.get('tab')
  const topics = useReading('topics', () => api.listWikiTopics(token))
  const history = useReading(tab === 'history' ? 'history' : '', async () => tab === 'history' ? api.listWikiCards(token) : [])
  return <>
    <LibraryTabs active={tab === 'todos' ? '待学' : tab === 'history' ? '练习记录' : tab === 'organize' ? '整理' : '全部知识卡'}/>
    {tab === 'history' ? <section className="glass stack search-panel wiki-report">
      {history.data ? <PracticeHistory api={api} token={token} cards={history.data}/> : <ReadingStatus state={history}/>}
    </section> : tab === 'organize' ? <Organize api={api} token={token}/>
      : topics.data ? <Directory api={api} token={token} key={tab} topics={topics.data} refreshTopics={topics.refresh} todos={tab === 'todos'}/>
        : <ReadingStatus state={topics}/>}
  </>
}

export function WikiPage({ api, session }: WikiProps) {
  return session ? <Library api={api} token={session.accessToken} key={session.user.userId}/> : <LoginPrompt/>
}
