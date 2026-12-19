import { useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { buildTopicTree } from '@zhizhi/client-core'
import { Icon } from './components/ui/index.tsx'
import { MeadowHero } from './Meadow.tsx'
import { Pages } from './pages/WikiShelf.tsx'
import { WrongBook } from './pages/WikiPractice.tsx'
import { cardUrl, LibraryTabs, LoginPrompt, ReadingStatus, useReading, type LibraryAccess, type WikiProps } from './pages/WikiShared.tsx'
import './search.css'

export function WrongBookPage({ api, session }: WikiProps) {
  return session ? <>
    <MeadowHero variant="wiki" title="错题本"/>
    <section className="meadow-wrap">
      <LibraryTabs active="错题本"/>
      <WrongBook api={api} token={session.accessToken} key={session.user.userId}/>
    </section>
  </> : <LoginPrompt/>
}

function Snippet({ text, query, title }: { text: string, query: string, title: string }) {
  const content = text.replace(/(^|\s)#{1,6}\s+/gu, '$1').replaceAll('**', '').replaceAll('`', '').trim()
  const excerpt = content.startsWith(title + ' ') ? content.slice(title.length).trim() : content
  if (!excerpt || excerpt === title) return null
  const start = excerpt.toLocaleLowerCase().indexOf(query.toLocaleLowerCase())
  if (start < 0) return <span>{excerpt}</span>
  const end = start + query.length
  return <span>{start > 16 && '…'}{excerpt.slice(Math.max(0, start - 16), start)}
    <mark>{excerpt.slice(start, end)}</mark>{excerpt.slice(end)}</span>
}

type Matches = LibraryAccess & { query: string, expanded: boolean }

function ResultHeading({ query, sources, total, more }: {
  query: string, sources: boolean, total: number, more: boolean
}) {
  const to = query
    ? '/search?' + new URLSearchParams({ q: query, scope: sources ? 'sources' : 'cards' }).toString()
    : sources ? '/sources' : '/wiki'
  return <header>
    <h2><Icon name={sources ? 'sources' : 'wiki'}/>
      {sources ? query ? '知识来源' : '最近收集' : query ? '知识卡' : '最近更新'}
      {query && <small>{total}</small>}
    </h2>
    {more && <Link to={to}>查看全部<Icon name="arrow"/></Link>}
  </header>
}

function SourceMatches({ api, token, query, expanded }: Matches) {
  const [params, setParams] = useSearchParams()
  const page = expanded ? Math.max(1, Number.parseInt(params.get('page') ?? '1', 10) || 1) : 1
  const pageSize = expanded ? 24 : 3
  const sources = useReading(JSON.stringify([query, page, pageSize]), () =>
    api.listSourceSummaries(token, { ...(query ? { q: query } : {}), page, pageSize }))
  if (!sources.data) return <ReadingStatus state={sources}/>
  const { total, sources: hits } = sources.data
  return <section className="find-group">
    <ResultHeading query={query} sources total={total} more={!expanded && total > hits.length}/>
    {hits.map(source => <Link className="find-item" key={source.id} to={'/sources?source=' + encodeURIComponent(source.id)}>
      <strong>{source.title}</strong>
      {query && <Snippet text={source.summary} title={source.title} query={query}/>}
      <Icon name="arrow"/>
    </Link>)}
    {!hits.length && <p>{query ? '没有匹配的来源' : '还没有来源'}{!query && <Link to="/">去收集</Link>}</p>}
    {expanded && <Pages current={page} total={Math.ceil(total / pageSize)} jump={(value) => {
      void setParams({ scope: 'sources', q: query, page: String(value) })
      window.scrollTo(0, 0)
    }}/>}
  </section>
}

function CardMatches({ api, token, query, expanded }: Matches) {
  const result = useReading(query, async () => {
    if (query) return api.searchWiki(token, query)
    const cards = await api.listWikiCards(token)
    const hits = [...cards].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 3).map(card => ({ card, snippet: '' }))
    return { total: cards.length, hits }
  })
  if (!result.data) return <ReadingStatus state={result}/>
  const { total, hits } = result.data
  return <section className="find-group">
    <ResultHeading query={query} sources={false} total={total} more={!expanded && total > 3}/>
    {(expanded ? hits : hits.slice(0, 3)).map(({ card, snippet }) =>
      <Link key={card.id} className="find-item" to={cardUrl(card.id)}>
        <strong>{card.title}</strong>
        {query && <Snippet text={snippet || card.summary} title={card.title} query={query}/>}
        <Icon name="arrow"/>
      </Link>)}
    {!hits.length && <p>{query ? '没有匹配的知识卡' : '还没有知识卡'}{!query && <Link to="/sources">去选卡</Link>}</p>}
    {expanded && total > hits.length && <p>已显示前 {hits.length} 张，试试更具体的关键词</p>}
  </section>
}

function TopicMatches({ api, token, query }: LibraryAccess & { query: string }) {
  const topics = useReading('topics', () => api.listWikiTopics(token))
  if (!topics.data) return topics.error ? <ReadingStatus state={topics}/> : null
  const { paths } = buildTopicTree(topics.data)
  const matched = topics.data.filter(t => (paths.get(t.id) + ' ' + t.guideMarkdown).toLocaleLowerCase().includes(query.toLocaleLowerCase()))
  if (!matched.length) return null
  return <div className="wrap wiki-hits" aria-label="主题">
    {(query ? matched : matched.slice(0, 5)).map(t => <Link className="tag" key={t.id} to={'/wiki?topic=' + encodeURIComponent(t.id)}>
      # {paths.get(t.id)} · {t.cardCount} 张</Link>)}
  </div>
}

function Search({ api, token }: LibraryAccess) {
  const [params, setParams] = useSearchParams()
  const query = params.get('q')?.trim() ?? ''
  const [input, setInput] = useState(query)
  const field = useRef<HTMLInputElement>(null)
  const selected = params.get('scope')
  const scope = query && (selected === 'sources' || selected === 'cards') ? selected : 'all'
  const matches = { api, token, query, expanded: scope !== 'all' }
  function show(value: string, filter: string) {
    const q = value.trim()
    void setParams(q ? { q, ...(filter !== 'all' ? { scope: filter } : {}) } : {})
    window.scrollTo(0, 0)
  }
  return <>
    <MeadowHero variant="search" title="全局搜索">
      <form className="wiki-query" role="search" onSubmit={(event) => {
        event.preventDefault()
        field.current?.blur()
        show(input, scope)
      }}>
        <Icon name="search"/>
        <input ref={field} type="search" autoFocus={!query} aria-label="全局搜索" enterKeyHint="search"
          placeholder={scope === 'sources' ? '搜导读或原文' : scope === 'cards' ? '搜卡片或主题' : '搜卡片、主题或来源'}
          value={input} onChange={event => setInput(event.target.value)}/>
        {(input || query) && <button type="button" className="find-clear" aria-label="清空搜索" onClick={() => {
          setInput('')
          if (query) show('', 'all')
          field.current?.focus()
        }}><Icon name="close"/></button>}
        <button className="btn dark" type="submit">搜索</button>
      </form>
    </MeadowHero>
    <section className="meadow-wrap wiki-search">
      {query && <nav className="tabs" aria-label="搜索范围">
        {([['all', '全部'], ['cards', '知识卡'], ['sources', '来源']] as const).map(([key, label]) =>
          <button key={key} className="tab" aria-pressed={scope === key} aria-current={scope === key ? 'page' : undefined}
            onClick={() => show(input, key)}>{label}</button>)}
        <Link to={'/chat?q=' + encodeURIComponent(query)}><Icon name="chat"/>追问</Link>
      </nav>}
      {scope !== 'sources' && <TopicMatches {...matches}/>}
      <div className="find-grid" aria-live="polite">
        {scope !== 'sources' && <CardMatches {...matches}/>}
        {scope !== 'cards' && <SourceMatches {...matches}/>}
      </div>
    </section>
  </>
}

export function SearchPage({ api, session }: WikiProps) {
  const [params] = useSearchParams()
  return session ? <Search api={api} token={session.accessToken} key={JSON.stringify([session.user.userId, params.get('q')])}/> : <LoginPrompt/>
}
