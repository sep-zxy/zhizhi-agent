import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Icon } from './components/ui/index.tsx'
import { MeadowHero } from './Meadow.tsx'
import { Pages } from './pages/WikiShelf.tsx'
import { WrongBook } from './pages/WikiPractice.tsx'
import { cardUrl, LibraryTabs, LoginPrompt, ReadingStatus, useReading, type LibraryAccess, type WikiProps } from './pages/WikiShared.tsx'
import { formatDate } from './format.ts'

export function WrongBookPage({ api, session }: WikiProps) {
  return session ? <>
    <MeadowHero variant="wiki" title="错题本"/>
    <section className="meadow-wrap">
      <LibraryTabs active="错题本"/>
      <WrongBook api={api} token={session.accessToken} key={session.user.userId}/>
    </section>
  </> : <LoginPrompt/>
}

function SourceMatches({ api, token, query }: LibraryAccess & { query: string }) {
  const [params, setParams] = useSearchParams()
  const page = Math.max(1, Number.parseInt(params.get('page') ?? '1', 10) || 1)
  const pageSize = 24
  const sources = useReading(params.toString(), () => api.listSourceSummaries(token, { ...(query ? { q: query } : {}), page, pageSize }))
  if (!sources.data) return <ReadingStatus state={sources}/>
  const { total, sources: hits } = sources.data
  return <>
    <p className="wiki-result-label">{total} 个来源</p>
    {!hits.length && <p className="empty">{query ? '没有匹配的来源，试试其他关键词。' : '收集的内容会出现在这里。'}</p>}
    {hits.map(source => <Link className="wiki-result" key={source.id} to={'/sources?source=' + encodeURIComponent(source.id)}>
      <span className="caption">{source.summaryFrom === 'guide' ? '整篇导读' : '来源原文'} · {formatDate(source.createdAt)}</span>
      <strong>{source.title}</strong>
      <Snippet text={source.summary} query={query.toLocaleLowerCase()}/>
      <Icon name="arrow"/>
    </Link>)}
    <Pages current={page} total={Math.ceil(total / pageSize)} jump={(value) => {
      void setParams({ scope: 'sources', q: query, page: String(value) })
      window.scrollTo(0, 0)
    }}/>
  </>
}

function Snippet({ text, query }: { text: string, query?: string }) {
  const excerpt = text.replace(/^#{1,6}\s+/u, '')
  if (query) {
    const start = excerpt.toLocaleLowerCase().indexOf(query)
    const end = start + query.length
    if (start !== -1) return <span className="small muted">
      {start > 20 && '…'}{excerpt.slice(Math.max(0, start - 20), start)}<mark>{excerpt.slice(start, end)}</mark>{excerpt.slice(end)}
    </span>
  }
  const parts = excerpt.split('**')
  return <span className="small muted">{parts.map((part, index) =>
    index % 2 === 1 && index < parts.length - 1 ? <mark key={index}>{part}</mark> : part)}</span>
}

function RecentCards({ api, token }: LibraryAccess) {
  const cards = useReading('recent', () => api.listWikiCards(token))
  if (!cards.data) return <ReadingStatus state={cards}/>
  if (!cards.data.length) return <div className="wiki-quiz-empty">
    <Icon name="wiki"/><h2>从第一张卡开始</h2><Link className="text-btn" to="/sources">去来源里选卡 →</Link>
  </div>
  return <>
    <h2 className="wiki-result-label">最近更新</h2>
    {[...cards.data].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 5).map(card =>
      <Link className="wiki-result" key={card.id} to={cardUrl(card.id)}>
        <span className="caption">{formatDate(card.updatedAt)} · 第 {card.currentVersionNo} 版</span>
        <strong>{card.title}</strong>
        {card.summary && <Snippet text={card.summary}/>}
        <Icon name="arrow"/>
      </Link>)}
  </>
}

function Search({ api, token }: LibraryAccess) {
  const [params, setParams] = useSearchParams()
  const query = params.get('q')?.trim() ?? ''
  const [input, setInput] = useState(query)
  const sources = params.get('scope') === 'sources'
  const result = useReading(sources ? '' : query, async () => !sources && query ? api.searchWiki(token, query) : null)
  const topics = useReading('topics', () => api.listWikiTopics(token))
  const matched = topics.data?.filter(t => (t.title + t.guideMarkdown).toLocaleLowerCase().includes(query.toLocaleLowerCase()))
  return <>
    <MeadowHero variant="search" title="全局搜索">
      <form className="wiki-query" onSubmit={(event) => {
        event.preventDefault()
        void setParams({ q: input.trim(), ...(sources ? { scope: 'sources' } : {}) })
      }}>
        <Icon name="search"/>
        <input type="search" autoFocus={!query} aria-label={sources ? '搜索来源与原文' : '搜索知识库'} placeholder={sources ? '搜导读或原文' : '搜卡片或主题'}
          value={input} onChange={event => setInput(event.target.value)}/>
        <button className="btn dark" type="submit">搜索</button>
      </form>
    </MeadowHero>
    <section className="meadow-wrap stack wiki-search">
      <div className="wrap wiki-scopes">
        {!query && <Link className="text-btn" to="/wiki"><Icon name="wiki"/>知识库</Link>}
        <button className="filter" aria-pressed={!sources} onClick={() => void setParams({ q: input.trim() })}>知识卡与主题</button>
        <button className="filter" aria-pressed={sources} onClick={() => void setParams({ q: input.trim(), scope: 'sources' })}>来源与原文</button>
        {query && <Link className="text-btn" to={'/chat?q=' + encodeURIComponent(query)}><Icon name="chat"/>继续追问</Link>}
      </div>
      {sources ? <SourceMatches api={api} token={token} query={query}/> : <>
        {!topics.data && <ReadingStatus state={topics}/>}
        {!!matched?.length && <div className="wrap wiki-hits">{matched.map(t => <Link className="tag" key={t.id} to={'/wiki?topic=' + encodeURIComponent(t.id)}>
          # {t.title} · {t.cardCount}</Link>)}</div>}
        {!query ? <RecentCards api={api} token={token}/> : !result.data ? <ReadingStatus state={result}/> : <>
          <p className="wiki-result-label">{result.data.total} 张匹配卡片{result.data.total > result.data.hits.length && ' · 显示前 50 张'}</p>
          {result.data.hits.map(({ card, snippet, matchedBy }) => <Link key={card.id} className="wiki-result" to={cardUrl(card.id)}>
            <span className="caption">{matchedBy.map(m => ({ keyword: '关键词', topic: '主题', vector: '语义' })[m]).join(' · ')}</span>
            <strong>{card.title}</strong><Snippet text={snippet || card.summary}/><Icon name="arrow"/>
          </Link>)}
          {!result.data.hits.length && <p className="empty">试试更短的关键词，或切换到来源与原文。</p>}
        </>}
      </>}
    </section>
  </>
}

export function SearchPage({ api, session }: WikiProps) {
  const [params] = useSearchParams()
  return session ? <Search api={api} token={session.accessToken} key={session.user.userId + params.toString()}/> : <LoginPrompt/>
}
