import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { cardKeys, exampleCards, exampleWrongs, readyCards, topics, type ExampleCardKey } from './exampleKnowledge.ts'
import { mapItem, mapKeys, neighbors } from './mapExample.ts'
import { CardStack, type StackPage } from './CardStack.tsx'

export function HomePage() {
  const [filter, setFilter] = useState('全部')
  const metrics = [
    { label: '知识卡片', count: cardKeys.length, to: '/wiki' },
    { label: '待学知识卡', count: readyCards.length, to: '/wiki?tab=todos' },
    { label: '尚未做对', count: exampleWrongs.length, to: '/wrong-book' },
  ]
  return (
    <>
      <header className="hero">
        <div><div className="eyebrow">TODAY / 示例知识库</div><h1>让今天的实践，长出新知。</h1></div>
        <div className="metrics">{metrics.map(item => <Link key={item.to} className="metric" to={item.to}>
          <span className="metric-value">{String(item.count).padStart(2, '0')}</span><span className="metric-label">{item.label}</span>
        </Link>)}</div>
      </header>
      <div className="home-grid">
        <section className="glass stack">
          <div className="row-between"><h2>待学清单</h2><Link to="/chat" className="btn compact">AI 对话 ↗</Link></div>
          <p className="small muted">选一张知识卡开始学习。</p>
          <div className="stack grow">{readyCards.map((key, index) => {
            const card = exampleCards[key]
            return <Link key={key} className={`list-button ${index === 0 ? 'selected' : ''}`} to={`/wiki?card=${key}&face=practice`}>
              <span className="tag">{card.topics[0]}</span><h3>{card.title}</h3><span className="small muted">{card.version} · 关联练习 ↗</span>
            </Link>
          })}</div>
          <Link className="btn dark" to="/wiki?tab=todos">查看全部待学 →</Link>
        </section>
        <div className="home-main">
          <section className="glass stack">
            <div className="row-between"><h2>最近知识卡</h2><Link className="btn compact" to="/wiki">打开知识库 →</Link></div>
            <div className="wrap">{['全部', '出题中', '未练过', '有错题'].map(label => <button key={label} className="filter"
              aria-pressed={filter === label} onClick={() => setFilter(label)}>{label}</button>)}</div>
            <div className="stack">{cardKeys.filter(key => filter === '全部' || exampleCards[key].status === filter).map(key =>
              <Link className="knowledge-row" key={key} to={`/wiki?card=${key}`}>
                <span>{exampleCards[key].title}<small className="muted">{exampleCards[key].source}</small></span>
                <span className="tag">{exampleCards[key].status}</span>
              </Link>,
            )}</div>
          </section>
          <section className="glass stack">
            <div className="wrap"><h2>下一步值得学</h2><span className="tag">知识雷达</span></div>
            <h3>任务取消与错误传播，边界有什么不同？</h3>
            <div className="wrap"><p className="small muted">从异步任务的错误边界，探索相邻的取消机制。</p>
              <Link className="btn green" to="/map?node=gap">查看推荐 ↗</Link></div>
          </section>
        </div>
      </div>
    </>
  )
}

function LibraryTabs({ active }: { active: string }) {
  return <nav className="tabs" aria-label="知识库分类">
    {([
      ['全部知识卡', '/wiki'], ['待学', '/wiki?tab=todos'], ['错题本', '/wrong-book'],
    ] as const).map(([label, to]) => <Link key={to} to={to} className="tab" aria-current={active === label ? 'page' : undefined}>{label}</Link>)}
  </nav>
}

function KnowledgeCard({ cardKey }: { cardKey: ExampleCardKey }) {
  const [params, setParams] = useSearchParams()
  const card = exampleCards[cardKey]
  const back = Boolean(card.practice) && params.get('face') === 'practice'
  function selectFace(face: string) {
    const next = new URLSearchParams(params)
    next.set('card', cardKey)
    if (face === 'practice') next.set('face', 'practice')
    else next.delete('face')
    setParams(next, { replace: true })
  }
  const metadata = <div className="wrap">{card.topics.map(topic => <span key={topic} className="tag">{topic}</span>)}
    <span className="caption muted">{card.version}</span></div>
  const pages: [StackPage, ...StackPage[]] = [
    {
      id: 'body', label: '知识正文', title: card.title, eyebrow: 'KNOWLEDGE / 示例知识卡', faceClass: 'reading-face',
      content: <>
        {metadata}
        <p>{card.body}</p>
        <div className="unit"><span className="caption muted">知识来源</span><p className="small">{card.source}</p></div>
        <hr/><h3>相关概念</h3>
        <div className="wrap">{neighbors(cardKey).filter(node => mapItem(node.key).kind !== 'topic').map(node =>
          <Link className="filter" to={`/map?node=${node.key}`} key={node.key}>{mapItem(node.key).title} ↗</Link>,
        )}</div>
      </>,
    },
  ]
  if (card.practice) pages.push({
    id: 'practice', label: '关联练习', title: card.title, eyebrow: 'PRACTICE / 关联练习', faceClass: 'reading-face',
    content: <>{metadata}<p>{card.practice}</p></>,
  })
  return <CardStack pages={pages} selected={back ? 'practice' : 'body'} onSelect={selectFace}
    rearHint={back ? '回到知识正文' : '1 道练习'}/>
}

export function WikiPage() {
  const [params, setParams] = useSearchParams()
  const [filterText, setFilterText] = useState('')
  const topic = params.get('topic')
  const todos = params.get('tab') === 'todos'
  const list = (todos ? readyCards : cardKeys).filter((key) => {
    const card = exampleCards[key]
    const matchesText = (card.title + card.body).toLowerCase().includes(filterText.trim().toLowerCase())
    return matchesText && (!topic || card.topics.some(name => name === topic))
  })
  const selected = list.find(key => key === params.get('card')) ?? list[0]
  function filterBy(name: string) {
    const next = new URLSearchParams(params)
    if (name === '全部') next.delete('topic')
    else next.set('topic', name)
    next.delete('card')
    next.delete('face')
    setParams(next)
  }
  return <>
    <LibraryTabs active={todos ? '待学' : '全部知识卡'}/>
    <div className="workspace-grid">
      <aside className="glass stack">
        <div className="row-between"><h2>{todos ? '待学清单' : '知识目录'}</h2><span className="caption muted">示例 · {list.length} 张</span></div>
        <input className="input" aria-label="在知识库中查找" placeholder="搜索标题或正文…" value={filterText} onChange={e => setFilterText(e.target.value)}/>
        <div className="wrap">{['全部', ...topics].map(name => <button className="filter" key={name}
          aria-pressed={(topic ?? '全部') === name} onClick={() => filterBy(name)}>{name}</button>)}</div>
        <div className="stack directory">{list.map(key => <button className={`list-button ${key === selected ? 'selected' : ''}`} key={key}
          aria-pressed={selected === key} onClick={() => {
            const next = new URLSearchParams(params)
            next.set('card', key)
            next.delete('face')
            setParams(next)
          }}>
          {exampleCards[key].title}<span className="caption muted">{exampleCards[key].topics.join(' · ')} · {exampleCards[key].version}</span>
        </button>)}</div>
        <Link className="btn" to="/map">在知识地图中探索 ↗</Link>
      </aside>
      {selected
        ? <KnowledgeCard key={selected} cardKey={selected}/>
        : <section className="glass empty"><h2>没有匹配的知识卡</h2><p>试试其他关键词或主题。</p></section>}
    </div>
  </>
}

export function SearchPage() {
  const [params, setParams] = useSearchParams()
  const query = params.get('q') ?? ''
  const needle = query.trim().toLowerCase()
  const hits = mapKeys.filter((key) => {
    const node = mapItem(key)
    return (node.title + node.description + (node.card ? exampleCards[node.card].title : '')).toLowerCase().includes(needle)
  })
  return <section className="glass stack search-panel">
    <div className="row-between"><h1>全局搜索</h1><span className="tag">示例知识库</span></div>
    <input className="input" type="search" autoFocus aria-label="搜索知识库" placeholder="搜索知识卡、主题或相关概念…"
      value={query} onChange={e => setParams(e.target.value ? { q: e.target.value } : {}, { replace: true })}/>
    <span className="caption muted">{hits.length} 个结果</span>
    {hits.map((key) => {
      const node = mapItem(key)
      return <Link key={key} className="list-button" to={node.card ? `/wiki?card=${node.card}` : `/map?node=${key}`}>
        {node.title}<span className="small muted">{node.description}</span>
      </Link>
    })}
    {!hits.length && <p className="empty">没有匹配的结果，试试其他关键词。</p>}
  </section>
}

export function WrongBookPage() {
  const [selected, setSelected] = useState<(typeof exampleWrongs)[number]>(exampleWrongs[0])
  return <>
    <LibraryTabs active="错题本"/>
    <div className="workspace-grid">
      <section className="glass stack">
        <div className="row-between"><h2>未做对</h2><span className="caption muted">示例 · {exampleWrongs.length} 题</span></div>
        {exampleWrongs.map(wrong => <button className={`list-button ${wrong === selected ? 'selected' : ''}`}
          key={wrong.card} aria-pressed={wrong === selected} onClick={() => setSelected(wrong)}>
          {wrong.title}<span className="caption muted">{wrong.dimension} · 错 {wrong.count} 次</span>
        </button>)}
      </section>
      <article className="glass stack reading-face">
        <span className="eyebrow">REVIEW / 错题回顾</span><h1>{selected.title}</h1>
        <p>{exampleCards[selected.card].practice}</p><hr/><h3>知识回顾</h3><p>{exampleCards[selected.card].body}</p>
        <Link className="btn dark self-start" to={`/wiki?card=${selected.card}`}>打开关联知识卡 →</Link>
      </article>
    </div>
  </>
}
