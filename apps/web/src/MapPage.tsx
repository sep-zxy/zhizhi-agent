import { MeadowSelect } from './MeadowSelect.tsx'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import type { WikiCardDetail, WikiCardSummary, WikiTopic } from '@zhizhi/contracts'
import { Icon } from './components/ui/index.tsx'
import { MeadowField, MeadowDrawing } from './Meadow.tsx'
import { Mascot } from './Mascot.tsx'
import { cardUrl, ReadingStatus, useReading, type LibraryAccess, type WikiProps } from './pages/WikiShared.tsx'

const filters = [
  { id: 'all', label: '全部' }, { id: 'topics', label: '主题' },
  { id: 'cards', label: '卡片' }, { id: 'loose', label: '未分类' },
] as const
const pageSize = 32
const origin = { x: 0, y: 0 }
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

function adjacentNodes(library: Library, topic: WikiTopic | undefined, card: WikiCardDetail | undefined, filter: string) {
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
  return [
    ...(filter === 'cards' || filter === 'loose' ? [] : topics.map(t => topicNode(t, t.parentTopicId ? '子主题' : '主题'))),
    ...(filter === 'topics' ? [] : cards.filter(c => filter !== 'loose' || !c.topicIds.length)
      .map(c => cardNode(c, c.topicIds.length ? '知识卡' : '未分类知识卡'))),
  ]
}

function MapIntroduction({ guest }: { guest: boolean }) {
  return <section className="map-intro map-paper">
    <Terrain />
    <div className="map-intro-copy">
      <span className="map-overline"><Icon name="map" />知识地图</span>
      <h1>{guest ? '知识从这里生长' : '从第一张知识卡开始'}</h1>
      <p>{guest ? '登录后，探索主题和知识卡之间的联系。'
        : '把一段材料发给知枝，读完导读，再把想记住的内容存成卡片。'}</p>
      <div className="wrap">
        {guest && <Link className="btn dark" to="/settings">登录或注册<Icon name="arrow" /></Link>}
        <Link className={guest ? 'map-link' : 'btn dark'} to="/chat">{guest ? '先去对话' : '去收集资料'}<Icon name="arrow" /></Link>
      </div>
    </div>
    <div className="map-intro-ip"><MeadowDrawing/></div><MeadowField/>
  </section>
}

function Terrain() {
  return <svg className="map-terrain" viewBox="0 0 1000 650" preserveAspectRatio="none" aria-hidden="true">
    <defs>
      <path id="map-contour" d="M-223 40C-279-42-121-73-87-128C-40-204 59-124 118-126C218-129 278-58 211 13
        C159 68 214 136 107 155C6 172-15 113-107 117C-188 121-190 89-223 40Z" />
    </defs>
    {['translate(85 40) rotate(-25)', 'translate(934 570) rotate(-33)', 'translate(811 -163) rotate(13)',
      'translate(120 696) rotate(-12)'].map(transform => <g transform={transform} key={transform}>
      {Array.from({ length: 14 }, (_, i) =>
        <use key={i} href="#map-contour" transform={`scale(${0.18 + i * 0.115})`} />)}
    </g>)}
  </svg>
}

export function MapPage({ api, session }: WikiProps) {
  if (!session) return <MapIntroduction guest />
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
  if (!topics.length && !cards.length) return <MapIntroduction guest={false} />
  return <MapFocus key={selected} api={api} token={token} library={library.data} card={card} topic={topic} />
}

function MapFocus({ api, token, library, card, topic }: LibraryAccess & {
  library: Library
  card: WikiCardSummary | undefined
  topic: WikiTopic | undefined
}) {
  const detail = useReading(card?.id ?? '', async () => card ? api.getWikiCard(token, card.id) : null)
  const [params, setParams] = useSearchParams()
  const title = card?.title ?? topic?.title ?? '我的知识库'
  const focus = card || topic
  const filter = filters.find(item => item.id === params.get('filter'))?.id ?? 'all'
  const searchKey = focus ? 'within' : 'q'
  const pageKey = focus ? 'relatedPage' : 'page'
  const query = params.get(searchKey) ?? ''
  const nodes = useMemo(() => {
    const all = card && !detail.data ? [] : adjacentNodes(library, topic, detail.data ?? undefined, filter)
    const keyword = query.trim().toLowerCase()
    return keyword ? all.filter(item => item.title.toLowerCase().includes(keyword)) : all
  }, [library, topic, card, detail.data, filter, query])
  const pages = Math.max(1, Math.ceil(nodes.length / pageSize))
  const page = Math.max(1, Math.min(pages, Math.floor(Number(params.get(pageKey))) || 1))
  const visible = nodes.slice((page - 1) * pageSize, page * pageSize)
  const [group, setGroup] = useState(0)
  const [compact, setCompact] = useState(() => window.matchMedia('(max-width:699px)').matches)
  useLayoutEffect(() => {
    const screen = window.matchMedia('(max-width:699px)')
    const updateLayout = () => {
      setCompact(screen.matches)
      setGroup(0)
    }
    screen.addEventListener('change', updateLayout)
    return () => screen.removeEventListener('change', updateLayout)
  }, [])
  const positions = compact ? branchMobile : branchDesktop
  const groups = Math.ceil(visible.length / positions.length)
  const offset = Math.min(group, Math.max(0, groups - 1)) * positions.length
  const points = visible.slice(offset, offset + positions.length)
  const directory = new URLSearchParams(params)
  directory.delete('node')
  directory.delete('within')
  directory.delete('relatedPage')
  const list = useRef<HTMLElement>(null)

  function update(key: string, value: string) {
    const next = new URLSearchParams(params)
    next.delete(pageKey)
    if (value) next.set(key, value)
    else next.delete(key)
    setGroup(0)
    setHighlight(undefined)
    void setParams(next, { replace: true, preventScrollReset: true })
  }

  function selectGroup(index: number) {
    setGroup(index)
    const start = list.current?.children.item(index * positions.length)
    if (start instanceof HTMLElement && list.current) list.current.scrollTop = start.offsetTop
  }

  const counts = `${library.topics.length} 个主题 · ${library.cards.length} 张知识卡`
  const target = card ? cardUrl(card.id) : topic ? '/wiki?topic=' + encodeURIComponent(topic.id) : '/wiki'
  const [highlight, setHighlight] = useState<MapNode['id']>()
  return <div className="map-layout map-paper">
    <section className="map-desktop" aria-label="知识地图"><MeadowField/>
      <Terrain />
      <header className="map-heading">
        <h1>{focus ? '关联地图' : '知识地图'}</h1>
        <span>{counts}</span>
        {groups > 1 && <button className="map-cycle" onClick={() => selectGroup((group + 1) % groups)}>
          换一组 <span>{group + 1} / {groups}</span><Icon name="arrow" />
        </button>}
      </header>
      <MapCanvas key={page} compact={compact} title={title} target={target} nodes={points} highlight={highlight}
        onHighlight={setHighlight} focused={Boolean(focus)} />
      <div className="map-key" aria-hidden="true">
        <i className="map-mark topic" />主题<i className="map-mark card" />知识卡
      </div>
    </section>
    <aside className="map-detail" aria-label="地图列表">
      <header className="map-detail-head">
        <div className="row-between">
          <span className="map-overline"><Icon name={card ? 'file' : topic ? 'wiki' : 'map'} />
            {card ? '知识卡' : topic ? '主题' : '知识地图'}
          </span>
          {focus && <Link className="map-link map-back" to={{ pathname: '/map', search: directory.toString() }}><Icon name="arrow" />返回全图</Link>}
        </div>
        <h2>{title}</h2>
        {!focus && <p className="map-total small muted">{counts}</p>}
        {card?.summary && <p className="small muted map-summary">{card.summary}</p>}
        <Link className="map-link" to={target}>{card ? '打开知识卡' : topic ? '查看主题知识' : '浏览知识库'}
          <Icon name="arrow" /></Link>
      </header>
      {!focus && <div className="map-filters" role="group" aria-label="筛选知识地图">
        {filters.map(item => <button key={item.id} aria-pressed={filter === item.id}
          onClick={() => update('filter', item.id === 'all' ? '' : item.id)}>{item.label}</button>)}
      </div>}
      {(!focus || query || nodes.length > positions.length) && <label className="map-search">
        <Icon name="search" />
        <input type="search" aria-label={focus ? '搜索关联标题' : '搜索主题或卡片标题'}
          placeholder={focus ? '搜索关联标题' : '搜索主题或卡片标题'} value={query}
          onChange={event => update(searchKey, event.target.value)} />
      </label>}
      {card && !detail.data ? <ReadingStatus state={detail} /> : <>
        <div className="map-results">
          <h3 role="status">{focus ? '相关节点' : '共'} {nodes.length} 项</h3>
          {pages > 1 && <div className="map-pager">
            <button aria-label="上一页" disabled={page === 1} onClick={() => update(pageKey, String(page - 1))}><Icon name="arrow" /></button>
            <MeadowSelect aria-label="跳转到页码" value={page} onChange={event => update(pageKey, event.target.value)}>
              {Array.from({ length: pages }, (_, i) => <option key={i} value={i + 1}>{i + 1} / {pages}</option>)}
            </MeadowSelect>
            <button aria-label="下一页" disabled={page === pages} onClick={() => update(pageKey, String(page + 1))}><Icon name="arrow" /></button>
          </div>}
        </div>
        {!nodes.length && <p className="small muted">{query ? '没有匹配的标题，试试更短的词。' : focus ? '暂无关联。' : '当前分类还没有内容。'}</p>}
        <nav className="map-related" aria-label="探索相邻节点" ref={list} key={params.toString()}>
          {visible.map((node, index) => <Link key={node.id} to={nodeUrl(node, params)} data-active={highlight === node.id || undefined}
            onMouseEnter={() => { setGroup(Math.floor(index / positions.length)); setHighlight(node.id) }}
            onMouseLeave={() => setHighlight(undefined)}
            onFocus={() => { setGroup(Math.floor(index / positions.length)); setHighlight(node.id) }}
            onBlur={() => setHighlight(undefined)}>
            <i className={`map-mark ${node.kind}`} />
            <span><strong>{node.title}</strong><small>{node.caption}</small></span>
            <Icon name="arrow" />
          </Link>)}
        </nav>
      </>}
    </aside>
  </div>
}

function nodeUrl(node: MapNode, params: URLSearchParams) {
  const next = new URLSearchParams(params)
  next.delete('within')
  next.delete('relatedPage')
  next.set('node', node.id)
  return '/map?' + next.toString()
}

// Positions leave room beneath each bud for a title and its relationship.
const branchMobile = [
  { x: 336, y: 102 }, { x: 664, y: 102 }, { x: 336, y: 346 }, { x: 664, y: 346 },
]

const branchDesktop = [
  { x: 140, y: 182 }, { x: 856, y: 316 }, { x: 666, y: 62 }, { x: 287, y: 415 },
  { x: 344, y: 65 }, { x: 682, y: 425 }, { x: 135, y: 313 }, { x: 864, y: 180 },
]


function Branch({ x, y, active, topic }: { x: number, y: number, active: boolean, topic: boolean }) {
  const direction = x < 500 ? -1 : 1
  const cx = (500 + x) / 2
  const cy = (232 + y) / 2 + (y > 232 ? 85 : y > 140 ? -24 : -85)
  const middle = (232 + 2 * cy + y) / 4
  const tilt = Math.atan2(y - 232, Math.abs(x - 500)) * 180 / Math.PI
  return <g className={`map-branch ${topic ? 'topic' : 'card'}`} data-active={active || undefined}>
    <path d={`M500 232 Q${cx} ${cy} ${x} ${y}`} />
    <g transform={`translate(${cx} ${middle}) scale(${direction} 1) rotate(${tilt})`}>
      <path d="M0 0Q4-26 35-22Q30 0 0 0Z" />
      <path d="M0 0Q14-2 22 15Q2 18 0 0Z" />
      <path d="M0 0L24-16M0 0L14 10" />
    </g>
  </g>
}

function MapCanvas({ compact, title, target, nodes, highlight, onHighlight, focused }: {
  title: string
  target: string
  compact: boolean
  nodes: MapNode[]
  focused: boolean
  highlight: MapNode['id'] | undefined
  onHighlight: (id: MapNode['id'] | undefined) => void
}) {
  const [params] = useSearchParams()
  const [zoom, setZoom] = useState(10)
  const [pan, setPan] = useState(origin)
  const [fit, setFit] = useState(1)
  const canvas = useRef<HTMLDivElement>(null)
  const dragStart = useRef<typeof origin | null>(null)

  useLayoutEffect(() => {
    const element = canvas.current
    if (!element) return
    const observer = new ResizeObserver(() => {
      setFit(compact
        ? Math.min(element.clientWidth / 620, (element.clientHeight - 94) / 448)
        : Math.min(element.clientWidth / 1000, (element.clientHeight - 76) / 560))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [compact])

  function resetView() {
    setPan(origin)
    setZoom(10)
  }

  const points = (compact ? branchMobile : branchDesktop).flatMap(({ x, y }, i) => {
    const node = nodes[i]
    return node ? [{ node, x, y }] : []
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
      <div className="map-stage" style={{ transform: `translate(-50%, -50%) translate(${pan.x}px, ${pan.y}px) scale(${fit * zoom / 10})` }}>
        <svg width="1000" height="560" aria-hidden="true">
          {points.map(({ node, x, y }) => <Branch key={node.id} x={x} y={y} topic={node.kind === 'topic'} active={highlight === node.id} />)}
        </svg>
        <Link to={target} className="map-center" title={title}>
          <span><Mascot /></span>
          <strong>{title}</strong>
        </Link>
        {points.map(({ node, x, y }) => (
          <Link key={node.id} className="map-node" title={node.title} to={nodeUrl(node, params)} style={{ left: x, top: y }}
            data-side={y > 100 ? undefined : x < 500 ? 'left' : 'right'}
            data-active={highlight === node.id || undefined}
            onMouseEnter={() => onHighlight(node.id)} onMouseLeave={() => onHighlight(undefined)}
            onFocus={() => onHighlight(node.id)} onBlur={() => onHighlight(undefined)}>
            <i className={`map-mark ${node.kind}`} />
            <strong>{node.title}</strong>
            {(focused || node.kind === 'topic') && <small>{node.caption}</small>}
          </Link>
        ))}
      </div>
      <div className="map-controls" role="group" aria-label="调整地图">
        <button aria-label="缩小地图" disabled={zoom <= 6} onClick={() => setZoom(zoom - 2)}>−</button>
        <button aria-label="地图复位" title="复位" onClick={resetView}>{zoom * 10}%</button>
        <button aria-label="放大地图" disabled={zoom >= 20} onClick={() => setZoom(zoom + 2)}><Icon name="plus" /></button>
      </div>
    </div>
  )
}
