import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { WrongBook } from './pages/WikiPractice.tsx'
import { cardUrl, LibraryTabs, LoginPrompt, ReadingStatus, useReading, type LibraryAccess, type WikiProps } from './pages/WikiShared.tsx'
import { formatDate } from './format.ts'

export function WrongBookPage({ api, session }: WikiProps) {
  return session ? <>
    <LibraryTabs active="错题本"/>
    <WrongBook api={api} token={session.accessToken} key={session.user.userId}/>
  </> : <LoginPrompt/>
}

function SourceMatches({ api, token, query }: LibraryAccess & { query: string }) {
  const sources = useReading('sources', () => api.listSources(token))
  if (!sources.data) return <ReadingStatus state={sources}/>
  const needle = query.toLocaleLowerCase()
  const hits = sources.data.filter(s => [s.title, s.frontmatterJson.readingGuide, s.standardMarkdown]
    .some(value => value?.toLocaleLowerCase().includes(needle)))
  return <>
    <p className="caption muted">{hits.length} 个来源</p>
    {hits.map(source => <Link className="list-button" key={source.id} to={'/sources?source=' + encodeURIComponent(source.id)}>
      {source.title}<span className="small muted">回看导读与原文 · {formatDate(source.createdAt)}</span>
    </Link>)}
  </>
}

function Snippet({ text }: { text: string }) {
  const parts = text.replace(/^#{1,6}\s+/u, '').split('**')
  return <span className="small muted">{parts.map((part, index) =>
    index % 2 === 1 && index < parts.length - 1 ? <mark key={index}>{part}</mark> : part)}</span>
}

function Search({ api, token }: LibraryAccess) {
  const [params, setParams] = useSearchParams()
  const query = params.get('q')?.trim() ?? ''
  const [input, setInput] = useState(query)
  const sources = params.get('scope') === 'sources'
  const result = useReading(sources ? '' : query, async () => !sources && query ? api.searchWiki(token, query) : null)
  const topics = useReading('topics', () => api.listWikiTopics(token))
  const matched = topics.data?.filter(t => (t.title + t.guideMarkdown).toLocaleLowerCase().includes(query.toLocaleLowerCase()))
  return <section className="glass stack search-panel wiki-search">
    <div className="row-between"><h1>全局搜索</h1><Link className="btn compact" to="/wiki">知识库 ↗</Link></div>
    <form className="row-between" onSubmit={(event) => {
      event.preventDefault()
      void setParams({ q: input.trim(), ...(sources ? { scope: 'sources' } : {}) })
    }}>
      <input className="input" type="search" autoFocus aria-label="搜索知识库" placeholder={sources ? '查找来源、导读或原文…' : '搜索知识卡、主题或概念…'}
        value={input} onChange={event => setInput(event.target.value)}/>
      <button className="btn dark" type="submit">搜索</button>
    </form>
    <div className="wrap">
      <button className="filter" aria-pressed={!sources} onClick={() => void setParams({ q: input.trim() })}>知识卡与主题</button>
      <button className="filter" aria-pressed={sources} onClick={() => void setParams({ q: input.trim(), scope: 'sources' })}>来源与原文</button>
    </div>
    {sources ? <SourceMatches api={api} token={token} query={query}/> : <>
      {!topics.data && <ReadingStatus state={topics}/>}
      <div className="wrap">{matched?.map(t => <Link className="tag" key={t.id} to={'/wiki?topic=' + encodeURIComponent(t.id)}>
        {t.title} · {t.cardCount}</Link>)}</div>
      {!query ? <p className="empty">输入关键词检索，也可以点选主题浏览。</p> : !result.data ? <ReadingStatus state={result}/> : <>
        <p className="caption muted">{result.data.total} 张匹配卡片{result.data.total > result.data.hits.length && ' · 显示前 50 张'}</p>
        {result.data.hits.map(({ card, snippet, matchedBy }) => <Link key={card.id} className="list-button" to={cardUrl(card.id)}>
          <span className="tag">{matchedBy.map(m => ({ keyword: '关键词', topic: '主题', vector: '语义' })[m]).join(' · ')}</span>
          <strong>{card.title}</strong><Snippet text={snippet || card.summary}/>
        </Link>)}
        {!result.data.hits.length && <p className="empty">试试更短的关键词，或切换到来源与原文。</p>}
      </>}
    </>}
    {query && <Link className="btn green self-start" to={'/chat?q=' + encodeURIComponent(query)}>带着问题去对话 →</Link>}
  </section>
}

export function SearchPage({ api, session }: WikiProps) {
  const [params] = useSearchParams()
  return session ? <Search api={api} token={session.accessToken} key={session.user.userId + params.toString()}/> : <LoginPrompt/>
}
