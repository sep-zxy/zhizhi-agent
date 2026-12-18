import { useLayoutEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import type { WikiCardDetail, WikiCardSummary, WikiTopic } from '@zhizhi/contracts'
import { cardUrl, LoginPrompt, ReadingStatus, useReading, type LibraryAccess, type WikiProps } from './pages/WikiShared.tsx'

const origin = { x: 0, y: 0 }
const pageSize = 8
const relationLabels = {
  prerequisites: '前置知识', followups: '延伸阅读', appliesTo: '应用于', appliedBy: '相关应用',
  contrasts: '对照', supplements: '补充',
} satisfies Record<keyof WikiCardDetail['relations'], string>

interface MapNode {
  id: WikiTopic['id'] | WikiCardSummary['id']
  title: string
  kind: 'topic' | 'card'
  caption: string
}

interface Library {
  cards: WikiCardSummary[]
  topics: WikiTopic[]
}

function topicNode(topic: WikiTopic, label: string): MapNode {
  return { id: topic.id, title: topic.title, kind: 'topic', caption: `${label} · ${topic.cardCount} 张` }
}

function cardNode(card: WikiCardSummary, caption: string): MapNode {
  return { id: card.id, title: card.title, kind: 'card', caption }
}

function adjacentNodes(library: Library, topic: WikiTopic | undefined, card: WikiCardDetail | undefined, query: string) {
  const { topics, cards } = library
  if (card) {
    const nodes = topics.filter(t => card.topicIds.includes(t.id)).map(t => topicNode(t, '所属主题'))
    const related = new Map<WikiCardSummary['id'], MapNode>()
    for (const [key, label] of Object.entries(relationLabels)) {
      for (const item of card.relations[key as keyof typeof relationLabels]) {
        const existing = related.get(item.cardId)
        if (existing) existing.caption += ' · ' + label
        else related.set(item.cardId, { id: item.cardId, title: item.title, kind: 'card', caption: label })
      }
    }
    return [...nodes, ...related.values()]
  }
  if (topic) {
    return [
      ...topics.filter(t => t.id === topic.parentTopicId || t.parentTopicId === topic.id)
        .map(t => topicNode(t, t.id === topic.parentTopicId ? '上级主题' : '子主题')),
      ...cards.filter(c => c.topicIds.includes(topic.id)).map(c => cardNode(c, '主题知识卡')),
    ]
  }
  const keyword = query.trim().toLowerCase()
  return [
    ...topics.filter(t => keyword ? t.title.toLowerCase().includes(keyword) : !t.parentTopicId).map(t => topicNode(t, '主题')),
    ...cards.filter(c => keyword ? c.title.toLowerCase().includes(keyword) : c.topicIds.length === 0)
      .map(c => cardNode(c, c.topicIds.length ? '知识卡' : '未分类知识卡')),
  ]
}

export function MapPage({ api, session }: WikiProps) {
  if (!session) return <LoginPrompt />
  return <MapLibrary key={session.user.userId} api={api} token={session.accessToken} />
}

function MapLibrary({ api, token }: LibraryAccess) {
  const [params] = useSearchParams()
  const selected = params.get('node')
  const library = useReading('map', async () => {
    const [topics, cards] = await Promise.all([api.listWikiTopics(token), api.listWikiCards(token)])
    return { topics, cards }
  })
  if (!library.data) return <ReadingStatus state={library} />
  const { topics, cards } = library.data
  const card = cards.find(item => item.id === selected)
  const topic = topics.find(item => item.id === selected)
  if (selected && !topic && !card) return <section className="glass empty">
    <h2>找不到这个主题或知识卡</h2><Link className="btn dark" to="/map">返回地图</Link>
  </section>
  if (!topics.length && !cards.length) return <section className="glass empty grow map-empty">
    <img src="/brand/avatar.svg" width="84" height="84" alt="" />
    <h2>从第一张知识卡开始</h2>
    <p className="small">保存知识卡后，就能在这里查看主题、前置知识和关联卡片。</p>
    <Link className="btn dark" to="/">去收集资料 →</Link>
  </section>
  return <MapFocus key={selected} api={api} token={token} library={library.data} card={card} topic={topic} />
}

function MapFocus({ api, token, library, card, topic }: LibraryAccess & {
  library: Library
  card: WikiCardSummary | undefined
  topic: WikiTopic | undefined
}) {
  const detail = useReading(card?.id ?? '', async () => card ? api.getWikiCard(token, card.id) : null)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const title = card?.title ?? topic?.title ?? '我的知识库'
  const focus = card || topic
  const nodes = card && !detail.data ? [] : adjacentNodes(library, topic, detail.data ?? undefined, query)
  const visible = nodes.slice(page * pageSize, (page + 1) * pageSize)
  const pages = Math.ceil(nodes.length / pageSize)
  const counts = `${library.topics.length} 个主题 · ${library.cards.length} 张知识卡`
  const target = card ? cardUrl(card.id) : topic ? '/wiki?topic=' + encodeURIComponent(topic.id) : '/wiki'
  return <div className="map-layout">
    <section className="glass stack map-desktop" aria-label="知识地图">
      <div className="map-status small">
        <span>{focus ? '关联地图' : '知识地图'}</span>
        <span>{counts}</span>
      </div>
      <MapCanvas key={page} title={title} target={target} showAvatar={!focus} nodes={visible} />
    </section>
    <aside className="glass stack map-detail" aria-label="地图列表">
      <div className="row-between">
        <span className="eyebrow">{card ? '知识卡' : topic ? '主题' : '知识地图'}</span>
        {focus && <Link className="btn compact" to="/map">返回全图</Link>}
      </div>
      <h2>{title}</h2>
      {!focus && <p className="small muted">{counts}</p>}
      {card?.summary && <p className="small muted map-summary">{card.summary}</p>}
      <Link className="btn dark" to={target}>{card ? '打开知识卡' : topic ? '查看主题知识' : '浏览知识库'} →</Link>
      {!focus && <input className="input" type="search" aria-label="搜索全部主题和卡片标题" placeholder="搜索全部主题和卡片标题"
        value={query} onChange={(event) => { setQuery(event.target.value); setPage(0) }} />}
      <hr />
      {card && !detail.data ? <ReadingStatus state={detail} /> : <>
        <h3 role="status">{focus ? '相关节点' : query.trim() ? '搜索结果' : '主题和未分类卡片'} · {nodes.length}</h3>
        {!nodes.length && <p className="small muted">{focus ? '暂无关联。' : '没有匹配的标题，试试更短的词。'}</p>}
        <nav className="stack map-related" aria-label="探索相邻节点" key={page}>
          {visible.map(node => <Link className="list-button small" key={node.id} to={nodeUrl(node)}>
            <span className="caption muted">{node.caption}</span>
            {node.title}
          </Link>)}
        </nav>
        {pages > 1 && <div className="row-between">
          <button className="btn compact" disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
          <span className="small muted" aria-live="polite">{page + 1} / {pages}</span>
          <button className="btn compact" disabled={page === pages - 1} onClick={() => setPage(page + 1)}>下一页</button>
        </div>}
      </>}
    </aside>
  </div>
}

function nodeUrl(node: MapNode) {
  return '/map?node=' + encodeURIComponent(node.id)
}

function MapCanvas({ title, target, showAvatar, nodes }: {
  title: string
  target: string
  showAvatar: boolean
  nodes: MapNode[]
}) {
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState(origin)
  const [fit, setFit] = useState(1)
  const canvas = useRef<HTMLDivElement>(null)
  const dragStart = useRef<typeof origin | null>(null)

  useLayoutEffect(() => {
    const element = canvas.current
    if (!element) return
    const observer = new ResizeObserver(() => {
      setFit(Math.min(element.clientWidth / 1000, element.clientHeight / 540))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  function resetView() {
    setPan(origin)
    setZoom(1)
  }

  const points = nodes.map((node, i) => {
    const angle = i * 2 * Math.PI / nodes.length - (nodes.length > 2 ? Math.PI / 2 : 0)
    return { node, x: 500 + 360 * Math.cos(angle), y: 270 + 188 * Math.sin(angle) }
  })

  return (
    <div className="map-canvas grow" ref={canvas} role="region" aria-label="可拖动的知识关系图"
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || (event.target instanceof Element && event.target.closest('button, a'))) return
        dragStart.current = { x: event.clientX - pan.x, y: event.clientY - pan.y }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        const start = dragStart.current
        if (event.isPrimary && start) setPan({ x: event.clientX - start.x, y: event.clientY - start.y })
      }}
      onLostPointerCapture={() => { dragStart.current = null }}
    >
      <div className="map-stage" style={{ transform: `translate(-50%, -50%) translate(${pan.x}px, ${pan.y}px) scale(${fit * zoom})` }}>
        <svg width="1000" height="540" aria-hidden="true">
          {points.map(({ node, x, y }) => <line key={node.id} className={`map-line ${node.kind}`}
            x1="500" y1="270" x2={x} y2={y} />)}
        </svg>
        <Link to={target} className="map-node map-center" title={title}>
          {showAvatar && <img src="/brand/avatar.svg" alt="" width="54" height="54" />}
          <strong>{title}</strong>
        </Link>
        {points.map(({ node, x, y }) => (
          <Link key={node.id} className={`map-node ${node.kind}`} title={node.title} to={nodeUrl(node)} style={{ left: x, top: y }}>
            <strong>{node.title}</strong><span className="caption">{node.caption}</span>
          </Link>
        ))}
      </div>
      <div className="map-controls">
        <button className="icon-btn" aria-label="缩小地图" disabled={zoom <= 0.6} onClick={() => setZoom(Math.max(0.6, zoom - 0.2))}>−</button>
        <button className="icon-btn" aria-label="放大地图" disabled={zoom >= 2} onClick={() => setZoom(Math.min(2, zoom + 0.2))}>＋</button>
        <button className="btn compact" onClick={resetView}>复位</button>
      </div>
    </div>
  )
}
